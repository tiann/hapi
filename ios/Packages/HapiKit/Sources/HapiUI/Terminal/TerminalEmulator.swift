import Foundation

/// Pure-Swift VT100 / xterm-256color / 24-bit Truecolor terminal emulator.
///
/// Designed for interactive shells (bash/zsh/fish/vim/tmux) and modern coding
/// agent TUIs (Claude Code Ink, Codex TUI, Bubbletea/AGY): supports alternate
/// screen buffers, DECSTBM scroll regions, synchronized output (`DECSET 2026`),
/// bracketed paste (`DECSET 2004`), application cursor keys (`DECCKM`), cursor
/// position & OSC 10/11 color queries, DEC Special Graphics, CJK/Emoji display
/// width, and bounded primary scrollback with dirty-row tracking.
public final class TerminalEmulator {
    // MARK: - Dimensions & Buffers

    public private(set) var cols: Int
    public private(set) var rows: Int
    public let maxScrollback: Int

    /// Active visible viewport rows (`count == rows`).
    public private(set) var grid: [TerminalRow]
    /// Primary scrollback lines (oldest at index 0; empty while in alt-screen view).
    public private(set) var scrollback: [TerminalRow] = []

    public private(set) var cursorRow: Int = 0
    public private(set) var cursorCol: Int = 0
    public private(set) var cursorVisible: Bool = true
    public private(set) var cursorStyle: TerminalCursorStyle = .block

    public private(set) var title: String = ""
    public private(set) var isUsingAlternateScreen: Bool = false
    public private(set) var applicationCursorKeys: Bool = false
    public private(set) var bracketedPasteMode: Bool = false
    public private(set) var synchronizedOutputActive: Bool = false
    public private(set) var mouseReportingEnabled: Bool = false
    public private(set) var sgrMouseMode: Bool = false

    /// Monotonic revision bumped whenever visible content/cursor changes (deferred during `?2026`).
    public private(set) var generation: UInt64 = 0
    /// Palette used to answer `OSC 10/11` color queries.
    public var palette: TerminalPalette = .forTheme(.dark)

    /// Invoked synchronously when the emulator answers a terminal query (`CSI 6n`, `DA`, `OSC 10/11`).
    public var onReply: ((String) -> Void)?
    /// Invoked when `OSC 0` / `OSC 2` changes the terminal title.
    public var onTitleChange: ((String) -> Void)?

    // MARK: - Internal State

    private var pendingWrap: Bool = false
    private var autowrap: Bool = true
    private var originMode: Bool = false
    private var insertMode: Bool = false
    private var newlineMode: Bool = false
    private var scrollTop: Int = 0
    private var scrollBottom: Int

    private var currentFg: TerminalColor = .defaultForeground
    private var currentBg: TerminalColor = .defaultBackground
    private var currentStyle: TerminalCellStyle = []

    // DEC Special Graphics G0/G1 charset switching
    private var g0LineDrawing: Bool = false
    private var g1LineDrawing: Bool = false
    private var activeCharsetG1: Bool = false

    private var tabStops: Set<Int> = []
    private var lastPrintedScalar: UnicodeScalar?
    private var lastPrintedPos: (row: Int, col: Int)?

    private struct SavedCursor {
        var row: Int
        var col: Int
        var fg: TerminalColor
        var bg: TerminalColor
        var style: TerminalCellStyle
        var originMode: Bool
        var autowrap: Bool
        var g0LineDrawing: Bool
        var g1LineDrawing: Bool
        var activeCharsetG1: Bool
    }

    private var savedPrimaryCursor: SavedCursor?
    private var savedAltCursor: SavedCursor?
    private var stashedPrimaryGrid: [TerminalRow]?

    // Dirty tracking for incremental CoreText invalidation
    private var dirtyRows: IndexSet = IndexSet()
    private var needsFullRedraw: Bool = true
    private var pendingSyncDirty: Bool = false

    // Incremental UTF-8 decoder buffer
    private var utf8Buffer: [UInt8] = []
    private var utf8ExpectedLength: Int = 0

    // VT parser state
    private enum ParseState {
        case ground
        case escape
        case escapeIntermediate(UInt8)
        case csiEntry
        case csiParam
        case oscString
        case oscEsc
        case dcsString
        case dcsEsc
    }

    private var parseState: ParseState = .ground
    private var csiPrefix: UInt8 = 0
    private var csiIntermediate: UInt8 = 0
    private var csiRawParams: [UInt8] = []
    private var oscBytes: [UInt8] = []

    private static let maxOSCBytes = 8192

    // MARK: - Init

    public init(cols: Int = 80, rows: Int = 24, maxScrollback: Int = 5_000) {
        let clampedCols = max(2, cols)
        let clampedRows = max(2, rows)
        self.cols = clampedCols
        self.rows = clampedRows
        self.maxScrollback = max(0, maxScrollback)
        self.scrollBottom = clampedRows - 1
        self.grid = (0..<clampedRows).map { _ in TerminalRow(cols: clampedCols) }
        resetTabStops()
    }

    // MARK: - Public Accessors

    /// Number of scrollback lines currently accessible (0 while in alternate screen).
    public var availableScrollbackCount: Int {
        isUsingAlternateScreen ? 0 : scrollback.count
    }

    /// Total line count (`availableScrollbackCount + rows`).
    public var totalLineCount: Int {
        availableScrollbackCount + rows
    }

    /// Returns the row at absolute index `0 ..< totalLineCount`.
    public func row(atAbsoluteLine line: Int) -> TerminalRow? {
        let sbCount = availableScrollbackCount
        if line < 0 || line >= sbCount + rows { return nil }
        if line < sbCount {
            return scrollback[line]
        }
        return grid[line - sbCount]
    }

    /// Extracts selected text across scrollback + active viewport, joining soft-wrapped lines.
    public func extractText(for selection: TerminalSelection) -> String {
        let (start, end) = selection.normalized
        let total = totalLineCount
        guard total > 0 else { return "" }
        let startLine = max(0, min(start.line, total - 1))
        let endLine = max(startLine, min(end.line, total - 1))

        var output = ""
        for lineIdx in startLine...endLine {
            guard let row = row(atAbsoluteLine: lineIdx) else { continue }
            let colStart = (lineIdx == startLine) ? max(0, min(start.col, row.cells.count - 1)) : 0
            let colEnd = (lineIdx == endLine) ? max(colStart, min(end.col, row.cells.count - 1)) : (row.cells.count - 1)

            var lineText = ""
            // If selection starts on the trailing half of a wide char, include its lead char.
            var c = colStart
            if c > 0 && row.cells[c].width == 0 && row.cells[c - 1].width == 2 {
                c -= 1
            }
            while c <= colEnd && c < row.cells.count {
                let cell = row.cells[c]
                if cell.width == 0 {
                    c += 1
                    continue
                }
                lineText.append(cell.grapheme.isEmpty ? " " : cell.grapheme)
                c += 1
            }

            // Trim trailing spaces unless this line soft-wraps directly into the next selected line.
            if lineIdx == endLine || !row.wrapped {
                while lineText.last == " " {
                    lineText.removeLast()
                }
            }
            output.append(lineText)
            if lineIdx < endLine && !row.wrapped {
                output.append("\n")
            }
        }
        return output
    }

    /// Returns all visible viewport lines joined by newlines (useful for copy-screen & tests).
    public var visiblePlainText: String {
        grid.map { $0.plainText() }.joined(separator: "\n")
    }

    /// Consumes accumulated dirty viewport row indices since the previous draw.
    public func consumeDirty() -> (full: Bool, rows: IndexSet) {
        let result = (needsFullRedraw, dirtyRows)
        needsFullRedraw = false
        dirtyRows.removeAll()
        return result
    }

    // MARK: - Feed Input

    public func feed(_ text: String) {
        feed(Array(text.utf8))
    }

    public func feed(_ bytes: [UInt8]) {
        guard !bytes.isEmpty else { return }
        let prevRow = cursorRow
        for byte in bytes {
            processByte(byte)
        }
        if cursorRow != prevRow {
            markDirty(prevRow)
            markDirty(cursorRow)
        }
        if synchronizedOutputActive {
            pendingSyncDirty = true
        } else {
            generation &+= 1
        }
    }

    /// Forces any held synchronized-output frame to become visible (safety valve if a TUI disconnects mid-frame).
    public func flushSynchronizedOutput() {
        guard synchronizedOutputActive else { return }
        synchronizedOutputActive = false
        if pendingSyncDirty {
            pendingSyncDirty = false
            needsFullRedraw = true
            generation &+= 1
        }
    }

    public func reset() {
        isUsingAlternateScreen = false
        stashedPrimaryGrid = nil
        savedPrimaryCursor = nil
        savedAltCursor = nil
        scrollback.removeAll(keepingCapacity: false)
        grid = (0..<rows).map { _ in TerminalRow(cols: cols) }
        cursorRow = 0
        cursorCol = 0
        cursorVisible = true
        cursorStyle = .block
        pendingWrap = false
        autowrap = true
        originMode = false
        insertMode = false
        newlineMode = false
        applicationCursorKeys = false
        bracketedPasteMode = false
        synchronizedOutputActive = false
        mouseReportingEnabled = false
        sgrMouseMode = false
        scrollTop = 0
        scrollBottom = rows - 1
        currentFg = .defaultForeground
        currentBg = .defaultBackground
        currentStyle = []
        g0LineDrawing = false
        g1LineDrawing = false
        activeCharsetG1 = false
        lastPrintedScalar = nil
        lastPrintedPos = nil
        parseState = .ground
        utf8Buffer.removeAll(keepingCapacity: true)
        utf8ExpectedLength = 0
        resetTabStops()
        needsFullRedraw = true
        generation &+= 1
    }

    // MARK: - Resize

    public func resize(cols newCols: Int, rows newRows: Int) {
        let targetCols = max(2, newCols)
        let targetRows = max(2, newRows)
        guard targetCols != cols || targetRows != rows else { return }

        // Resize rows horizontally (preserving content up to min(old, new)).
        func resizeGrid(_ source: [TerminalRow], preserveIntoScrollback: Bool) -> [TerminalRow] {
            var adjusted = source.map { row -> TerminalRow in
                var next = TerminalRow(cols: targetCols, wrapped: row.wrapped)
                let copyCount = min(row.cells.count, targetCols)
                for i in 0..<copyCount {
                    next.cells[i] = row.cells[i]
                }
                // Avoid leaving an orphaned wide lead cell at the right edge.
                if targetCols > 0 && next.cells[targetCols - 1].width == 2 {
                    next.cells[targetCols - 1] = .blank
                }
                return next
            }

            if adjusted.count > targetRows {
                let overflow = adjusted.count - targetRows
                if preserveIntoScrollback && maxScrollback > 0 {
                    // Push lines above the cursor into scrollback so the active prompt stays visible.
                    let maxPush = min(overflow, max(0, cursorRow - (targetRows - 1)))
                    if maxPush > 0 {
                        for i in 0..<maxPush {
                            appendToScrollback(adjusted[i])
                        }
                        adjusted.removeFirst(maxPush)
                        cursorRow = max(0, cursorRow - maxPush)
                    }
                }
                if adjusted.count > targetRows {
                    adjusted.removeLast(adjusted.count - targetRows)
                }
            } else if adjusted.count < targetRows {
                let deficit = targetRows - adjusted.count
                if preserveIntoScrollback && !scrollback.isEmpty {
                    let pull = min(deficit, scrollback.count)
                    let restored = Array(scrollback.suffix(pull))
                    scrollback.removeLast(pull)
                    var resizedRestored = restored.map { row -> TerminalRow in
                        var next = TerminalRow(cols: targetCols, wrapped: row.wrapped)
                        let copyCount = min(row.cells.count, targetCols)
                        for i in 0..<copyCount { next.cells[i] = row.cells[i] }
                        return next
                    }
                    resizedRestored.append(contentsOf: adjusted)
                    adjusted = resizedRestored
                    cursorRow += pull
                }
                while adjusted.count < targetRows {
                    adjusted.append(TerminalRow(cols: targetCols))
                }
            }
            return adjusted
        }

        if isUsingAlternateScreen {
            if let primary = stashedPrimaryGrid {
                stashedPrimaryGrid = resizeGrid(primary, preserveIntoScrollback: false)
            }
            grid = resizeGrid(grid, preserveIntoScrollback: false)
        } else {
            grid = resizeGrid(grid, preserveIntoScrollback: true)
        }

        cols = targetCols
        rows = targetRows
        scrollTop = 0
        scrollBottom = rows - 1
        cursorRow = max(0, min(cursorRow, rows - 1))
        cursorCol = max(0, min(cursorCol, cols - 1))
        pendingWrap = false
        resetTabStops()
        needsFullRedraw = true
        generation &+= 1
    }

    // MARK: - Byte & UTF-8 State Machine

    private func processByte(_ byte: UInt8) {
        switch parseState {
        case .ground:
            // Fast path: finish or start multi-byte UTF-8 sequences in ground state.
            if utf8ExpectedLength > 0 {
                if (byte & 0xC0) == 0x80 {
                    utf8Buffer.append(byte)
                    if utf8Buffer.count == utf8ExpectedLength {
                        let bytes = utf8Buffer
                        utf8Buffer.removeAll(keepingCapacity: true)
                        utf8ExpectedLength = 0
                        if let decoded = String(bytes: bytes, encoding: .utf8), let scalar = decoded.unicodeScalars.first {
                            printScalar(scalar)
                        }
                    }
                    return
                } else {
                    // Interrupted UTF-8 sequence — drop incomplete bytes and handle this byte fresh.
                    utf8Buffer.removeAll(keepingCapacity: true)
                    utf8ExpectedLength = 0
                }
            }

            if byte >= 0x80 {
                if (byte & 0xE0) == 0xC0 {
                    utf8Buffer = [byte]; utf8ExpectedLength = 2
                } else if (byte & 0xF0) == 0xE0 {
                    utf8Buffer = [byte]; utf8ExpectedLength = 3
                } else if (byte & 0xF8) == 0xF0 {
                    utf8Buffer = [byte]; utf8ExpectedLength = 4
                }
                return
            }

            if byte < 0x20 || byte == 0x7F {
                handleC0(byte)
            } else {
                let scalar = UnicodeScalar(byte)
                printScalar(mapCharset(scalar))
            }

        case .escape:
            handleEscape(byte)

        case .escapeIntermediate(let inter):
            handleEscapeIntermediate(inter, final: byte)

        case .csiEntry:
            if byte == 0x3F || byte == 0x3E || byte == 0x3C || byte == 0x3D { // ? > < =
                csiPrefix = byte
                parseState = .csiParam
            } else {
                parseState = .csiParam
                handleCSIParam(byte)
            }

        case .csiParam:
            handleCSIParam(byte)

        case .oscString:
            if byte == 0x07 { // BEL terminates OSC
                finishOSC()
                parseState = .ground
            } else if byte == 0x1B {
                parseState = .oscEsc
            } else if oscBytes.count < Self.maxOSCBytes {
                oscBytes.append(byte)
            }

        case .oscEsc:
            if byte == 0x5C { // ST (ESC \)
                finishOSC()
                parseState = .ground
            } else {
                finishOSC()
                parseState = .escape
                handleEscape(byte)
            }

        case .dcsString:
            if byte == 0x1B {
                parseState = .dcsEsc
            }

        case .dcsEsc:
            if byte == 0x5C { // ST
                parseState = .ground
            } else if byte != 0x1B {
                parseState = .dcsString
            }
        }
    }

    private func handleC0(_ byte: UInt8) {
        switch byte {
        case 0x07: // BEL
            break
        case 0x08: // BS
            pendingWrap = false
            if cursorCol > 0 { cursorCol -= 1 }
            markDirty(cursorRow)
        case 0x09: // HT (Tab)
            pendingWrap = false
            var nextCol = cursorCol + 1
            while nextCol < cols - 1 && !tabStops.contains(nextCol) {
                nextCol += 1
            }
            cursorCol = min(cols - 1, nextCol)
            markDirty(cursorRow)
        case 0x0A, 0x0B, 0x0C: // LF, VT, FF
            pendingWrap = false
            if newlineMode { cursorCol = 0 }
            lineFeed()
        case 0x0D: // CR
            pendingWrap = false
            cursorCol = 0
            markDirty(cursorRow)
        case 0x0E: // SO (G1)
            activeCharsetG1 = true
        case 0x0F: // SI (G0)
            activeCharsetG1 = false
        case 0x1B: // ESC
            parseState = .escape
        default:
            break
        }
    }

    private func handleEscape(_ byte: UInt8) {
        switch byte {
        case 0x5B: // '[' -> CSI
            csiPrefix = 0
            csiIntermediate = 0
            csiRawParams.removeAll(keepingCapacity: true)
            parseState = .csiEntry
        case 0x5D: // ']' -> OSC
            oscBytes.removeAll(keepingCapacity: true)
            parseState = .oscString
        case 0x50, 0x58, 0x5E, 0x5F: // DCS (P), SOS (X), PM (^), APC (_)
            parseState = .dcsString
        case 0x20...0x2F: // Intermediate bytes (e.g. '(', ')', '#')
            parseState = .escapeIntermediate(byte)
        case 0x37: // '7' DECSC
            saveCursor()
            parseState = .ground
        case 0x38: // '8' DECRC
            restoreCursor()
            parseState = .ground
        case 0x44: // 'D' IND
            pendingWrap = false
            lineFeed()
            parseState = .ground
        case 0x45: // 'E' NEL
            pendingWrap = false
            cursorCol = 0
            lineFeed()
            parseState = .ground
        case 0x48: // 'H' HTS
            tabStops.insert(cursorCol)
            parseState = .ground
        case 0x4D: // 'M' RI (Reverse Index)
            pendingWrap = false
            reverseIndex()
            parseState = .ground
        case 0x63: // 'c' RIS (Full Reset)
            reset()
        default:
            parseState = .ground
        }
    }

    private func handleEscapeIntermediate(_ inter: UInt8, final byte: UInt8) {
        if byte >= 0x20 && byte <= 0x2F {
            // Multiple intermediates — keep consuming until final byte.
            return
        }
        switch inter {
        case 0x28: // '(' G0 charset
            g0LineDrawing = (byte == 0x30) // '0' = DEC Special Graphics
        case 0x29: // ')' G1 charset
            g1LineDrawing = (byte == 0x30)
        default:
            break
        }
        parseState = .ground
    }

    private func handleCSIParam(_ byte: UInt8) {
        // C0 controls can be interleaved inside CSI sequences (VT100 spec).
        if byte < 0x20 {
            if byte == 0x18 || byte == 0x1A { // CAN / SUB cancels CSI
                parseState = .ground
                return
            }
            if byte == 0x1B {
                parseState = .escape
                return
            }
            handleC0(byte)
            return
        }
        if (byte >= 0x30 && byte <= 0x3B) { // 0-9, :, ;
            if csiRawParams.count < 256 {
                csiRawParams.append(byte)
            }
            return
        }
        if byte >= 0x20 && byte <= 0x2F { // intermediate (e.g. SP for DECSCUSR)
            csiIntermediate = byte
            return
        }
        if byte >= 0x40 && byte <= 0x7E { // final byte
            dispatchCSI(final: byte)
            parseState = .ground
            return
        }
        parseState = .ground
    }

    // MARK: - Character Printing & Wrapping

    private func mapCharset(_ scalar: UnicodeScalar) -> UnicodeScalar {
        let useLineDrawing = activeCharsetG1 ? g1LineDrawing : g0LineDrawing
        guard useLineDrawing else { return scalar }
        switch scalar.value {
        case 0x60: return UnicodeScalar(0x25C6)! // ◆
        case 0x61: return UnicodeScalar(0x2592)! // ▒
        case 0x6A: return UnicodeScalar(0x2518)! // ┘
        case 0x6B: return UnicodeScalar(0x2510)! // ┐
        case 0x6C: return UnicodeScalar(0x250C)! // ┌
        case 0x6D: return UnicodeScalar(0x2514)! // └
        case 0x6E: return UnicodeScalar(0x253C)! // ┼
        case 0x71: return UnicodeScalar(0x2500)! // ─
        case 0x74: return UnicodeScalar(0x251C)! // ├
        case 0x75: return UnicodeScalar(0x2524)! // ┤
        case 0x76: return UnicodeScalar(0x2534)! // ┴
        case 0x77: return UnicodeScalar(0x252C)! // ┬
        case 0x78: return UnicodeScalar(0x2502)! // │
        default: return scalar
        }
    }

    private func printScalar(_ scalar: UnicodeScalar) {
        let w = TerminalCharWidth.width(of: scalar)

        // Combining mark / variation selector / ZWJ attaches to the last printed cell.
        if w == 0 {
            if let pos = lastPrintedPos, pos.row < rows, pos.col < cols {
                if !grid[pos.row].cells[pos.col].grapheme.isEmpty {
                    grid[pos.row].cells[pos.col].grapheme.unicodeScalars.append(scalar)
                    markDirty(pos.row)
                }
            }
            return
        }

        if pendingWrap {
            pendingWrap = false
            if autowrap {
                grid[cursorRow].wrapped = true
                cursorCol = 0
                lineFeed()
            }
        }

        // Wide char at the very last column wraps onto the next row first.
        if w == 2 && cursorCol == cols - 1 {
            if autowrap {
                grid[cursorRow].cells[cursorCol] = .blank(bg: currentBg)
                grid[cursorRow].wrapped = true
                markDirty(cursorRow)
                cursorCol = 0
                lineFeed()
            } else {
                return
            }
        }

        if insertMode {
            shiftRowRight(row: cursorRow, from: cursorCol, count: w)
        }

        clearOverwrittenWideCell(row: cursorRow, col: cursorCol)
        if w == 2 && cursorCol + 1 < cols {
            clearOverwrittenWideCell(row: cursorRow, col: cursorCol + 1)
        }

        let ch = String(scalar)
        grid[cursorRow].cells[cursorCol] = TerminalCell(
            grapheme: ch == " " ? "" : ch,
            width: UInt8(w),
            fg: currentFg,
            bg: currentBg,
            style: currentStyle
        )
        if w == 2 && cursorCol + 1 < cols {
            grid[cursorRow].cells[cursorCol + 1] = .wideSpacer(fg: currentFg, bg: currentBg, style: currentStyle)
        }
        lastPrintedScalar = scalar
        lastPrintedPos = (cursorRow, cursorCol)
        markDirty(cursorRow)

        if cursorCol + w >= cols {
            if autowrap {
                pendingWrap = true
                cursorCol = cols - 1
            } else {
                cursorCol = cols - 1
            }
        } else {
            cursorCol += w
        }
    }

    private func clearOverwrittenWideCell(row: Int, col: Int) {
        guard row >= 0 && row < rows && col >= 0 && col < cols else { return }
        let existing = grid[row].cells[col]
        if existing.width == 0 && col > 0 && grid[row].cells[col - 1].width == 2 {
            grid[row].cells[col - 1] = .blank(bg: existing.bg)
        } else if existing.width == 2 && col + 1 < cols && grid[row].cells[col + 1].width == 0 {
            grid[row].cells[col + 1] = .blank(bg: existing.bg)
        }
    }

    // MARK: - Scrolling & Line Ops

    private func lineFeed() {
        if cursorRow == scrollBottom {
            scrollUp(count: 1)
        } else if cursorRow < rows - 1 {
            cursorRow += 1
        }
        markDirty(cursorRow)
    }

    private func reverseIndex() {
        if cursorRow == scrollTop {
            scrollDown(count: 1)
        } else if cursorRow > 0 {
            cursorRow -= 1
        }
        markDirty(cursorRow)
    }

    private func scrollUp(count: Int) {
        let n = min(max(1, count), scrollBottom - scrollTop + 1)
        let fullScreenRegion = (scrollTop == 0 && scrollBottom == rows - 1)
        if fullScreenRegion && !isUsingAlternateScreen && maxScrollback > 0 {
            for i in 0..<n {
                appendToScrollback(grid[i])
            }
        }
        if scrollTop <= scrollBottom - n {
            for r in scrollTop...(scrollBottom - n) {
                grid[r] = grid[r + n]
            }
        }
        let blank = TerminalCell.blank(bg: currentBg)
        for r in (scrollBottom - n + 1)...scrollBottom {
            grid[r] = TerminalRow(cols: cols, fill: blank)
        }
        if fullScreenRegion {
            needsFullRedraw = true
        } else {
            for r in scrollTop...scrollBottom { markDirty(r) }
        }
    }

    private func scrollDown(count: Int) {
        let n = min(max(1, count), scrollBottom - scrollTop + 1)
        for r in stride(from: scrollBottom, through: scrollTop + n, by: -1) {
            grid[r] = grid[r - n]
        }
        let blank = TerminalCell.blank(bg: currentBg)
        for r in scrollTop..<(scrollTop + n) {
            grid[r] = TerminalRow(cols: cols, fill: blank)
        }
        for r in scrollTop...scrollBottom { markDirty(r) }
    }

    private func appendToScrollback(_ row: TerminalRow) {
        guard maxScrollback > 0 else { return }
        scrollback.append(row)
        if scrollback.count > maxScrollback {
            let excess = scrollback.count - maxScrollback
            scrollback.removeFirst(excess)
        }
    }

    private func shiftRowRight(row: Int, from col: Int, count: Int) {
        guard count > 0, col < cols else { return }
        let n = min(count, cols - col)
        clearOverwrittenWideCell(row: row, col: col)
        for c in stride(from: cols - 1, through: col + n, by: -1) {
            grid[row].cells[c] = grid[row].cells[c - n]
        }
        let blank = TerminalCell.blank(bg: currentBg)
        for c in col..<(col + n) {
            grid[row].cells[c] = blank
        }
        if grid[row].cells[cols - 1].width == 2 {
            grid[row].cells[cols - 1] = blank
        }
        markDirty(row)
    }

    private func shiftRowLeft(row: Int, from col: Int, count: Int) {
        guard count > 0, col < cols else { return }
        let n = min(count, cols - col)
        clearOverwrittenWideCell(row: row, col: col)
        if col + n < cols {
            clearOverwrittenWideCell(row: row, col: col + n)
        }
        for c in col..<(cols - n) {
            grid[row].cells[c] = grid[row].cells[c + n]
        }
        let blank = TerminalCell.blank(bg: currentBg)
        for c in (cols - n)..<cols {
            grid[row].cells[c] = blank
        }
        markDirty(row)
    }

    // MARK: - CSI Dispatch

    /// Upper bound for a numeric CSI parameter. Remote output is untrusted:
    /// an unbounded value overflows cursor arithmetic (`cursorCol + n` traps)
    /// or drives count loops for billions of iterations on the main actor.
    /// Anything this large is already beyond every screen dimension.
    static let maxCSIParam = 9_999

    private func parseCSIParams() -> [Int] {
        guard !csiRawParams.isEmpty else { return [] }
        let str = String(decoding: csiRawParams, as: UTF8.self)
        return str.split(separator: ";", omittingEmptySubsequences: false).map { part in
            // Take leading parameter before any ':' sub-param.
            let head = part.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).first ?? ""
            // Digit runs too long for Int also count as the maximum, not 0
            // (which would mean "default").
            guard !head.isEmpty else { return 0 }
            guard let value = Int(head) else {
                return head.allSatisfy(\.isNumber) ? Self.maxCSIParam : 0
            }
            return min(max(value, 0), Self.maxCSIParam)
        }
    }

    private func param(_ params: [Int], _ index: Int, default def: Int) -> Int {
        guard index < params.count else { return def }
        let val = params[index]
        return val == 0 ? def : val
    }

    private func dispatchCSI(final byte: UInt8) {
        if csiPrefix == 0x3F { // '?' DEC Private Mode
            handleDECPrivateCSI(final: byte)
            return
        }
        if csiPrefix == 0x3E { // '>' Secondary DA
            if byte == 0x63 { // 'c'
                onReply?("\u{1b}[>0;10;1c")
            }
            return
        }
        if csiIntermediate == 0x20 && byte == 0x71 { // SP q -> DECSCUSR
            let p = parseCSIParams().first ?? 0
            switch p {
            case 0, 1, 2: cursorStyle = .block
            case 3, 4: cursorStyle = .underline
            case 5, 6: cursorStyle = .bar
            default: break
            }
            markDirty(cursorRow)
            return
        }

        let params = parseCSIParams()

        switch byte {
        case 0x41: // 'A' CUU
            pendingWrap = false
            let n = param(params, 0, default: 1)
            let minRow = (cursorRow >= scrollTop) ? scrollTop : 0
            cursorRow = max(minRow, cursorRow - n)
        case 0x42: // 'B' CUD
            pendingWrap = false
            let n = param(params, 0, default: 1)
            let maxRow = (cursorRow <= scrollBottom) ? scrollBottom : rows - 1
            cursorRow = min(maxRow, cursorRow + n)
        case 0x43: // 'C' CUF
            pendingWrap = false
            cursorCol = min(cols - 1, cursorCol + param(params, 0, default: 1))
        case 0x44: // 'D' CUB
            pendingWrap = false
            cursorCol = max(0, cursorCol - param(params, 0, default: 1))
        case 0x45: // 'E' CNL
            pendingWrap = false
            cursorCol = 0
            cursorRow = min(scrollBottom, cursorRow + param(params, 0, default: 1))
        case 0x46: // 'F' CPL
            pendingWrap = false
            cursorCol = 0
            cursorRow = max(scrollTop, cursorRow - param(params, 0, default: 1))
        case 0x47, 0x60: // 'G' CHA / '`' HPA
            pendingWrap = false
            cursorCol = max(0, min(cols - 1, param(params, 0, default: 1) - 1))
        case 0x48, 0x66: // 'H' CUP / 'f' HVP
            pendingWrap = false
            let r = param(params, 0, default: 1) - 1
            let c = param(params, 1, default: 1) - 1
            let baseRow = originMode ? scrollTop : 0
            let maxRow = originMode ? scrollBottom : rows - 1
            cursorRow = max(baseRow, min(maxRow, baseRow + r))
            cursorCol = max(0, min(cols - 1, c))
        case 0x64: // 'd' VPA
            pendingWrap = false
            let r = param(params, 0, default: 1) - 1
            cursorRow = max(0, min(rows - 1, r))
        case 0x49: // 'I' CHT
            pendingWrap = false
            // More tab stops than columns cannot move the cursor any further.
            for _ in 0..<min(param(params, 0, default: 1), cols) {
                var nextCol = cursorCol + 1
                while nextCol < cols - 1 && !tabStops.contains(nextCol) { nextCol += 1 }
                cursorCol = min(cols - 1, nextCol)
            }
        case 0x5A: // 'Z' CBT
            pendingWrap = false
            for _ in 0..<min(param(params, 0, default: 1), cols) {
                var prevCol = cursorCol - 1
                while prevCol > 0 && !tabStops.contains(prevCol) { prevCol -= 1 }
                cursorCol = max(0, prevCol)
            }
        case 0x4A: // 'J' ED (Erase in Display)
            pendingWrap = false
            let mode = params.first ?? 0
            let blank = TerminalCell.blank(bg: currentBg)
            switch mode {
            case 0: // cursor to end
                eraseRow(cursorRow, from: cursorCol, to: cols, fill: blank)
                if cursorRow + 1 < rows {
                    for r in (cursorRow + 1)..<rows {
                        grid[r] = TerminalRow(cols: cols, fill: blank)
                        markDirty(r)
                    }
                }
            case 1: // start to cursor
                if cursorRow > 0 {
                    for r in 0..<cursorRow {
                        grid[r] = TerminalRow(cols: cols, fill: blank)
                        markDirty(r)
                    }
                }
                eraseRow(cursorRow, from: 0, to: min(cols, cursorCol + 1), fill: blank)
            case 2: // entire screen
                for r in 0..<rows {
                    grid[r] = TerminalRow(cols: cols, fill: blank)
                }
                needsFullRedraw = true
            case 3: // clear scrollback
                scrollback.removeAll(keepingCapacity: false)
                needsFullRedraw = true
            default:
                break
            }
        case 0x4B: // 'K' EL (Erase in Line)
            pendingWrap = false
            let mode = params.first ?? 0
            let blank = TerminalCell.blank(bg: currentBg)
            switch mode {
            case 0: eraseRow(cursorRow, from: cursorCol, to: cols, fill: blank)
            case 1: eraseRow(cursorRow, from: 0, to: min(cols, cursorCol + 1), fill: blank)
            case 2:
                grid[cursorRow] = TerminalRow(cols: cols, fill: blank)
                markDirty(cursorRow)
            default: break
            }
        case 0x58: // 'X' ECH
            pendingWrap = false
            let count = param(params, 0, default: 1)
            eraseRow(cursorRow, from: cursorCol, to: min(cols, cursorCol + count), fill: .blank(bg: currentBg))
        case 0x4C: // 'L' IL (Insert Lines)
            pendingWrap = false
            guard cursorRow >= scrollTop && cursorRow <= scrollBottom else { break }
            let n = min(param(params, 0, default: 1), scrollBottom - cursorRow + 1)
            let oldTop = scrollTop
            scrollTop = cursorRow
            scrollDown(count: n)
            scrollTop = oldTop
        case 0x4D: // 'M' DL (Delete Lines)
            pendingWrap = false
            guard cursorRow >= scrollTop && cursorRow <= scrollBottom else { break }
            let n = min(param(params, 0, default: 1), scrollBottom - cursorRow + 1)
            let oldTop = scrollTop
            scrollTop = cursorRow
            scrollUp(count: n)
            scrollTop = oldTop
        case 0x40: // '@' ICH (Insert Chars)
            pendingWrap = false
            shiftRowRight(row: cursorRow, from: cursorCol, count: param(params, 0, default: 1))
        case 0x50: // 'P' DCH (Delete Chars)
            pendingWrap = false
            shiftRowLeft(row: cursorRow, from: cursorCol, count: param(params, 0, default: 1))
        case 0x53: // 'S' SU (Scroll Up)
            scrollUp(count: param(params, 0, default: 1))
        case 0x54: // 'T' SD (Scroll Down)
            scrollDown(count: param(params, 0, default: 1))
        case 0x62: // 'b' REP (Repeat Preceding Graphic Char)
            if let scalar = lastPrintedScalar {
                let count = min(param(params, 0, default: 1), cols * rows)
                for _ in 0..<count { printScalar(scalar) }
            }
        case 0x72: // 'r' DECSTBM (Set Top/Bottom Scroll Margins)
            let top = param(params, 0, default: 1) - 1
            let bottom = param(params, 1, default: rows) - 1
            if top >= 0 && bottom < rows && top < bottom {
                scrollTop = top
                scrollBottom = bottom
            } else {
                scrollTop = 0
                scrollBottom = rows - 1
            }
            pendingWrap = false
            cursorRow = originMode ? scrollTop : 0
            cursorCol = 0
        case 0x6D: // 'm' SGR
            handleSGR()
        case 0x68: // 'h' SM
            for p in params {
                if p == 4 { insertMode = true }
                else if p == 20 { newlineMode = true }
            }
        case 0x6C: // 'l' RM
            for p in params {
                if p == 4 { insertMode = false }
                else if p == 20 { newlineMode = false }
            }
        case 0x6E: // 'n' DSR (Device Status Report)
            let p = params.first ?? 0
            if p == 6 {
                let reportedRow = originMode ? (cursorRow - scrollTop + 1) : (cursorRow + 1)
                onReply?("\u{1b}[\(reportedRow);\(cursorCol + 1)R")
            } else if p == 5 {
                onReply?("\u{1b}[0n")
            }
        case 0x63: // 'c' Primary DA
            if (params.first ?? 0) == 0 {
                onReply?("\u{1b}[?62;22c")
            }
        case 0x67: // 'g' TBC (Tab Clear)
            let mode = params.first ?? 0
            if mode == 0 { tabStops.remove(cursorCol) }
            else if mode == 3 { tabStops.removeAll() }
        case 0x73: // 's' SCOSC
            saveCursor()
        case 0x75: // 'u' SCORC
            restoreCursor()
        default:
            break
        }
    }

    private func handleDECPrivateCSI(final byte: UInt8) {
        guard byte == 0x68 || byte == 0x6C else { return } // 'h' (DECSET) or 'l' (DECRST)
        let enable = (byte == 0x68)
        for mode in parseCSIParams() {
            switch mode {
            case 1:
                applicationCursorKeys = enable
            case 6:
                originMode = enable
                pendingWrap = false
                cursorRow = enable ? scrollTop : 0
                cursorCol = 0
            case 7:
                autowrap = enable
            case 25:
                cursorVisible = enable
                markDirty(cursorRow)
            case 47, 1047:
                if enable {
                    enterAlternateScreen(saveCursorFirst: false, clearAlt: true)
                } else {
                    leaveAlternateScreen(restoreCursorAfter: false)
                }
            case 1048:
                if enable { saveCursor() } else { restoreCursor() }
            case 1049:
                if enable {
                    enterAlternateScreen(saveCursorFirst: true, clearAlt: true)
                } else {
                    leaveAlternateScreen(restoreCursorAfter: true)
                }
            case 1000, 1002, 1003:
                mouseReportingEnabled = enable
            case 1006:
                sgrMouseMode = enable
            case 2004:
                bracketedPasteMode = enable
            case 2026:
                if enable {
                    synchronizedOutputActive = true
                } else {
                    synchronizedOutputActive = false
                    if pendingSyncDirty {
                        pendingSyncDirty = false
                        generation &+= 1
                    }
                }
            default:
                break
            }
        }
    }

    // MARK: - SGR (Colors + Attributes, Semicolon & Colon Syntax)

    private func handleSGR() {
        if csiRawParams.isEmpty {
            resetSGR()
            return
        }
        let raw = String(decoding: csiRawParams, as: UTF8.self)
        let tokens = raw.split(separator: ";", omittingEmptySubsequences: false)
        var i = 0
        while i < tokens.count {
            let token = tokens[i]
            if token.contains(":") {
                applyColonSGR(token)
                i += 1
                continue
            }
            let code = Int(token) ?? 0
            switch code {
            case 0: resetSGR()
            case 1: currentStyle.insert(.bold)
            case 2: currentStyle.insert(.dim)
            case 3: currentStyle.insert(.italic)
            case 4: currentStyle.insert(.underline)
            case 7: currentStyle.insert(.inverse)
            case 8: currentStyle.insert(.hidden)
            case 9: currentStyle.insert(.strikethrough)
            case 21, 22: currentStyle.remove([.bold, .dim])
            case 23: currentStyle.remove(.italic)
            case 24: currentStyle.remove(.underline)
            case 27: currentStyle.remove(.inverse)
            case 28: currentStyle.remove(.hidden)
            case 29: currentStyle.remove(.strikethrough)
            case 30...37: currentFg = .ansi(UInt8(code - 30))
            case 39: currentFg = .defaultForeground
            case 40...47: currentBg = .ansi(UInt8(code - 40))
            case 49: currentBg = .defaultBackground
            case 90...97: currentFg = .ansi(UInt8(code - 90 + 8))
            case 100...107: currentBg = .ansi(UInt8(code - 100 + 8))
            case 38, 48:
                let isFg = (code == 38)
                if i + 1 < tokens.count {
                    let kind = Int(tokens[i + 1]) ?? -1
                    if kind == 5, i + 2 < tokens.count {
                        let idx = UInt8(clamping: Int(tokens[i + 2]) ?? 0)
                        if isFg { currentFg = .ansi(idx) } else { currentBg = .ansi(idx) }
                        i += 3
                        continue
                    } else if kind == 2, i + 4 < tokens.count {
                        let r = UInt8(clamping: Int(tokens[i + 2]) ?? 0)
                        let g = UInt8(clamping: Int(tokens[i + 3]) ?? 0)
                        let b = UInt8(clamping: Int(tokens[i + 4]) ?? 0)
                        if isFg { currentFg = .rgb(r, g, b) } else { currentBg = .rgb(r, g, b) }
                        i += 5
                        continue
                    }
                }
            default:
                break
            }
            i += 1
        }
    }

    /// Handles ISO-8613-3 colon-separated SGR params (`38:5:n`, `38:2::r:g:b`, `38:2:r:g:b`, `4:3`).
    private func applyColonSGR(_ token: Substring) {
        let parts = token.split(separator: ":", omittingEmptySubsequences: false).map { Int($0) }
        guard let head = parts.first.flatMap({ $0 }) else { return }
        switch head {
        case 4:
            let style = parts.count > 1 ? (parts[1] ?? 1) : 1
            if style == 0 { currentStyle.remove(.underline) }
            else { currentStyle.insert(.underline) }
        case 38, 48:
            let isFg = (head == 38)
            guard parts.count >= 3, let kind = parts[1] else { return }
            if kind == 5, let idx = parts[2] {
                let c: TerminalColor = .ansi(UInt8(clamping: idx))
                if isFg { currentFg = c } else { currentBg = c }
            } else if kind == 2 {
                // `38:2:colorspace:r:g:b` (6 parts) or `38:2:r:g:b` (5 parts)
                if parts.count >= 6, let r = parts[3], let g = parts[4], let b = parts[5] {
                    let c: TerminalColor = .rgb(UInt8(clamping: r), UInt8(clamping: g), UInt8(clamping: b))
                    if isFg { currentFg = c } else { currentBg = c }
                } else if parts.count >= 5, let r = parts[2], let g = parts[3], let b = parts[4] {
                    let c: TerminalColor = .rgb(UInt8(clamping: r), UInt8(clamping: g), UInt8(clamping: b))
                    if isFg { currentFg = c } else { currentBg = c }
                }
            }
        default:
            break
        }
    }

    private func resetSGR() {
        currentFg = .defaultForeground
        currentBg = .defaultBackground
        currentStyle = []
    }

    // MARK: - OSC

    private func finishOSC() {
        guard !oscBytes.isEmpty else { return }
        let raw = String(decoding: oscBytes, as: UTF8.self)
        oscBytes.removeAll(keepingCapacity: true)
        guard let sep = raw.firstIndex(of: ";") else { return }
        let code = raw[..<sep]
        let payload = String(raw[raw.index(after: sep)...])
        switch code {
        case "0", "2":
            if title != payload {
                title = payload
                onTitleChange?(payload)
            }
        case "10":
            if payload == "?" {
                onReply?("\u{1b}]10;\(palette.foreground.oscRGBString)\u{1b}\\")
            }
        case "11":
            if payload == "?" {
                onReply?("\u{1b}]11;\(palette.background.oscRGBString)\u{1b}\\")
            }
        default:
            break
        }
    }

    // MARK: - Alternate Screen & Cursor Save/Restore

    private func enterAlternateScreen(saveCursorFirst: Bool, clearAlt: Bool) {
        if saveCursorFirst { saveCursor() }
        guard !isUsingAlternateScreen else {
            if clearAlt {
                grid = (0..<rows).map { _ in TerminalRow(cols: cols) }
                cursorRow = 0
                cursorCol = 0
                pendingWrap = false
                needsFullRedraw = true
            }
            return
        }
        stashedPrimaryGrid = grid
        isUsingAlternateScreen = true
        grid = (0..<rows).map { _ in TerminalRow(cols: cols) }
        scrollTop = 0
        scrollBottom = rows - 1
        cursorRow = 0
        cursorCol = 0
        pendingWrap = false
        needsFullRedraw = true
    }

    private func leaveAlternateScreen(restoreCursorAfter: Bool) {
        guard isUsingAlternateScreen else { return }
        isUsingAlternateScreen = false
        if let primary = stashedPrimaryGrid {
            grid = primary
            stashedPrimaryGrid = nil
        } else {
            grid = (0..<rows).map { _ in TerminalRow(cols: cols) }
        }
        scrollTop = 0
        scrollBottom = rows - 1
        pendingWrap = false
        if restoreCursorAfter { restoreCursor() }
        needsFullRedraw = true
    }

    private func saveCursor() {
        let snapshot = SavedCursor(
            row: cursorRow,
            col: cursorCol,
            fg: currentFg,
            bg: currentBg,
            style: currentStyle,
            originMode: originMode,
            autowrap: autowrap,
            g0LineDrawing: g0LineDrawing,
            g1LineDrawing: g1LineDrawing,
            activeCharsetG1: activeCharsetG1
        )
        if isUsingAlternateScreen {
            savedAltCursor = snapshot
        } else {
            savedPrimaryCursor = snapshot
        }
    }

    private func restoreCursor() {
        let snapshot = isUsingAlternateScreen ? savedAltCursor : savedPrimaryCursor
        guard let s = snapshot else { return }
        cursorRow = max(0, min(rows - 1, s.row))
        cursorCol = max(0, min(cols - 1, s.col))
        currentFg = s.fg
        currentBg = s.bg
        currentStyle = s.style
        originMode = s.originMode
        autowrap = s.autowrap
        g0LineDrawing = s.g0LineDrawing
        g1LineDrawing = s.g1LineDrawing
        activeCharsetG1 = s.activeCharsetG1
        pendingWrap = false
        markDirty(cursorRow)
    }

    // MARK: - Helpers

    private func eraseRow(_ row: Int, from startCol: Int, to endCol: Int, fill: TerminalCell) {
        guard row >= 0 && row < rows else { return }
        let start = max(0, min(startCol, cols))
        let end = max(start, min(endCol, cols))
        guard start < end else { return }
        clearOverwrittenWideCell(row: row, col: start)
        if end < cols {
            clearOverwrittenWideCell(row: row, col: end - 1)
        }
        for c in start..<end {
            grid[row].cells[c] = fill
        }
        if end == cols {
            grid[row].wrapped = false
        }
        markDirty(row)
    }

    private func resetTabStops() {
        tabStops.removeAll(keepingCapacity: true)
        var col = 8
        while col < cols {
            tabStops.insert(col)
            col += 8
        }
    }

    private func markDirty(_ row: Int) {
        guard row >= 0 && row < rows else { return }
        dirtyRows.insert(row)
    }
}
