package app.hapi.companion.feature.terminal

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import kotlin.math.floor

/**
 * The terminal's two ways into the composer: the whole buffer (scrollback + screen), or the span the
 * reader has selected in the grid (P6v). Both are quoted frames: the text is read when the button is
 * tapped, and a selection was frozen when it began, so output arriving mid-read cannot change either.
 *
 * [selection] is the [TerminalSelectionState.text] of the grid beside these actions — null while
 * nothing is selected, which leaves the selection target disabled rather than quoting the buffer a
 * second time (the web's single "to agent" prefers a selection and falls back to the buffer; the app
 * says which of the two it is doing).
 */
@Composable
internal fun TerminalDraftActions(
    snapshot: TerminalSnapshot,
    supported: Boolean,
    selection: String?,
    onAppendToComposer: (String) -> Unit,
) {
    val outputLabel = stringResource(R.string.terminal_draft_output_label)
    val selectionLabel = stringResource(R.string.terminal_draft_selection_label)
    val available = supported && snapshot.lines.any { line -> line.runs.any { it.text.isNotBlank() } }
    val quotedSelection = selection?.takeIf { it.isNotBlank() }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        OutlinedButton(
            onClick = {
                terminalBufferText(snapshot.lines).takeIf { it.isNotBlank() }?.let {
                    onAppendToComposer(formatTerminalDraft(it, outputLabel))
                }
            },
            enabled = available,
            modifier = Modifier.weight(1f).testTag("terminal-quote-buffer"),
        ) { Text(stringResource(R.string.terminal_to_agent_buffer)) }
        OutlinedButton(
            onClick = {
                quotedSelection?.let { onAppendToComposer(formatTerminalDraft(it, selectionLabel)) }
            },
            enabled = quotedSelection != null,
            modifier = Modifier.weight(1f).testTag("terminal-quote-select"),
        ) { Text(stringResource(R.string.terminal_to_agent_selection)) }
    }
}

// ---------------------------------------------------------------- selection --

/**
 * A cell of the frozen frame: an index into [TerminalSnapshot.lines] (scrollback included) and a
 * column in **cells**, not characters — the grid is a matrix of cells, and a supplementary code point
 * is one cell with two UTF-16 chars in the line's text.
 *
 * [column] may equal the row's cell count: a selection that ends past the last glyph of a line ends
 * at its edge, the way xterm's does.
 */
internal data class TerminalCellPosition(val line: Int, val column: Int)

/** A selection whose [start] is at or before its [end] in reading order (the grid normalizes it). */
internal data class TerminalSelection(val start: TerminalCellPosition, val end: TerminalCellPosition)

/** One row's share of a selection: cells `from` (inclusive) to `to` (exclusive). */
internal data class TerminalSelectionSpan(val line: Int, val from: Int, val to: Int)

/** The line's text exactly as it renders: every style run in order, no separators. */
internal fun terminalLineText(line: TerminalSnapshotLine): String =
    buildString { line.runs.forEach { append(it.text) } }

/**
 * How many **columns** [line] holds. A line is a grid, not a string: an East Asian
 * Wide glyph covers two columns of the frame it was drawn in, and the emulator gave
 * it two cells, so counting code points would put every selection after a CJK
 * character one column (and, after a few, several) to the left of the glyph the
 * reader pressed on (P7b). Zero-width marks take none.
 */
internal fun terminalLineCellCount(line: TerminalSnapshotLine): Int =
    line.runs.sumOf { run -> gridColumns(run.text) }

/**
 * Where cell [cell] of [line] starts in [terminalLineText]'s coordinates — the same coordinates an
 * [AnnotatedString] uses, so a selection can be painted over the styled runs it covers.
 *
 * Columns are the grid's: a wide glyph's right half has no character of its own, so a
 * position inside a glyph resolves to that glyph's own first character (a selection can
 * take half of `界`'s ink, never half of its code point).
 */
internal fun terminalLineCharOffset(line: TerminalSnapshotLine, cell: Int): Int {
    if (cell <= 0) return 0
    var columns = 0
    var chars = 0
    for (run in line.runs) {
        var index = 0
        while (index < run.text.length) {
            val codePoint = run.text.codePointAt(index)
            val width = TerminalCharWidth.of(codePoint)
            val charsInCodePoint = Character.charCount(codePoint)
            // Marks (width 0) belong to the glyph before them: they are only ever
            // reached together with that glyph's column.
            if (width > 0) {
                if (columns >= cell) return chars
                // A column inside a double-width glyph snaps outward to the
                // glyph's far edge, so neither the painted span nor the copied
                // text can ever carry half a character.
                if (columns + width > cell) return chars + charsInCodePoint
            }
            columns += width
            chars += charsInCodePoint
            index += charsInCodePoint
        }
    }
    return chars
}

/** Columns the text of one run covers (see [terminalLineCellCount]). */
private fun gridColumns(text: String): Int {
    var columns = 0
    var index = 0
    while (index < text.length) {
        val codePoint = text.codePointAt(index)
        columns += TerminalCharWidth.of(codePoint)
        index += Character.charCount(codePoint)
    }
    return columns
}

/**
 * Orders a long press's anchor and a drag's focus into one selection, clamped to the frame it was
 * taken from: a line index outside the buffer goes to the nearest row that exists, a column to that
 * row's cells. An anchor that never moved selects nothing — a long press alone is not a selection.
 *
 * Pure, so the cross-row and folded-line rules can be read (and tested) without a screen.
 */
internal fun normalizeTerminalSelection(
    anchor: TerminalCellPosition,
    focus: TerminalCellPosition,
    lines: List<TerminalSnapshotLine>,
): TerminalSelection? {
    if (lines.isEmpty()) return null
    fun clamp(position: TerminalCellPosition): TerminalCellPosition {
        val line = position.line.coerceIn(0, lines.lastIndex)
        return TerminalCellPosition(line, position.column.coerceIn(0, terminalLineCellCount(lines[line])))
    }
    val one = clamp(anchor)
    val other = clamp(focus)
    val forward = one.line < other.line || (one.line == other.line && one.column <= other.column)
    val start = if (forward) one else other
    val end = if (forward) other else one
    return if (start == end) null else TerminalSelection(start, end)
}

/**
 * The selection, row by row: the first row from its anchor to its end, every row between in full (an
 * empty row is still a span — it is a line break in the copied text), the last row up to its focus.
 */
internal fun terminalSelectionSpans(
    selection: TerminalSelection,
    lines: List<TerminalSnapshotLine>,
): List<TerminalSelectionSpan> =
    (selection.start.line..selection.end.line).mapNotNull { line ->
        val cells = lines.getOrNull(line)?.let(::terminalLineCellCount) ?: return@mapNotNull null
        val from = if (line == selection.start.line) selection.start.column else 0
        val to = if (line == selection.end.line) selection.end.column else cells
        TerminalSelectionSpan(line, from.coerceIn(0, cells), to.coerceIn(0, cells))
    }

/**
 * The text a selection hands over: cross-row spans joined by newlines, a folded (wrapped) row joined
 * to the one before it with nothing at all, and each logical line trimmed at its right edge — the
 * same rules [terminalBufferText] applies to the whole buffer, restricted to the selected cells.
 * Trailing blank cells at the end of the selection are dropped; an all-blank selection is nothing.
 */
internal fun terminalSelectionText(
    lines: List<TerminalSnapshotLine>,
    selection: TerminalSelection,
): String? {
    val spans = terminalSelectionSpans(selection, lines)
    if (spans.isEmpty()) return null
    val builder = StringBuilder()
    spans.forEachIndexed { index, span ->
        val line = lines[span.line]
        if (index > 0 && !line.isWrapped) builder.append('\n')
        val text = terminalLineText(line)
        val from = terminalLineCharOffset(line, span.from).coerceIn(0, text.length)
        val to = terminalLineCharOffset(line, span.to).coerceIn(from, text.length)
        var slice = text.substring(from, to)
        // A wrap boundary keeps its trailing spaces (nothing was cut there); a line that really ends
        // here loses the terminal's padding.
        val folded = span.line < selection.end.line && lines.getOrNull(span.line + 1)?.isWrapped == true
        if (!folded) slice = slice.trimEnd(' ')
        builder.append(slice)
    }
    return builder.toString().trimEnd().takeIf { it.isNotBlank() }
}

/** One row of the grid as the viewport sees it: which line, where it starts, how tall it is. */
internal data class TerminalRowWindow(val line: Int, val top: Float, val height: Float)

/**
 * The cell a pointer at [point] (the grid viewport's own coordinates) is over — the hit test a long
 * press and a drag both use. A pointer past the last row, or above the first, is held to that row:
 * dragging out of the viewport extends the selection to its edge instead of dropping it.
 *
 * [horizontalPadding] is the inset the line text draws with (web `TerminalLineText`'s 4 dp), so the
 * first cell begins where the glyphs do and not where the row does.
 */
internal fun terminalCellAt(
    lines: List<TerminalSnapshotLine>,
    rows: List<TerminalRowWindow>,
    point: Offset,
    cellWidth: Float,
    horizontalPadding: Float = 0f,
): TerminalCellPosition? {
    if (rows.isEmpty() || cellWidth <= 0f) return null
    val row = rows.firstOrNull { point.y >= it.top && point.y < it.top + it.height }
        ?: if (point.y < rows.first().top) rows.first() else rows.last()
    val cells = lines.getOrNull(row.line)?.let(::terminalLineCellCount) ?: return null
    val column = floor((point.x - horizontalPadding) / cellWidth).toInt().coerceIn(0, cells)
    return TerminalCellPosition(row.line, column)
}

/**
 * The grid's selection: the frame it began on, the anchor a long press put down, and the focus the
 * drag has reached. Held in one place so the grid can paint it and the draft actions can quote it,
 * and frozen so a command that is still printing cannot move either end.
 */
@Stable
internal class TerminalSelectionState {
    /** The frame the selection was taken from — what the grid shows while the selection is held. */
    var frame by mutableStateOf<TerminalSnapshot?>(null)
        private set

    /** The normalized selection, or null while the reader has only pressed. */
    var selection by mutableStateOf<TerminalSelection?>(null)
        private set

    private var anchor: TerminalCellPosition? = null

    /** A long press landed on [position] of [snapshot]: hold that frame and start here. */
    fun begin(snapshot: TerminalSnapshot, position: TerminalCellPosition) {
        frame = snapshot
        anchor = position
        selection = normalizeTerminalSelection(position, position, snapshot.lines)
    }

    /** The pointer moved to [position]; the anchor stays where the press put it. */
    fun extend(position: TerminalCellPosition) {
        val frame = frame ?: return
        val anchor = anchor ?: return
        selection = normalizeTerminalSelection(anchor, position, frame.lines)
    }

    /**
     * The pointer is up. A press that never moved leaves nothing behind: no span to show, and the
     * grid follows the terminal again instead of standing on a frame nobody selected anything on.
     */
    fun finish() {
        if (selection == null) clear()
    }

    /** The frozen text of the selection, or null when there is none to quote. */
    fun text(): String? {
        val frame = frame ?: return null
        val selection = selection ?: return null
        return terminalSelectionText(frame.lines, selection)
    }

    /** Let the frame go: the grid follows the terminal again. */
    fun clear() {
        frame = null
        anchor = null
        selection = null
    }
}

/**
 * What a terminal copy action reads: the rows the reader has on screen right now, or everything
 * the buffer holds (scrollback + screen).
 */
internal enum class TerminalCopyTarget { VISIBLE, BUFFER }

/**
 * The text a copy action hands over, or null when there is nothing to copy.
 *
 * Both targets read the snapshot they are given — the frame is frozen the moment the action is
 * taken, so output that arrives while the copy runs cannot change what was copied. [VISIBLE] takes
 * whole logical lines: the window is widened to the lines it cuts through, because half of a wrapped
 * line is not something to paste anywhere.
 */
internal fun terminalCopyText(
    snapshot: TerminalSnapshot,
    target: TerminalCopyTarget,
    firstVisibleLine: Int,
    lastVisibleLine: Int,
): String? {
    val lines = snapshot.lines
    if (lines.isEmpty()) return null
    val text = when (target) {
        TerminalCopyTarget.BUFFER -> terminalBufferText(lines)
        TerminalCopyTarget.VISIBLE -> {
            val first = firstVisibleLine.coerceIn(0, lines.lastIndex)
            val last = lastVisibleLine.coerceIn(first, lines.lastIndex)
            var start = first
            while (start > 0 && lines[start].isWrapped) start--
            var end = last
            while (end + 1 < lines.size && lines[end + 1].isWrapped) end++
            terminalBufferText(lines.subList(start, end + 1))
        }
    }
    return text.takeIf { it.isNotBlank() }
}

/**
 * The terminal output's copy actions — "copy what I can see" and "copy the whole buffer" — the
 * app's stand-in for selecting text in the web's xterm canvas. Both write to the clipboard and
 * confirm with the long-press haptic the file menu's copy uses; the visible window is read when the
 * button is tapped, so scrolling between reading and tapping still copies what is on screen.
 */
@Composable
internal fun TerminalCopyActions(
    snapshot: TerminalSnapshot,
    visibleRange: () -> IntRange,
    modifier: Modifier = Modifier,
) {
    // Sync clipboard API is the deliberate choice (PathRow / FileActionsMenu precedent).
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val haptic = LocalHapticFeedback.current
    val enabled = snapshot.lines.any { line -> line.runs.any { it.text.isNotBlank() } }

    fun copy(target: TerminalCopyTarget) {
        val range = visibleRange()
        val text = terminalCopyText(snapshot, target, range.first, range.last) ?: return
        clipboard.setText(AnnotatedString(text))
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
    }

    Row(
        modifier = modifier.padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TextButton(
            onClick = { copy(TerminalCopyTarget.VISIBLE) },
            enabled = enabled,
            modifier = Modifier.weight(1f).testTag("terminal-copy-visible"),
        ) { Text(stringResource(R.string.terminal_copy_visible)) }
        TextButton(
            onClick = { copy(TerminalCopyTarget.BUFFER) },
            enabled = enabled,
            modifier = Modifier.weight(1f).testTag("terminal-copy-buffer"),
        ) { Text(stringResource(R.string.terminal_copy_buffer)) }
    }
}

/** Collapse visual rows; a wrap boundary is not a newline and keeps its trailing spaces. */
internal fun terminalBufferText(lines: List<TerminalSnapshotLine>): String {
    val logical = mutableListOf<StringBuilder>()
    lines.forEachIndexed { index, line ->
        if (!line.isWrapped || logical.isEmpty()) logical += StringBuilder()
        val current = logical.last()
        val rowStart = current.length
        line.runs.forEach { current.append(it.text) }
        if (lines.getOrNull(index + 1)?.isWrapped != true) {
            // xterm trimRight removes the final row's terminal spaces, not the spaces of an earlier wrap.
            while (current.length > rowStart && current.last() == ' ') current.setLength(current.length - 1)
        }
    }
    while (logical.lastOrNull()?.isBlank() == true) logical.removeAt(logical.lastIndex)
    return logical.joinToString("\n")
}

/**
 * The exact Web draft block (`formatTerminalExcerpt`, `web/src/lib/terminal-composer.ts`) around a
 * heading the app words itself: "Terminal output" or "Terminal selection" in the reader's language
 * (P6v — the web has these two as English literals, the app carries them in its four tables).
 */
internal fun formatTerminalDraft(text: String, label: String): String {
    var longest = 0
    var run = 0
    for (character in text) {
        run = if (character == '`') run + 1 else 0
        longest = maxOf(longest, run)
    }
    val fence = "`".repeat(maxOf(3, longest + 1))
    return "### $label\n\n${fence}text\n$text\n$fence"
}
