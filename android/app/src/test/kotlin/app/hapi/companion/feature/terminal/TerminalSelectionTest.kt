package app.hapi.companion.feature.terminal

import androidx.compose.ui.geometry.Offset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6v: the grid's selection model, without a screen. A long press puts an anchor on a cell, the drag
 * puts a focus somewhere else — a row below, a folded (wrapped) row, past the end of a line, or above
 * the first row at all — and these pure functions turn the pair into the span that is painted and the
 * text that is copied or quoted.
 */
class TerminalSelectionTest {

    private fun line(text: String, wrapped: Boolean = false) =
        TerminalSnapshotLine(listOf(TerminalRun(text, TerminalStyle())), wrapped)

    private fun cells(vararg lines: Pair<String, Boolean>) = lines.map { (text, wrapped) -> line(text, wrapped) }

    private fun at(line: Int, column: Int) = TerminalCellPosition(line, column)

    // ------------------------------------------------------------ normalize --

    @Test
    fun `the anchor and the focus are put in reading order, whichever way the drag went`() {
        val lines = cells("alpha" to false, "beta" to false)
        val down = normalizeTerminalSelection(at(1, 2), at(0, 3), lines)
        val up = normalizeTerminalSelection(at(0, 3), at(1, 2), lines)
        assertEquals(TerminalSelection(at(0, 3), at(1, 2)), down)
        assertEquals(down, up, "a drag upwards selects the same span as the same drag downwards")
    }

    @Test
    fun `a press that never moved selects nothing`() {
        assertNull(normalizeTerminalSelection(at(1, 4), at(1, 4), cells("alpha" to false, "beta" to false)))
        assertNull(normalizeTerminalSelection(at(0, 0), at(0, 0), cells("alpha" to false)))
    }

    @Test
    fun `an empty frame has nothing to select`() {
        assertNull(normalizeTerminalSelection(at(0, 0), at(0, 3), emptyList()))
    }

    @Test
    fun `a position outside the frame is held to its nearest row and the row's own cells`() {
        val lines = cells("alpha" to false, "beta" to false)
        // Below the last row: the drag continues on the buffer's last line, not past it.
        assertEquals(TerminalSelection(at(0, 3), at(1, 4)), normalizeTerminalSelection(at(0, 3), at(9, 99), lines))
        // Above the first: the same at the top edge.
        assertEquals(TerminalSelection(at(0, 0), at(1, 2)), normalizeTerminalSelection(at(-3, -3), at(1, 2), lines))
        // Past a line's last cell: the column stops at the row's edge (an end-of-line position).
        assertEquals(TerminalSelection(at(0, 1), at(0, 5)), normalizeTerminalSelection(at(0, 1), at(0, 40), lines))
        // A blank row has no cells; its edge column is 0.
        assertEquals(TerminalSelection(at(0, 5), at(1, 0)), normalizeTerminalSelection(at(0, 5), at(1, 7), cells("alpha" to false, "" to false)))
    }

    // ---------------------------------------------------------------- spans --

    @Test
    fun `spans cover the first row from the anchor, the middle in full, the last up to the focus`() {
        val lines = cells("alpha" to false, "beta" to false, "gamma" to false)
        val selection = normalizeTerminalSelection(at(0, 2), at(2, 3), lines)!!
        assertEquals(
            listOf(
                TerminalSelectionSpan(0, 2, 5),
                TerminalSelectionSpan(1, 0, 4),
                TerminalSelectionSpan(2, 0, 3),
            ),
            terminalSelectionSpans(selection, lines),
        )
    }

    // ----------------------------------------------------------------- text --

    @Test
    fun `a selection across rows copies each line, in order`() {
        val lines = cells("alpha" to false, "beta" to false)
        val selection = normalizeTerminalSelection(at(0, 2), at(1, 2), lines)!!
        assertEquals("pha\nbe", terminalSelectionText(lines, selection))
    }

    @Test
    fun `a folded row is joined to the row it continues, not to a new line`() {
        // "hello wor" + "ld" is one line the shell wrapped; the selection takes both rows' cells.
        val lines = cells("hello wor" to false, "ld" to true, "next" to false)
        val selection = normalizeTerminalSelection(at(0, 6), at(1, 2), lines)!!
        assertEquals("world", terminalSelectionText(lines, selection))
        // The whole folded line, from its first cell to the last of the continuation.
        val whole = normalizeTerminalSelection(at(0, 0), at(1, 2), lines)!!
        assertEquals("hello world", terminalSelectionText(lines, whole))
        // Selecting on, into the row after the fold, is a newline again.
        val onward = normalizeTerminalSelection(at(0, 0), at(2, 2), lines)!!
        assertEquals("hello world\nne", terminalSelectionText(lines, onward))
    }

    @Test
    fun `spaces at a wrap boundary survive, the terminal's padding at a real end of line does not`() {
        // line 1 continues line 0, so the space before the fold is inside the text the shell printed.
        val lines = cells("hello " to false, "wor" to true, "ld  " to false)
        val acrossFold = normalizeTerminalSelection(at(0, 0), at(1, 3), lines)!!
        assertEquals("hello wor", terminalSelectionText(lines, acrossFold))
        // A line that really ends there loses the terminal's trailing padding, as xterm trims it.
        val padded = cells("alpha   " to false)
        val ended = normalizeTerminalSelection(at(0, 0), at(0, 5), padded)!!
        assertEquals("alpha", terminalSelectionText(padded, ended))
        val both = normalizeTerminalSelection(at(0, 0), at(1, 4), cells("alpha   " to false, "beta   " to false))!!
        assertEquals("alpha\nbeta", terminalSelectionText(cells("alpha   " to false, "beta   " to false), both))
    }

    @Test
    fun `a blank row inside the span is a blank line in the copy`() {
        val lines = cells("one" to false, "" to false, "three" to false)
        val selection = normalizeTerminalSelection(at(0, 0), at(2, 5), lines)!!
        assertEquals("one\n\nthree", terminalSelectionText(lines, selection))
    }

    @Test
    fun `an all-blank selection is nothing to copy`() {
        val lines = cells("   " to false, "   " to false)
        assertNull(terminalSelectionText(lines, normalizeTerminalSelection(at(0, 0), at(1, 3), lines)!!))
    }

    @Test
    fun `a surrogate pair is two UTF-16 characters, and a wide glyph two columns`() {
        // "🙂x": the emoji is one code point in two UTF-16 chars — and, being an
        // East Asian Wide pictogram, two COLUMNS of the grid it was drawn in
        // (P7b), so "x" starts at column 2 and not at column 1.
        val lines = cells("\uD83D\uDE42x" to false)
        assertEquals(3, terminalLineCellCount(lines[0]))
        assertEquals(0, terminalLineCharOffset(lines[0], 0))
        assertEquals(2, terminalLineCharOffset(lines[0], 1))
        assertEquals(2, terminalLineCharOffset(lines[0], 2))
        assertEquals(3, terminalLineCharOffset(lines[0], 3))
        val selection = normalizeTerminalSelection(at(0, 2), at(0, 3), lines)!!
        assertEquals("x", terminalSelectionText(lines, selection))
    }

    // -------------------------------------------------------------- hit test --

    @Test
    fun `a pointer picks the row it is over and the cell it is in`() {
        val lines = cells("abcdef" to false, "ghijkl" to false)
        val rows = listOf(TerminalRowWindow(line = 0, top = 0f, height = 20f), TerminalRowWindow(line = 1, top = 20f, height = 20f))
        assertEquals(at(0, 0), terminalCellAt(lines, rows, Offset(x = 1f, y = 2f), cellWidth = 10f))
        assertEquals(at(0, 3), terminalCellAt(lines, rows, Offset(x = 35f, y = 19f), cellWidth = 10f))
        assertEquals(at(1, 0), terminalCellAt(lines, rows, Offset(x = 0f, y = 20f), cellWidth = 10f))
        assertEquals(at(1, 5), terminalCellAt(lines, rows, Offset(x = 58f, y = 39f), cellWidth = 10f))
    }

    @Test
    fun `a pointer past the grid is held to its edge, and past a line to the line's own cells`() {
        val lines = cells("ab" to false, "cd" to false)
        val rows = listOf(TerminalRowWindow(line = 0, top = 0f, height = 20f), TerminalRowWindow(line = 1, top = 20f, height = 20f))
        // Below the last row (dragged out of the viewport): the last row's edge.
        assertEquals(at(1, 2), terminalCellAt(lines, rows, Offset(x = 400f, y = 900f), cellWidth = 10f))
        // Above the first row: its first cell.
        assertEquals(at(0, 0), terminalCellAt(lines, rows, Offset(x = -40f, y = -40f), cellWidth = 10f))
        // The line text's own inset is where the cells start.
        assertEquals(at(0, 1), terminalCellAt(lines, rows, Offset(x = 14f, y = 5f), cellWidth = 10f, horizontalPadding = 4f))
        // A grid that has not measured itself cannot be hit.
        assertNull(terminalCellAt(lines, rows, Offset.Zero, cellWidth = 0f))
        assertNull(terminalCellAt(lines, emptyList(), Offset.Zero, cellWidth = 10f))
    }

    // --------------------------------------------------------------- state --

    @Test
    fun `a press that never moved leaves no frozen frame behind`() {
        val frame = TerminalEmulator().snapshot().copy(lines = cells("first" to false))
        val state = TerminalSelectionState()
        state.begin(frame, at(0, 2))
        state.finish()
        // Nothing was selected, so nothing holds the grid: it follows the terminal again.
        assertNull(state.selection)
        assertNull(state.frame)
    }

    @Test
    fun `the state freezes the frame it began on and quotes that frame`() {
        val first = TerminalEmulator().snapshot().copy(lines = cells("first" to false, "second" to false))
        val state = TerminalSelectionState()
        state.begin(first, at(0, 0))
        assertNull(state.selection, "a press alone selects nothing")
        state.extend(at(1, 3))
        assertEquals("first\nsec", state.text())
        state.finish()
        assertEquals("first\nsec", state.text(), "the span is still there once the pointer is up")

        // Output keeps arriving: the quoted text is the frame the reader selected, not the new one.
        assertTrue(state.frame === first)
        state.clear()
        assertNull(state.selection)
        assertNull(state.frame)
        assertNull(state.text())
    }

    @Test
    fun `extending without a press does nothing`() {
        val state = TerminalSelectionState()
        state.extend(at(0, 3))
        assertNull(state.selection)
    }
}