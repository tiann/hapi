package app.hapi.companion.feature.terminal

/**
 * Pure-Kotlin VT/ANSI terminal emulator: a cell-grid state machine that
 * consumes the PTY byte stream (as decoded UTF-8 text) and exposes a render
 * snapshot. This is the Android stand-in for xterm.js on the web terminal
 * route (`web/src/routes/sessions/terminal.tsx` + `TerminalView`).
 *
 * Supported surface (cut to what this link actually carries — the runner sets
 * `TERM=xterm-256color`, `COLORTERM=truecolor`, and real shells/TUIs run
 * behind it; see the slice's `xtermSurface` survey):
 * - UTF-8 printables (already decoded by the transport), BS/HT/CR/LF/VT/FF, BEL;
 * - CSI: CUU/CUD/CUF/CUB/CHA/CUP/VPA/HPA, ED/EL/ECH, ICH/DCH, IL/DL, SU/SD,
 *   SGR (bold/faint/italic/underline/strike/blink/inverse/invisible,
 *   8/16/256/truecolor fg+bg, defaults), DECSTBM scroll regions, DECOM,
 *   DECSC/DECRC (+ CSI s/u aliases);
 * - ESC: 7/8 save/restore, c full reset (RIS), #8 DECALN, the DEC special
 *   graphics charset (`ESC ( 0` into G0, `ESC ) 0` into G1, SO/SI selecting
 *   between them) and the `keypad` designations safely consumed;
 * - DEC private modes: 1049/47/1047 alt screen, 25 cursor visibility,
 *   7 autowrap, 6 origin mode; mouse-reporting and bracketed-paste modes are
 *   consumed (counted) but not acted on;
 * - OSC (title/hyperlink) and DCS/SOS/PM/APC strings consumed to their terminators.
 *
 * The grid is a matrix of COLUMNS, not characters ([TerminalCharWidth]): an
 * East Asian Wide/Fullwidth glyph (CJK, kana, Hangul, fullwidth forms, emoji)
 * takes two columns — the glyph plus its continuation cell — and a combining
 * mark takes none, riding the glyph before it. Everything that edits the grid
 * (print, autowrap, reflow, ECH/DCH/ICH/EL/ED) keeps glyphs whole: half a
 * box-drawing corner is garbage, so an edit that would cut one erases it.
 *
 * Known non-goals vs xterm.js (declared slice deviations): no sixel, no mouse
 * reporting, and the DEC line-drawing charset covers the graphics set only —
 * the national replacement sets (`ESC ( 5`, …) stay ASCII.
 *
 * Differences from the web client's xterm options, both deliberate:
 * - `convertEol: true` is baked in: bare LF also returns the cursor to column 0
 *   (the PTY stream under a shell mixes bare LFs; xterm+convertEol treats them
 *   as CRLF, so parity requires the same here).
 * - The parser state machine persists across [write] calls, so a sequence
 *   split at an arbitrary chunk boundary (hub buffer replay!) reassembles
 *   correctly; a replay may even start mid-sequence, which lands in
 * [unknownSequenceCount] instead of corrupting the grid.
 *
 * Thread model: mutation happens on the owning ViewModel's scope; [snapshot]
 * is synchronized on the same lock so the UI thread reads a consistent grid.
 */
class TerminalEmulator(
    initialCols: Int = DEFAULT_COLS,
    initialRows: Int = DEFAULT_ROWS,
) {
    private val lock = Any()

    var cols: Int = initialCols.coerceAtLeast(MIN_COLS)
        private set
    var rows: Int = initialRows.coerceAtLeast(MIN_ROWS)
        private set

    /** Monotonic counter the render layer observes to rebuild snapshots. */
    val revision: Long get() = synchronized(lock) { revisionField }
    private var revisionField: Long = 0

    /** Escape sequences consumed but not implemented (diagnostics only, never fatal). */
    val unknownSequenceCount: Int get() = synchronized(lock) { unknownSequenceCountField }
    private var unknownSequenceCountField: Int = 0

    // ------------------------------------------------------------- state --
    private var cursorX = 0
    private var cursorY = 0
    private var currentStyle = TerminalStyle()

    /** Deferred autowrap: printed at the last column, the wrap happens on the NEXT printable. */
    private var wrapPending = false

    private var topMargin = 0
    private var bottomMargin = this.rows - 1 // inclusive, screen row index

    private var originMode = false
    private var autowrap = true
    private var cursorVisible = true

    private val mainBuffer = TerminalBuffer(isAlternate = false, rows = this.rows)
    private val altBuffer = TerminalBuffer(isAlternate = true, rows = this.rows)
    private var activeBuffer: TerminalBuffer = mainBuffer
    private var altScreenActive = false

    /** DECSC/DECRC slots, one per screen (xterm saves per buffer). */
    private var savedMain = SavedState()
    private var savedAlt = SavedState()

    /** Which graphics set G0 and G1 hold (DEC charset designation), and whether SO selected G1. */
    private var g0Charset = TerminalCharset.Ascii
    private var g1Charset = TerminalCharset.Ascii
    private var shiftedOut = false

    // Tab stops: uniform every 8 columns is the xterm default; per-column
    // TBC/HTS sets are rare behind shells — counted as unknown if requested.
    private val tabStop = 8

    private var parserState = ParserState.GROUND
    private val csiParams = ArrayList<Int>(8)
    private var csiPrivate = false
    private var csiIntermediate = ' '
    private val oscBuffer = StringBuilder()

    // --------------------------------------------------------------- API --

    /** Feed one chunk of PTY output (UTF-8 text, possibly mid-sequence). */
    fun write(data: String) {
        if (data.isEmpty()) return
        synchronized(lock) {
            var index = 0
            while (index < data.length) {
                val codePoint = data.codePointAt(index)
                index += Character.charCount(codePoint)
                feed(codePoint)
            }
            revisionField++
        }
    }

    /**
     * Full local reset for reconnect replay: clears screen, scrollback, styles
     * and margins (the hub replays its whole ≤256 KB buffer after a socket
     * reconnect; appending to live content would double the scrollback, which
     * is a known web quirk we deliberately do not replicate — clear-then-replay).
     */
    fun reset() {
        synchronized(lock) {
            hardResetLocked()
            revisionField++
        }
    }

    /**
     * Resize with line-preserving reflow of the main buffer: wrapped lines are
     * un-joined (via their [TerminalLine.isWrapped] flags) and re-wrapped at
     * the new width, exactly like xterm.js's reflow. The alternate screen has
     * no scrollback, so it only pads/truncates. The cursor stays on the same
     * logical line, clamped to its last visual row (xterm additionally
     * preserves the column offset; that nuance is skipped — a resize is rare
     * and the next output repaints interactive TUIs anyway).
     */
    fun resize(newCols: Int, newRows: Int) {
        val safeCols = newCols.coerceIn(MIN_COLS, MAX_COLS)
        val safeRows = newRows.coerceIn(MIN_ROWS, MAX_ROWS)
        synchronized(lock) {
            if (safeCols == cols && safeRows == rows) return
            if (altScreenActive) {
                cols = safeCols
                rows = safeRows
                altBuffer.setRows(safeRows)
                altBuffer.screen.forEach { it.clear() }
                // Alt content is a transient full-screen repaint in practice;
                // clearing matches how TUIs redraw after SIGWINCH. The main
                // buffer's row count must follow too (no rewrap of content the
                // user cannot see): exiting the alt screen must not resurrect
                // stale geometry.
                mainBuffer.setRows(safeRows)
            } else {
                reflowMainLocked(safeCols, safeRows)
            }
            clampMarginsLocked()
            cursorX = cursorX.coerceIn(0, cols - 1)
            cursorY = cursorY.coerceIn(topMargin, bottomMargin)
            wrapPending = false
            revisionField++
        }
    }

    /**
     * Immutable render snapshot: scrollback + screen lines as style runs, with
     * the cursor run flagged. Line `i` is scrollback for
     * `i < scrollbackCount`, otherwise screen row `i - scrollbackCount`.
     */
    fun snapshot(): TerminalSnapshot = synchronized(lock) { buildSnapshotLocked() }

    // ----------------------------------------------------------- parsing --

    private enum class ParserState {
        GROUND,
        ESCAPE,
        ESCAPE_INTERMEDIATE,
        CSI_ENTRY,
        CSI_PARAM,
        CSI_INTERMEDIATE,
        CSI_IGNORE,
        OSC_STRING,
        OSC_ESCAPE,
        STRING_IGNORE,
        STRING_IGNORE_ESCAPE,
    }

    private fun feed(codePoint: Int) {
        when (parserState) {
            ParserState.GROUND -> feedGround(codePoint)
            ParserState.ESCAPE -> feedEscape(codePoint)
            ParserState.ESCAPE_INTERMEDIATE -> feedEscapeIntermediate(codePoint)
            ParserState.CSI_ENTRY, ParserState.CSI_PARAM, ParserState.CSI_INTERMEDIATE ->
                feedCsi(codePoint)
            ParserState.CSI_IGNORE -> if (isCsiTerminator(codePoint)) parserState = ParserState.GROUND
            ParserState.OSC_STRING -> feedOsc(codePoint)
            ParserState.OSC_ESCAPE -> {
                // ESC after OSC: only ESC \ (ST) terminates; anything else is
                // malformed — treat as new escape (defensive).
                parserState = ParserState.GROUND
                if (codePoint != '\\'.code) unknownSequenceCountField++
                if (codePoint == ESC) parserState = ParserState.ESCAPE
            }
            ParserState.STRING_IGNORE -> if (codePoint == ESC) parserState = ParserState.STRING_IGNORE_ESCAPE
            ParserState.STRING_IGNORE_ESCAPE -> {
                parserState = ParserState.GROUND
                if (codePoint == '\\'.code) return
                if (codePoint == ESC) parserState = ParserState.STRING_IGNORE_ESCAPE else unknownSequenceCountField++
            }
        }
    }

    private fun feedGround(codePoint: Int) {
        when {
            codePoint == ESC -> parserState = ParserState.ESCAPE
            codePoint < 32 || codePoint == 127 -> executeControl(codePoint)
            else -> printCodePoint(codePoint)
        }
    }

    private fun executeControl(codePoint: Int) {
        when (codePoint) {
            7 -> Unit // BEL: no audio hook here; the screen layer may add one.
            8 -> { // BS
                if (cursorX > 0) cursorX--
                wrapPending = false
            }
            9 -> { // HT to next tab stop
                val next = ((cursorX / tabStop) + 1) * tabStop
                cursorX = if (next >= cols) cols - 1 else next
                wrapPending = false
            }
            10, 11, 12 -> lineFeedLocked() // LF/VT/FF — see convertEol note above
            13 -> { // CR
                cursorX = 0
                wrapPending = false
            }
            14 -> shiftedOut = true // SO: print from G1
            15 -> shiftedOut = false // SI: print from G0
            24, 26 -> parserState = ParserState.GROUND // CAN/SUB abort
            else -> Unit // NUL etc.: ignored
        }
    }

    private fun printCodePoint(codePoint: Int) {
        val glyph = translateCharset(codePoint)
        val width = TerminalCharWidth.of(glyph)
        if (width == 0) {
            attachMarkLocked(glyph)
            return
        }
        if (wrapPending) {
            wrapPending = false
            cursorX = 0
            advanceLineLocked(wrap = true)
        }
        if (cursorX + width > cols) {
            if (autowrap) {
                // A double-width glyph never straddles the last column: the row
                // ends one cell short and the glyph starts the next one (xterm's
                // wrap rule for wide characters), so the left half is never
                // separated from the right.
                cursorX = 0
                advanceLineLocked(wrap = true)
            } else {
                cursorX = (cols - width).coerceAtLeast(0)
            }
        }
        writeGlyphLocked(glyph, width)
        cursorX += width
        if (cursorX >= cols && autowrap) {
            wrapPending = true
            cursorX = cols - 1 // xterm leaves the cursor visually at the last column until the wrap fires
        }
    }

    /** Print [glyph] at the cursor, owning [width] columns (1, or 2 with its continuation). */
    private fun writeGlyphLocked(glyph: Int, width: Int) {
        val line = activeBuffer.lineAt(cursorY)
        // Whatever glyph the cursor lands on is replaced whole: overwriting the
        // right half of `│` must not leave the left half of a box.
        blankGlyphsLocked(line, cursorX, cursorX + width)
        line.setCell(cursorX, TerminalCell(glyph, currentStyle))
        if (width > 1) line.setCell(cursorX + 1, TerminalCell.CONTINUATION.copy(style = currentStyle))
    }

    /**
     * A zero-width code point (combining mark, joiner, variation selector) rides
     * the glyph the cursor has just passed: it claims no column, never wraps and
     * never moves the cursor. Printed with nothing before it — the start of an
     * empty line — there is no glyph to mark, so it is dropped.
     */
    private fun attachMarkLocked(codePoint: Int) {
        val line = activeBuffer.lineAt(cursorY)
        var column = cursorX - 1
        if (column < 0) return
        if (line.cellAt(column)?.codePoint == CONTINUATION_CODE_POINT) column--
        val base = line.cellAt(column) ?: return
        if (base.codePoint == CONTINUATION_CODE_POINT) return
        line.setCell(column, base.copy(marks = base.marks + String(Character.toChars(codePoint))))
    }

    /** Line feed with scroll-region handling (LF also homes the column — convertEol). */
    private fun lineFeedLocked() {
        cursorX = 0
        advanceLineLocked(wrap = false)
    }

    private fun advanceLineLocked(wrap: Boolean) {
        if (cursorY == bottomMargin) {
            scrollRegionUpLocked(1)
        } else if (cursorY >= rows - 1) {
            cursorY = rows - 1
        } else {
            cursorY++
        }
        if (wrap) activeBuffer.lineAt(cursorY).isWrapped = true
        wrapPending = false
    }

    /**
     * Scroll the margin region up by [count], leaving lines above topMargin and
     * below bottomMargin untouched. Only lines pushed off the top of the SCREEN
     * (topMargin == 0) enter scrollback — xterm.js keeps partial-region scrolls
     * inside the screen — and never on the alternate screen.
     */
    private fun scrollRegionUpLocked(count: Int) {
        val n = count.coerceIn(0, bottomMargin - topMargin + 1)
        repeat(n) {
            val pushedOff = activeBuffer.screen.removeAt(topMargin)
            if (!activeBuffer.isAlternate && topMargin == 0) {
                if (activeBuffer.scrollback.size >= activeBuffer.scrollbackLimit) {
                    activeBuffer.scrollback.removeFirst()
                }
                activeBuffer.scrollback.addLast(pushedOff)
            }
            activeBuffer.screen.add(bottomMargin, TerminalLine())
        }
    }

    private fun scrollRegionDownLocked(count: Int) {
        val n = count.coerceIn(0, bottomMargin - topMargin + 1)
        repeat(n) {
            activeBuffer.screen.removeAt(bottomMargin)
            activeBuffer.screen.add(topMargin, TerminalLine())
        }
    }

    // ------------------------------------------------------- double width --

    private fun isContinuation(cell: TerminalCell?): Boolean =
        cell != null && cell.codePoint == CONTINUATION_CODE_POINT

    /**
     * Blanks whole glyphs: every glyph that shares a column with
     * `[from, toExclusive)` loses BOTH its halves. Erasing must never leave
     * half a wide character behind — a lone `│` half reads as garbage, and a
     * continuation whose glyph was erased has no code point to draw at all.
     */
    private fun blankGlyphsLocked(line: TerminalLine, from: Int, toExclusive: Int) {
        val cellCount = line.cellCount
        if (cellCount == 0) return
        var start = from.coerceAtLeast(0)
        var end = toExclusive.coerceAtMost(cellCount)
        if (start >= end) return
        // A range that starts on a right half owns the glyph it belongs to.
        if (start > 0 && isContinuation(line.cellAt(start))) start--
        var index = start
        while (index < end) {
            val cell = line.cellAt(index)
            if (cell != null && TerminalCharWidth.of(cell.codePoint) > 1) {
                // A left half always drags its continuation in: a glyph cut by
                // the end of the range is erased whole, not trimmed.
                end = maxOf(end, index + 2)
                index += 2
            } else {
                index++
            }
        }
        for (column in start until end.coerceAtMost(cellCount)) line.setCell(column, TerminalCell.BLANK)
    }

    /**
     * After a shift (DCH/ICH) the cells between a wide glyph's halves may have
     * moved away from each other. A half with no partner is blanked: the glyph
     * is gone, and both of its columns become real blank cells, so a line never
     * holds a code-point-less column that the renderer would silently skip.
     */
    private fun repairGlyphsLocked(line: TerminalLine) {
        val cells = line.cells
        for (index in cells.indices) {
            val cell = cells[index]
            if (cell.codePoint == CONTINUATION_CODE_POINT) {
                val lead = if (index > 0) cells[index - 1] else null
                if (lead == null || TerminalCharWidth.of(lead.codePoint) < 2) cells[index] = TerminalCell.BLANK
            } else if (TerminalCharWidth.of(cell.codePoint) > 1) {
                val half = if (index + 1 < cells.size) cells[index + 1] else null
                if (half == null || half.codePoint != CONTINUATION_CODE_POINT) cells[index] = TerminalCell.BLANK
            }
        }
    }

    /**
     * Where the row that starts at [offset] ends when it may hold [width]
     * columns: a fold never lands between a wide glyph's two halves, so the row
     * ends a column short and the glyph starts the next one.
     */
    private fun foldRowEnd(cells: List<TerminalCell>, offset: Int, width: Int): Int {
        var end = (offset + width).coerceAtMost(cells.size)
        if (end < cells.size && cells[end].codePoint == CONTINUATION_CODE_POINT) end--
        return if (end <= offset) (offset + 1).coerceAtMost(cells.size) else end
    }

    /** Erase from the cursor to the end of its line, cutting a glyph only as a whole. */
    private fun truncateLineAtCursorLocked(line: TerminalLine) {
        val cut = if (cursorX > 0 && isContinuation(line.cellAt(cursorX))) cursorX - 1 else cursorX
        line.truncateFrom(cut)
    }

    // ------------------------------------------------------------ escape --

    private fun feedEscape(codePoint: Int) {
        parserState = ParserState.GROUND
        when {
            codePoint == '['.code -> {
                parserState = ParserState.CSI_ENTRY
                csiParams.clear()
                csiPrivate = false
                csiIntermediate = ' '
            }
            codePoint == ']'.code -> {
                parserState = ParserState.OSC_STRING
                oscBuffer.setLength(0)
            }
            codePoint == 'P'.code || codePoint == 'X'.code || codePoint == '^'.code || codePoint == '_'.code ->
                parserState = ParserState.STRING_IGNORE // DCS/SOS/PM/APC: consume to ST
            codePoint == '7'.code -> saveCursorLocked()
            codePoint == '8'.code -> restoreCursorLocked()
            codePoint == 'c'.code -> hardResetLocked()
            codePoint == '='.code || codePoint == '>'.code -> Unit // keypad modes: ignored
            codePoint == 'M'.code -> reverseLineFeedLocked() // RI
            codePoint == 'E'.code -> lineFeedLocked() // NEL
            codePoint in 0x20..0x2F -> { // intermediate (charset selection "#(", "(", "+" …)
                parserState = ParserState.ESCAPE_INTERMEDIATE
                csiIntermediate = codePoint.toChar()
            }
            codePoint == ESC -> parserState = ParserState.ESCAPE
            else -> unknownSequenceCountField++
        }
    }

    private fun feedEscapeIntermediate(codePoint: Int) {
        parserState = ParserState.GROUND
        when {
            codePoint == '8'.code && csiIntermediate == '#' -> decalnLocked()
            codePoint == ESC -> parserState = ParserState.ESCAPE
            // DEC designate: `ESC ( <final>` names G0, `ESC ) <final>` names G1.
            // Only the special graphics set ('0') changes anything; every other
            // designation (US 'B', the national replacement sets) leaves ASCII,
            // so a stream that names a set this emulator does not carry still
            // prints plain text instead of inventing glyphs.
            csiIntermediate == '(' -> designateCharset(g0 = true, designator = codePoint)
            csiIntermediate == ')' -> designateCharset(g0 = false, designator = codePoint)
            else -> Unit // '*', '+' (G2/G3) and other intermediates: safely consumed
        }
    }

    private fun designateCharset(g0: Boolean, designator: Int) {
        val charset = if (designator == '0'.code) TerminalCharset.DecSpecialGraphics else TerminalCharset.Ascii
        if (g0) g0Charset = charset else g1Charset = charset
    }

    /**
     * The DEC special graphics set (the one `ESC ( 0` selects, and the set every
     * box-drawing TUI draws its frames with): the printing characters 0x5F–0x7E
     * are re-routed to line art and symbols. The translation is deliberately
     * narrow — only that block, only while the designated slot is the graphics
     * set — so ordinary text is never rewritten, and the mapped glyphs are all
     * one column wide (they are East Asian Ambiguous, which this grid keeps
     * narrow like xterm without `unicode11`).
     */
    private fun translateCharset(codePoint: Int): Int {
        val charset = if (shiftedOut) g1Charset else g0Charset
        if (charset != TerminalCharset.DecSpecialGraphics) return codePoint
        if (codePoint < 0x5F || codePoint > 0x7E) return codePoint
        return DEC_SPECIAL_GRAPHICS[codePoint - 0x5F]
    }

    private fun reverseLineFeedLocked() {
        if (cursorY == topMargin) {
            scrollRegionDownLocked(1)
        } else if (cursorY > 0) {
            cursorY--
        }
    }

    private fun decalnLocked() {
        val cell = TerminalCell('E'.code, TerminalStyle())
        for (row in 0 until rows) {
            val line = activeBuffer.lineAt(row)
            line.isWrapped = false
            for (col in 0 until cols) line.setCell(col, cell)
        }
    }

    // ---------------------------------------------------------------- CSI --

    private fun feedCsi(codePoint: Int) {
        when {
            parserState == ParserState.CSI_ENTRY && codePoint == '?'.code -> {
                csiPrivate = true
                parserState = ParserState.CSI_PARAM
            }
            parserState == ParserState.CSI_ENTRY && codePoint == '>'.code -> {
                csiPrivate = false // CSI > … secondary: parsed then ignored per-command
                parserState = ParserState.CSI_PARAM
            }
            parserState == ParserState.CSI_ENTRY && codePoint in 0x30..0x39 -> {
                csiParams.clear()
                csiParams.add(codePoint - '0'.code)
                parserState = ParserState.CSI_PARAM
            }
            parserState == ParserState.CSI_ENTRY && codePoint == ';'.code -> {
                csiParams.clear()
                csiParams.add(0)
                csiParams.add(0)
                parserState = ParserState.CSI_PARAM
            }
            parserState == ParserState.CSI_PARAM && codePoint in 0x30..0x39 -> {
                if (csiParams.isEmpty()) csiParams.add(0)
                val last = csiParams.size - 1
                // Cap guards against hostile streams: 20+ digit params would
                // overflow Int; nothing real emits params > 65535.
                csiParams[last] = (csiParams[last] * 10 + (codePoint - '0'.code)).coerceAtMost(MAX_PARAM_VALUE)
            }
            parserState == ParserState.CSI_PARAM && (codePoint == ';'.code || codePoint == ':'.code) -> {
                // ':' sub-params flattened to ';' (SGR 38:2:… form); count cap
                // bounds memory on junk streams.
                if (csiParams.size < MAX_CSI_PARAMS) csiParams.add(0)
            }
            codePoint in 0x20..0x2F && parserState != ParserState.CSI_IGNORE -> {
                csiIntermediate = codePoint.toChar()
                parserState = ParserState.CSI_INTERMEDIATE
            }
            codePoint in 0x40..0x7E -> {
                if (parserState == ParserState.CSI_IGNORE) {
                    parserState = ParserState.GROUND
                    return
                }
                parserState = ParserState.GROUND
                dispatchCsi(codePoint.toChar())
            }
            codePoint == ESC -> parserState = ParserState.ESCAPE // malformed; try to resync
            else -> parserState = ParserState.CSI_IGNORE
        }
    }

    private fun isCsiTerminator(codePoint: Int): Boolean = codePoint in 0x40..0x7E

    private fun param(index: Int, default: Int): Int = csiParams.getOrNull(index)?.takeIf { it != 0 } ?: default

    private fun rawParam(index: Int): Int = csiParams.getOrNull(index) ?: 0

    private fun dispatchCsi(final: Char) {
        when (final) {
            'A' -> moveCursor(vertical = -param(0, 1))
            'B' -> moveCursor(vertical = param(0, 1))
            'C' -> moveCursor(horizontal = param(0, 1))
            'D' -> moveCursor(horizontal = -param(0, 1))
            'E' -> { moveCursor(vertical = param(0, 1)); cursorX = 0 } // CNL
            'F' -> { moveCursor(vertical = -param(0, 1)); cursorX = 0 } // CPL
            'G', '`' -> cursorX = (param(0, 1) - 1).coerceIn(0, cols - 1) // CHA/HPA
            'd' -> { // VPA
                val row = param(0, 1) - 1
                cursorY = rowOriginToScreen(row)
            }
            'H', 'f' -> { // CUP
                val row = param(0, 1) - 1
                val col = param(1, 1) - 1
                cursorY = rowOriginToScreen(row)
                cursorX = col.coerceIn(0, cols - 1)
            }
            'J' -> eraseDisplay(rawParam(0))
            'K' -> eraseLine(rawParam(0))
            'X' -> // ECH: blank cells in place, whole glyphs (a wide glyph is
                // erased on both of its columns, never cut in half).
                blankGlyphsLocked(activeBuffer.lineAt(cursorY), cursorX, cursorX + param(0, 1))
            'P' -> { // DCH: delete cells, shifting the tail left
                val line = activeBuffer.lineAt(cursorY)
                val count = param(0, 1)
                val from = cursorX.coerceAtMost(line.cellCount)
                val cells = line.cells
                val end = (from + count).coerceAtMost(cells.size)
                repeat(end - from) { cells.removeAt(from) }
                // A shift can separate a wide glyph from its right half: the
                // orphaned half becomes a blank column of its own.
                repairGlyphsLocked(line)
            }
            '@' -> { // ICH: insert blanks at cursor
                val line = activeBuffer.lineAt(cursorY)
                val count = param(0, 1)
                val from = cursorX.coerceAtMost(line.cellCount)
                // Clamp to the remaining width: an unclamped 16-bit param on
                // a narrow line would materialise ~65k blank cells.
                val blanks = count.coerceAtMost(cols - from).coerceAtLeast(0)
                repeat(blanks) { line.cells.add(from, TerminalCell.BLANK) }
                // Inserting between a wide glyph's halves removes the glyph.
                repairGlyphsLocked(line)
            }
            'L' -> insertLines(param(0, 1))
            'M' -> deleteLines(param(0, 1))
            'S' -> scrollRegionUpLocked(param(0, 1))
            'T' -> scrollRegionDownLocked(param(0, 1))
            'm' -> applySgr()
            'r' -> { // DECSTBM
                val top = param(0, 1) - 1
                val bottom = param(1, rows) - 1
                setScrollRegionLocked(top, bottom)
            }
            's' -> saveCursorLocked()
            'u' -> restoreCursorLocked()
            'h' -> if (csiPrivate) applyPrivateModes(set = true) else unknownSequenceCountField++
            'l' -> if (csiPrivate) applyPrivateModes(set = false) else unknownSequenceCountField++
            else -> unknownSequenceCountField++ // DA/DSR/SCUSR/DECSTR etc.: ignored
        }
        wrapPending = false
    }

    private fun moveCursor(vertical: Int = 0, horizontal: Int = 0) {
        if (vertical != 0) {
            val target = cursorY + vertical
            cursorY = target.coerceIn(topMargin, bottomMargin)
        }
        if (horizontal != 0) {
            val target = cursorX + horizontal
            cursorX = target.coerceIn(0, cols - 1)
        }
    }

    /** Origin-mode-aware row mapping (DECOM: CUP rows count from the top margin). */
    private fun rowOriginToScreen(row: Int): Int {
        val rowInRegion = if (originMode) row.coerceIn(0, bottomMargin - topMargin) else row.coerceIn(0, rows - 1)
        return if (originMode) topMargin + rowInRegion else rowInRegion
    }

    private fun eraseDisplay(mode: Int) {
        when (mode) {
            0 -> {
                truncateLineAtCursorLocked(activeBuffer.lineAt(cursorY))
                for (row in cursorY + 1 until rows) activeBuffer.lineAt(row).clear()
            }
            1 -> {
                for (row in 0 until cursorY) activeBuffer.lineAt(row).clear()
                blankGlyphsLocked(activeBuffer.lineAt(cursorY), 0, cursorX + 1)
            }
            2 -> for (row in 0 until rows) activeBuffer.lineAt(row).clear()
            3 -> activeBuffer.scrollback.clear() // xterm SCROLLBACK erase
            else -> unknownSequenceCountField++
        }
    }

    private fun eraseLine(mode: Int) {
        val line = activeBuffer.lineAt(cursorY)
        when (mode) {
            0 -> truncateLineAtCursorLocked(line)
            1 -> blankGlyphsLocked(line, 0, cursorX + 1)
            2 -> line.clear()
            else -> unknownSequenceCountField++
        }
    }

    /** IL: blank lines inserted at the cursor, region tail dropped. No scrollback growth. */
    private fun insertLines(count: Int) {
        if (cursorY < topMargin || cursorY > bottomMargin) return
        val n = count.coerceIn(0, bottomMargin - cursorY + 1)
        repeat(n) {
            activeBuffer.screen.removeAt(bottomMargin)
            activeBuffer.screen.add(cursorY, TerminalLine())
        }
    }

    /** DL: lines at the cursor removed, blanks appended at the region bottom. */
    private fun deleteLines(count: Int) {
        if (cursorY < topMargin || cursorY > bottomMargin) return
        val n = count.coerceIn(0, bottomMargin - cursorY + 1)
        repeat(n) {
            activeBuffer.screen.removeAt(cursorY)
            activeBuffer.screen.add(bottomMargin, TerminalLine())
        }
    }

    private fun setScrollRegionLocked(top: Int, bottom: Int) {
        if (top < 0 || bottom >= rows || top >= bottom) {
            topMargin = 0
            bottomMargin = rows - 1
        } else {
            topMargin = top
            bottomMargin = bottom
        }
        cursorY = if (originMode) topMargin else 0
        cursorX = 0
    }

    private fun clampMarginsLocked() {
        topMargin = topMargin.coerceIn(0, rows - 2)
        bottomMargin = bottomMargin.coerceIn(topMargin + 1, rows - 1)
    }

    private fun applyPrivateModes(set: Boolean) {
        var index = 0
        while (index < csiParams.size) {
            when (val mode = rawParam(index)) {
                1049 -> if (set) enterAltScreenLocked(saveCursor = true) else exitAltScreenLocked(restoreCursor = true)
                47, 1047 -> if (set) enterAltScreenLocked(saveCursor = false) else exitAltScreenLocked(restoreCursor = false)
                25 -> cursorVisible = set
                7 -> autowrap = set
                6 -> {
                    originMode = set
                    cursorY = if (originMode) topMargin else 0
                    cursorX = 0
                }
                1000, 1001, 1002, 1003, 1004, 1005, 1006, 1015, 9 -> Unit // mouse modes: ignored
                2004 -> Unit // bracketed paste tracked nowhere: pastes stay raw (web parity)
                else -> unknownSequenceCountField++
            }
            index++
        }
    }

    private fun enterAltScreenLocked(saveCursor: Boolean) {
        if (altScreenActive) return
        if (saveCursor) savedMain = captureStateLocked()
        altScreenActive = true
        activeBuffer = altBuffer
        for (row in 0 until rows) altBuffer.lineAt(row).clear()
        cursorX = 0
        cursorY = 0
        topMargin = 0
        bottomMargin = rows - 1
        originMode = false
    }

    private fun exitAltScreenLocked(restoreCursor: Boolean) {
        if (!altScreenActive) return
        altScreenActive = false
        activeBuffer = mainBuffer
        topMargin = 0
        bottomMargin = rows - 1
        originMode = false
        if (restoreCursor) restoreStateLocked(savedMain)
        else {
            cursorX = 0
            cursorY = 0
        }
    }

    // --------------------------------------------------------------- SGR --

    private fun applySgr() {
        if (csiParams.isEmpty()) {
            currentStyle = TerminalStyle()
            return
        }
        var index = 0
        while (index < csiParams.size) {
            when (val code = csiParams[index]) {
                0 -> currentStyle = TerminalStyle()
                1 -> currentStyle = currentStyle.copy(bold = true)
                2 -> currentStyle = currentStyle.copy(faint = true)
                3 -> currentStyle = currentStyle.copy(italic = true)
                4 -> currentStyle = currentStyle.copy(underline = true)
                5 -> currentStyle = currentStyle.copy(blink = true)
                7 -> currentStyle = currentStyle.copy(inverse = true)
                8 -> currentStyle = currentStyle.copy(invisible = true)
                9 -> currentStyle = currentStyle.copy(strikethrough = true)
                21 -> currentStyle = currentStyle.copy(bold = false) // xterm: "double underline" ≈ bold off is the common read; harmless either way
                22 -> currentStyle = currentStyle.copy(bold = false, faint = false)
                23 -> currentStyle = currentStyle.copy(italic = false)
                24 -> currentStyle = currentStyle.copy(underline = false)
                25 -> currentStyle = currentStyle.copy(blink = false)
                27 -> currentStyle = currentStyle.copy(inverse = false)
                28 -> currentStyle = currentStyle.copy(invisible = false)
                29 -> currentStyle = currentStyle.copy(strikethrough = false)
                in 30..37 -> currentStyle = currentStyle.copy(foreground = TerminalColor.Indexed(code - 30))
                38 -> index += applyExtendedColor(index, isForeground = true)
                39 -> currentStyle = currentStyle.copy(foreground = TerminalColor.Default)
                in 40..47 -> currentStyle = currentStyle.copy(background = TerminalColor.Indexed(code - 40))
                48 -> index += applyExtendedColor(index, isForeground = false)
                49 -> currentStyle = currentStyle.copy(background = TerminalColor.Default)
                in 90..97 -> currentStyle = currentStyle.copy(foreground = TerminalColor.Indexed(code - 90 + 8))
                in 100..107 -> currentStyle = currentStyle.copy(background = TerminalColor.Indexed(code - 100 + 8))
                else -> unknownSequenceCountField++
            }
            index++
        }
    }

    /**
     * SGR 38/48 extended color: `38;5;n`, `38;2;r;g;b` (and the ':' forms the
     * CSI layer already flattened). Returns how many extra params were consumed.
     */
    private fun applyExtendedColor(index: Int, isForeground: Boolean): Int {
        val kind = rawParam(index + 1)
        return when (kind) {
            5 -> {
                val colorIndex = rawParam(index + 2).coerceIn(0, 255)
                currentStyle = if (isForeground) {
                    currentStyle.copy(foreground = TerminalColor.Indexed(colorIndex))
                } else {
                    currentStyle.copy(background = TerminalColor.Indexed(colorIndex))
                }
                2
            }
            2 -> {
                val r = rawParam(index + 2).coerceIn(0, 255)
                val g = rawParam(index + 3).coerceIn(0, 255)
                val b = rawParam(index + 4).coerceIn(0, 255)
                val rgb = (r shl 16) or (g shl 8) or b
                currentStyle = if (isForeground) {
                    currentStyle.copy(foreground = TerminalColor.Rgb(rgb))
                } else {
                    currentStyle.copy(background = TerminalColor.Rgb(rgb))
                }
                4
            }
            else -> {
                unknownSequenceCountField++
                0
            }
        }
    }

    // ----------------------------------------------------- save / restore --

    private class SavedState(
        val cursorX: Int = 0,
        val cursorY: Int = 0,
        val style: TerminalStyle = TerminalStyle(),
        val originMode: Boolean = false,
        // xterm's DECSC carries the charset designations and the shift state
        // too: a TUI that saves the cursor inside a frame and restores it after
        // redrawing must come back to the same glyph set.
        val g0: TerminalCharset = TerminalCharset.Ascii,
        val g1: TerminalCharset = TerminalCharset.Ascii,
        val shiftedOut: Boolean = false,
    )

    private fun captureStateLocked() = SavedState(cursorX, cursorY, currentStyle, originMode, g0Charset, g1Charset, shiftedOut)

    private fun saveCursorLocked() {
        if (altScreenActive) savedAlt = captureStateLocked() else savedMain = captureStateLocked()
    }

    private fun restoreCursorLocked() = restoreStateLocked(
        if (altScreenActive) savedAlt else savedMain,
    )

    private fun restoreStateLocked(state: SavedState) {
        cursorX = state.cursorX.coerceIn(0, cols - 1)
        cursorY = state.cursorY.coerceIn(topMargin, bottomMargin)
        currentStyle = state.style
        originMode = state.originMode
        g0Charset = state.g0
        g1Charset = state.g1
        shiftedOut = state.shiftedOut
        wrapPending = false
    }

    private fun hardResetLocked() {
        mainBuffer.screen.clear()
        repeat(rows) { mainBuffer.screen.addLast(TerminalLine()) }
        mainBuffer.scrollback.clear()
        altBuffer.screen.clear()
        repeat(rows) { altBuffer.screen.addLast(TerminalLine()) }
        altBuffer.scrollback.clear()
        altScreenActive = false
        activeBuffer = mainBuffer
        cursorX = 0
        cursorY = 0
        currentStyle = TerminalStyle()
        wrapPending = false
        topMargin = 0
        bottomMargin = rows - 1
        originMode = false
        autowrap = true
        cursorVisible = true
        g0Charset = TerminalCharset.Ascii
        g1Charset = TerminalCharset.Ascii
        shiftedOut = false
        parserState = ParserState.GROUND
    }

    // -------------------------------------------------------------- OSC --

    private fun feedOsc(codePoint: Int) {
        when {
            codePoint == 7 -> parserState = ParserState.GROUND // BEL terminator
            codePoint == ESC -> parserState = ParserState.OSC_ESCAPE
            codePoint == 127 -> Unit
            else -> if (oscBuffer.length < MAX_OSC_LENGTH) oscBuffer.appendCodePoint(codePoint)
        }
    }

    // ------------------------------------------------------------- reflow --

    private fun reflowMainLocked(newCols: Int, newRows: Int) {
        val oldLines = mainBuffer.allLines()
        val oldScrollbackCount = mainBuffer.scrollbackCount

        // 1. Un-join wrapped lines into logical lines (cells + wrap flag).
        data class Logical(var cells: ArrayList<TerminalCell>, var startIndex: Int)

        val logicalLines = ArrayList<Logical>(oldLines.size)
        var current: Logical? = null
        oldLines.forEachIndexed { index, line ->
            if (current == null || !line.isWrapped) {
                current = Logical(ArrayList(line.cells), index)
                logicalLines.add(current!!)
            } else {
                current!!.cells.addAll(line.cells)
            }
        }

        // 2. Which logical line holds the cursor?
        val cursorAbsolute = oldScrollbackCount + cursorY
        var cursorLogicalIndex = 0
        logicalLines.forEachIndexed { index, logical ->
            if (cursorAbsolute >= logical.startIndex && cursorAbsolute < logical.startIndex +
                visualSpan(logical.cells, cols)
            ) {
                cursorLogicalIndex = index
            }
        }
        // Fallback: cursor sits past the last line's start — keep it on the last logical line.
        // (visualSpan below counts this logical line's rows at the OLD width.)

        // 3. Re-wrap every logical line at the new width.
        val rebuilt = ArrayList<TerminalLine>(oldLines.size)
        val logicalRowOffsets = IntArray(logicalLines.size)
        logicalLines.forEachIndexed { index, logical ->
            logicalRowOffsets[index] = rebuilt.size
            if (logical.cells.isEmpty()) {
                rebuilt.add(TerminalLine())
                return@forEachIndexed
            }
            var offset = 0
            while (offset < logical.cells.size) {
                // A fold never lands between a double-width glyph's halves: the
                // row ends a column short and the glyph starts the next one, so
                // the continuation cell always travels with its glyph.
                val end = foldRowEnd(logical.cells, offset, newCols)
                val line = TerminalLine(ArrayList(logical.cells.subList(offset, end)))
                // Continuation chunks keep the wrap flag so a later resize can
                // un-join them again; the first chunk is a line start.
                line.isWrapped = offset > 0
                rebuilt.add(line)
                offset = end
            }
        }

        // 4. Redistribute: scrollback (capped) + screen (last newRows).
        cols = newCols
        rows = newRows
        mainBuffer.screen.clear()
        mainBuffer.scrollback.clear()
        val keepFrom = rebuilt.size.coerceAtLeast(newRows) - newRows
        for (index in 0 until keepFrom) {
            if (mainBuffer.scrollback.size >= mainBuffer.scrollbackLimit) {
                mainBuffer.scrollback.removeFirst()
            }
            mainBuffer.scrollback.addLast(rebuilt[index])
        }
        for (index in keepFrom until rebuilt.size) {
            mainBuffer.screen.addLast(rebuilt[index])
        }
        while (mainBuffer.screen.size < newRows) mainBuffer.screen.addLast(TerminalLine())
        mainBuffer.setRows(newRows)

        // 5. Cursor: same logical line, its LAST visual row, column clamped.
        if (logicalLines.isEmpty()) {
            cursorY = 0
        } else {
            val clampedLogical = cursorLogicalIndex.coerceIn(0, logicalLines.size - 1)
            val rowStart = logicalRowOffsets[clampedLogical]
            val rowEnd = if (clampedLogical + 1 < logicalLines.size) logicalRowOffsets[clampedLogical + 1] else rebuilt.size
            val lastRow = (rowEnd - 1).coerceAtLeast(rowStart)
            cursorY = (lastRow - mainBuffer.scrollback.size).coerceIn(0, newRows - 1)
        }
        cursorX = cursorX.coerceIn(0, newCols - 1)
    }

    /** How many visual rows a logical line occupies at [width] (>= 1), with the same folds [foldRowEnd] makes. */
    private fun visualSpan(logical: ArrayList<TerminalCell>, width: Int): Int {
        var rows = 0
        var offset = 0
        while (offset < logical.size) {
            offset = foldRowEnd(logical, offset, width)
            rows++
        }
        return rows.coerceAtLeast(1)
    }

    // ----------------------------------------------------------- snapshot --

    private fun buildSnapshotLocked(): TerminalSnapshot {
        val lines = ArrayList<TerminalSnapshotLine>(mainBuffer.scrollbackCount + rows)
        if (altScreenActive) {
            for (row in 0 until rows) lines.add(buildLineRuns(altBuffer.lineAt(row)))
            return TerminalSnapshot(
                cols = cols,
                rows = rows,
                scrollbackCount = 0,
                cursorLine = cursorY,
                cursorCol = cursorX,
                cursorVisible = cursorVisible,
                lines = lines,
            )
        }
        mainBuffer.scrollback.forEach { lines.add(buildLineRuns(it)) }
        val cursorAbsolute = mainBuffer.scrollbackCount + cursorY
        for (row in 0 until rows) {
            val line = mainBuffer.lineAt(row)
            val absolute = mainBuffer.scrollbackCount + row
            lines.add(buildLineRuns(line, markCursor = absolute == cursorAbsolute))
        }
        return TerminalSnapshot(
            cols = cols,
            rows = rows,
            scrollbackCount = mainBuffer.scrollbackCount,
            cursorLine = cursorAbsolute,
            cursorCol = cursorX,
            cursorVisible = cursorVisible,
            lines = lines,
        )
    }

    private fun buildLineRuns(line: TerminalLine, markCursor: Boolean = false): TerminalSnapshotLine {
        val runs = ArrayList<TerminalRun>(8)
        val text = StringBuilder()
        var style: TerminalStyle? = null

        fun flush() {
            val current = style
            if (text.isNotEmpty() && current != null) {
                runs.add(TerminalRun(text.toString(), current))
            }
            text.setLength(0)
        }

        // A double-width glyph is one glyph in two columns, so the runs carry it
        // once (from the cell that owns the code point) and skip its
        // continuation cell. A cursor parked on the right half belongs to the
        // glyph it is half of, and marks that glyph's cell.
        val cursorCell = if (!markCursor) {
            -1
        } else if (cursorX > 0 && line.cellAt(cursorX)?.codePoint == CONTINUATION_CODE_POINT) {
            cursorX - 1
        } else {
            cursorX
        }

        line.cells.forEachIndexed { index, cell ->
            if (cell.codePoint == CONTINUATION_CODE_POINT) return@forEachIndexed
            // Character.toChars handles supplementary code points (surrogate pair);
            // the marks ride the glyph and take no column.
            val glyph = String(Character.toChars(cell.codePoint)) + cell.marks
            if (index == cursorCell) {
                flush()
                runs.add(TerminalRun(glyph, cell.style, isCursor = true))
                // Continue the run after the cursor with the cursor cell's style
                // so same-styled neighbors merge without an extra flush.
                style = cell.style
                return@forEachIndexed
            }
            if (style == null) {
                style = cell.style
            } else if (cell.style != style) {
                flush()
                style = cell.style
            }
            text.append(glyph)
        }
        flush()
        if (markCursor && cursorX >= line.cellCount) {
            // Cursor sits on an unwritten (ragged-right) cell: emit a blank
            // flagged run so the block cursor still renders.
            runs.add(TerminalRun(" ", TerminalStyle(), isCursor = true))
        }
        return TerminalSnapshotLine(runs, line.isWrapped)
    }

    companion object {
        const val DEFAULT_COLS = 80
        const val DEFAULT_ROWS = 24
        const val MIN_COLS = 2
        const val MAX_COLS = 500
        const val MIN_ROWS = 2
        const val MAX_ROWS = 200
        /** A cell whose code point is NUL is a wide glyph's right half (see [TerminalCell.CONTINUATION]). */
        const val CONTINUATION_CODE_POINT = 0
        private const val ESC = 27
        private const val MAX_OSC_LENGTH = 8192
        private const val MAX_CSI_PARAMS = 32
        private const val MAX_PARAM_VALUE = 65535

        /**
         * DEC special graphics (VT100 `ESC ( 0`), indexed from 0x5F. Every other
         * printing character keeps its ASCII meaning while the set is selected.
         */
        private val DEC_SPECIAL_GRAPHICS = intArrayOf(
            ' '.code, // 0x5F '_' blank
            0x25C6, // 0x60 `  diamond
            0x2592, // a  checker board
            0x2409, // b  HT symbol
            0x240C, // c  FF symbol
            0x240D, // d  CR symbol
            0x240A, // e  LF symbol
            0x00B0, // f  degree
            0x00B1, // g  plus/minus
            0x2424, // h  NL symbol
            0x240B, // i  VT symbol
            0x2518, // j  lower right corner
            0x2510, // k  upper right corner
            0x250C, // l  upper left corner
            0x2514, // m  lower left corner
            0x253C, // n  crossing lines
            0x23BA, // o  horizontal line 1
            0x23BB, // p  horizontal line 3
            0x2500, // q  horizontal line 5
            0x23BC, // r  horizontal line 7
            0x23BD, // s  horizontal line 9
            0x251C, // t  left tee
            0x2524, // u  right tee
            0x2534, // v  bottom tee
            0x252C, // w  top tee
            0x2502, // x  vertical line
            0x2264, // y  less than or equal
            0x2265, // z  greater than or equal
            0x03C0, // {  pi
            0x2260, // |  not equal
            0x00A3, // }  pound sign
            0x00B7, // ~  centered dot
        )
    }
}

/** The two graphics sets this grid carries (DEC charset designation). */
internal enum class TerminalCharset { Ascii, DecSpecialGraphics }

/**
 * Columns a code point claims on the grid — the terminal's own `wcwidth`.
 *
 * - **2** for East Asian Wide and Fullwidth characters: CJK ideographs, kana,
 *   Hangul syllables, the fullwidth forms block, and the emoji pictograms. A
 *   font draws these twice as wide as a Latin cell, so the grid gives them two.
 * - **0** for combining marks, joiners and selectors (`U+0301`, ZWJ, the
 *   variation selectors, the emoji skin-tone modifiers): they ride the glyph
 *   before them and move nothing.
 * - **1** for everything else, ambiguous-width characters included — `─│┌` box
 *   art and `°±π` from the DEC graphics set stay one column, as they do in
 *   xterm without the `unicode11` addon, so line art keeps lining up with the
 *   ASCII around it.
 */
internal object TerminalCharWidth {

    fun of(codePoint: Int): Int = when {
        // NUL is the continuation marker and controls never print; neither may
        // claim a column if one ever reaches the printer.
        codePoint < 0x20 -> 0
        isZeroWidth(codePoint) -> 0
        isWide(codePoint) -> 2
        else -> 1
    }

    private fun isZeroWidth(codePoint: Int): Boolean = when (Character.getType(codePoint).toByte()) {
        Character.NON_SPACING_MARK, Character.ENCLOSING_MARK, Character.FORMAT -> true
        else -> codePoint in 0x1160..0x11FF || // Hangul Jamo medial/final: drawn inside the syllable
            codePoint in 0x1F3FB..0x1F3FF // emoji skin-tone modifiers: recolor the glyph before them
    }

    private fun isWide(codePoint: Int): Boolean {
        var low = 0
        var high = WIDE_RANGES.size / 2 - 1
        while (low <= high) {
            val mid = (low + high) / 2
            when {
                codePoint < WIDE_RANGES[mid * 2] -> high = mid - 1
                codePoint > WIDE_RANGES[mid * 2 + 1] -> low = mid + 1
                else -> return true
            }
        }
        return false
    }

    /** East Asian Width `W`/`F` ranges, as `[start, end]` pairs in ascending order. */
    private val WIDE_RANGES = intArrayOf(
        0x1100, 0x115F, // Hangul Jamo initial consonants
        0x2329, 0x232A, // angle brackets
        0x2E80, 0x303E, // CJK radicals, Kangxi, CJK symbols (0x303F is narrow)
        0x3041, 0x33FF, // kana, Bopomofo, Hangul compat jamo, CJK compatibility
        0x3400, 0x4DBF, // CJK extension A
        0x4E00, 0x9FFF, // CJK unified ideographs
        0xA000, 0xA4CF, // Yi
        0xA960, 0xA97F, // Hangul Jamo extended-A
        0xAC00, 0xD7A3, // Hangul syllables
        0xF900, 0xFAFF, // CJK compatibility ideographs
        0xFE10, 0xFE19, // vertical forms
        0xFE30, 0xFE6F, // CJK compatibility forms
        0xFF00, 0xFF60, // fullwidth forms
        0xFFE0, 0xFFE6, // fullwidth signs
        0x16FE0, 0x16FE4, // ideographic symbols
        0x17000, 0x18AFF, // Tangut
        0x1B000, 0x1B2FF, // kana supplement
        0x1F004, 0x1F004, // mahjong tile
        0x1F0CF, 0x1F0CF, // joker
        0x1F18E, 0x1F18E, // AB button
        0x1F191, 0x1F19A, // squared CL…VS
        0x1F200, 0x1F320, // squared katakana, emoji faces
        0x1F32D, 0x1F335,
        0x1F337, 0x1F37C,
        0x1F37E, 0x1F393,
        0x1F3A0, 0x1F3CA,
        0x1F3CF, 0x1F3D3,
        0x1F3E0, 0x1F3F0,
        0x1F3F4, 0x1F3F4,
        0x1F3F8, 0x1F43E,
        0x1F440, 0x1F440,
        0x1F442, 0x1F4FC,
        0x1F4FF, 0x1F53D,
        0x1F54B, 0x1F54E,
        0x1F550, 0x1F567,
        0x1F57A, 0x1F57A,
        0x1F595, 0x1F596,
        0x1F5A4, 0x1F5A4,
        0x1F5FB, 0x1F64F,
        0x1F680, 0x1F6C5,
        0x1F6CC, 0x1F6CC,
        0x1F6D0, 0x1F6D2,
        0x1F6D5, 0x1F6D7,
        0x1F6EB, 0x1F6EC,
        0x1F6F4, 0x1F6FC,
        0x1F7E0, 0x1F7EB,
        0x1F90C, 0x1F93A,
        0x1F93C, 0x1F945,
        0x1F947, 0x1F9FF,
        0x1FA70, 0x1FA7C,
        0x1FA80, 0x1FA88,
        0x1FA90, 0x1FABD,
        0x1FAC0, 0x1FAC5,
        0x1FAD0, 0x1FAD9,
        0x1FAE0, 0x1FAE8,
        0x1FAF0, 0x1FAF8,
        0x20000, 0x3FFFD, // CJK extensions B and beyond
    )
}

/** One styled text run in a render snapshot. */
data class TerminalRun(
    val text: String,
    val style: TerminalStyle,
    /** True when this single-cell run sits under the cursor (block cursor rendering). */
    val isCursor: Boolean = false,
)

/** A line of a render snapshot, as merged style runs. */
data class TerminalSnapshotLine(
    val runs: List<TerminalRun>,
    val isWrapped: Boolean,
)

/**
 * Immutable full-buffer snapshot for one frame: scrollback + screen lines in
 * order. `lines[i]` is scrollback while `i < scrollbackCount`, else screen row
 * `i - scrollbackCount`. The cursor cell is flagged inside
 * [TerminalSnapshotLine.runs] (`isCursor`) instead of being a separate
 * coordinate overlay, so LazyColumn item layout stays trivial.
 */
data class TerminalSnapshot(
    val cols: Int,
    val rows: Int,
    val scrollbackCount: Int,
    /** Absolute line index (into [lines]) of the cursor row. */
    val cursorLine: Int,
    val cursorCol: Int,
    val cursorVisible: Boolean,
    val lines: List<TerminalSnapshotLine>,
)
