package app.hapi.companion.feature.terminal

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * P7b: the grid is a matrix of COLUMNS, not characters. An East Asian
 * Wide/Fullwidth glyph (CJK, kana, Hangul, fullwidth forms, emoji) owns two
 * columns — the glyph and its continuation cell — a combining mark owns none,
 * and every editing command keeps the pair together. These are golden values
 * for the pure-JVM core: the assertions are on the snapshot the UI renders from
 * (plus the cursor column, which is the grid's own count of columns), never on
 * internals, so a line's text and its width can be checked against each other.
 */
class TerminalWideGridTest {

    private fun emulator(cols: Int = 20, rows: Int = 4) = TerminalEmulator(cols, rows)

    private fun TerminalSnapshot.row(row: Int): String =
        lines[scrollbackCount + row].runs.joinToString("") { it.text }.trimEnd()

    private fun TerminalSnapshot.rawRow(row: Int): String =
        lines[scrollbackCount + row].runs.joinToString("") { it.text }

    private fun TerminalSnapshot.cursorRunTexts(): List<String> =
        lines.flatMap { it.runs }.filter { it.isCursor }.map { it.text }

    // ------------------------------------------------------------- widths --

    @Test
    fun `the width of a code point is the columns it claims`() {
        // Narrow: Latin, box drawing (East Asian Ambiguous, kept narrow like
        // xterm without `unicode11`), and the arithmetic letters.
        assertEquals(1, TerminalCharWidth.of('a'.code))
        assertEquals(1, TerminalCharWidth.of('─'.code)) // U+2500
        assertEquals(1, TerminalCharWidth.of('│'.code)) // U+2502
        assertEquals(1, TerminalCharWidth.of('°'.code)) // U+00B0
        assertEquals(1, TerminalCharWidth.of(0x1D54F)) // 𝕏, a mathematical letter
        // Wide: CJK, kana, Hangul, fullwidth forms, emoji.
        assertEquals(2, TerminalCharWidth.of('界'.code))
        assertEquals(2, TerminalCharWidth.of('あ'.code))
        assertEquals(2, TerminalCharWidth.of('한'.code))
        assertEquals(2, TerminalCharWidth.of('Ａ'.code)) // U+FF21 fullwidth A
        assertEquals(2, TerminalCharWidth.of(0x1F642)) // 🙂
        assertEquals(2, TerminalCharWidth.of(0x1F600)) // 😀
        assertEquals(2, TerminalCharWidth.of(0x20000)) // 𠀀, CJK extension B
        // Zero: combining marks, joiners, selectors, emoji modifiers.
        assertEquals(0, TerminalCharWidth.of(0x0301)) // combining acute
        assertEquals(0, TerminalCharWidth.of(0x20E3)) // combining enclosing keycap
        assertEquals(0, TerminalCharWidth.of(0x200D)) // ZWJ
        assertEquals(0, TerminalCharWidth.of(0xFE0F)) // variation selector-16
        assertEquals(0, TerminalCharWidth.of(0x1F3FB)) // emoji skin tone
    }

    // ----------------------------------------------------------- printing --

    @Test
    fun `a wide glyph advances the cursor two columns and one glyph`() {
        val term = emulator()
        term.write("A界B")
        val snapshot = term.snapshot()
        // The continuation cell is the glyph's other column, not a second
        // character: the line draws the glyph once.
        assertEquals("A界B", snapshot.row(0))
        assertEquals(4, snapshot.cursorCol)
        // Three characters over four columns: the glyph is drawn once, from the
        // cell that owns it, and its continuation cell contributes no character.
        assertEquals(3, snapshot.row(0).length)
    }

    @Test
    fun `the line's column count and the selection's cell count agree`() {
        val cases = listOf("界", "a界b", "ＡＢ", "🙂x", "漢字かな", "e\u0301x")
        for (text in cases) {
            val term = emulator(cols = 20)
            term.write(text)
            // The cursor ends where the text ends, in columns.
            val columns = term.snapshot().cursorCol
            // Step off the text: the line as the reader sees it when nothing is
            // drawn on it, and the count the selection model makes of it.
            term.write("\r\n")
            val snapshot = term.snapshot()
            assertEquals(columns, terminalLineCellCount(snapshot.lines[snapshot.scrollbackCount]), "columns of $text")
        }
    }

    @Test
    fun `a combining mark rides the glyph before it and claims no column`() {
        val term = emulator()
        // "e" + COMBINING ACUTE + "x": one column, then one more.
        term.write("e\u0301x")
        val columns = term.snapshot().cursorCol
        term.write("\r\n")
        val snapshot = term.snapshot()
        // Two columns for three code points: the mark takes none of them.
        assertEquals(2, columns)
        assertEquals("e\u0301x", snapshot.row(0))
        val line = snapshot.lines[snapshot.scrollbackCount]
        assertEquals(2, terminalLineCellCount(line))
        assertEquals(2, terminalLineCharOffset(line, 1))
        // A mark with nothing before it has nothing to mark, and still takes no column.
        val bare = emulator()
        bare.write("\u0301x")
        assertEquals("x", bare.snapshot().row(0))
        assertEquals(1, bare.snapshot().cursorCol)
    }

    @Test
    fun `a wide glyph never straddles the last column`() {
        val term = emulator(cols = 5)
        term.write("0123界")
        val snapshot = term.snapshot()
        // Four narrow cells fill the row; the glyph does not fit in the one
        // column left, so the row ends short and the glyph starts the next.
        assertEquals("0123", snapshot.row(0))
        assertEquals("界", snapshot.row(1))
        assertTrue(snapshot.lines[snapshot.scrollbackCount + 1].isWrapped)
        assertEquals(2, snapshot.cursorCol)
    }

    @Test
    fun `a wide glyph that exactly fills the row defers the wrap like any cell`() {
        val term = emulator(cols = 4)
        term.write("ab界")
        var snapshot = term.snapshot()
        assertEquals("ab界", snapshot.row(0))
        // Parked on the continuation column until the next printable.
        assertEquals(3, snapshot.cursorCol)
        term.write("c")
        snapshot = term.snapshot()
        assertEquals("ab界", snapshot.row(0))
        assertEquals("c", snapshot.row(1))
        assertEquals(1, snapshot.cursorCol)
    }

    @Test
    fun `without autowrap a wide glyph overwrites the last two columns`() {
        val term = emulator(cols = 6)
        term.write("\u001B[?7l")
        term.write("abcdef界")
        val snapshot = term.snapshot()
        // The cursor is pinned to the last two columns; the glyph lands there and
        // the six columns of the row are full.
        assertEquals("abcd界", snapshot.row(0))
    }

    // ------------------------------------------------------------- cursor --

    @Test
    fun `a cursor parked on a right half marks the glyph it belongs to`() {
        val term = emulator()
        term.write("ab界")
        // Columns: a=0 b=1 界=2..3. The cursor sits on column 3, the half with
        // no character of its own: the block cursor is drawn on the glyph.
        term.write("\u001B[1;4H")
        val snapshot = term.snapshot()
        assertEquals(3, snapshot.cursorCol)
        assertEquals(listOf("界"), snapshot.cursorRunTexts())
    }

    @Test
    fun `printing on a right half replaces the whole glyph`() {
        val term = emulator()
        term.write("a界")
        term.write("\u001B[1;3H") // column 2: the glyph's right half
        term.write("x")
        val snapshot = term.snapshot()
        // The old glyph is gone from both of its columns; "x" takes the right
        // half's column and the left half is a blank of its own.
        assertEquals("a x", snapshot.row(0))
        assertEquals(3, snapshot.cursorCol)
    }

    // ------------------------------------------------------------ erasing --

    @Test
    fun `ECH over either half erases the glyph whole`() {
        val fromHalf = emulator()
        fromHalf.write("a界b\u001B[1;3H\u001B[1X")
        assertEquals("a  b", fromHalf.snapshot().rawRow(0))

        val fromLead = emulator()
        fromLead.write("a界b\u001B[1;3H\u001B[1X")
        assertEquals("a  b", fromLead.snapshot().rawRow(0))

        // A run of columns that only touches the glyph's right half still
        // takes both of its cells: no orphan half is left on the line.
        val neighbour = emulator()
        neighbour.write("a界b\u001B[1;2H\u001B[3X")
        assertEquals("a   ", neighbour.snapshot().rawRow(0))
    }

    @Test
    fun `EL 0 from a right half removes the glyph with the rest of the line`() {
        val term = emulator()
        term.write("a界b\u001B[1;3H\u001B[K")
        assertEquals("a", term.snapshot().row(0))
    }

    @Test
    fun `EL 1 up to a left half erases the glyph whole`() {
        val term = emulator()
        term.write("a界b\u001B[1;3H\u001B[1K")
        assertEquals("   b", term.snapshot().rawRow(0))
    }

    @Test
    fun `ED 0 from a right half clears the glyph and the rows below`() {
        val term = emulator(cols = 10, rows = 3)
        term.write("a界b\r\ncd\u001B[1;3H\u001B[J")
        val snapshot = term.snapshot()
        assertEquals("a", snapshot.row(0))
        assertEquals("", snapshot.row(1))
    }

    @Test
    fun `DCH of one half blanks the glyph and keeps the column count`() {
        val lead = emulator()
        lead.write("a界b\u001B[1;2H\u001B[1P")
        // The lead cell is deleted; the half left behind has no glyph to draw,
        // so it becomes a blank column of its own.
        assertEquals("a b", lead.snapshot().rawRow(0))
        assertEquals(3, terminalLineCellCount(lead.snapshot().lines[0]))

        val both = emulator()
        both.write("a界b\u001B[1;2H\u001B[2P")
        assertEquals("ab", both.snapshot().row(0))
    }

    @Test
    fun `ICH between the halves removes the glyph instead of splitting it`() {
        val term = emulator()
        term.write("a界b\u001B[1;3H\u001B[1@")
        val snapshot = term.snapshot()
        // One blank is inserted, and the glyph it cut in two is erased: five
        // columns, three of them blank.
        assertEquals("a   b", snapshot.rawRow(0))
        assertEquals(5, terminalLineCellCount(snapshot.lines[0]))
    }

    @Test
    fun `ICH before a glyph only shifts it`() {
        val term = emulator()
        term.write("a界b\u001B[1;2H\u001B[1@")
        assertEquals("a 界b", term.snapshot().rawRow(0))
    }

    // ------------------------------------------------------------- reflow --

    @Test
    fun `a fold never splits a glyph and a resize re-joins the rows`() {
        val term = emulator(cols = 5, rows = 4)
        term.write("界界界") // 6 columns
        var snapshot = term.snapshot()
        assertEquals("界界", snapshot.row(0))
        assertEquals("界", snapshot.row(1))

        term.resize(6, 4)
        snapshot = term.snapshot()
        assertEquals("界界界", snapshot.row(0))
        assertEquals(0, snapshot.scrollbackCount)
    }

    @Test
    fun `a narrow resize folds a wide line one glyph per row`() {
        val term = emulator(cols = 10, rows = 4)
        term.write("界界界")
        term.resize(3, 4)
        val snapshot = term.snapshot()
        // Three columns hold one two-column glyph plus nothing else: the fold
        // backs off the half and the next glyph starts the next row — and, as
        // for any overflow, the rows that no longer fit the screen go to
        // scrollback while the tail stays on screen.
        fun rowText(line: TerminalSnapshotLine) = line.runs.joinToString("") { it.text }.trimEnd()
        assertEquals(2, snapshot.scrollbackCount)
        assertEquals("界", rowText(snapshot.lines[0]))
        assertEquals("界", rowText(snapshot.lines[1]))
        assertEquals("界", rowText(snapshot.lines[snapshot.scrollbackCount]))
        // Every row after the first continues the logical line the fold split.
        assertTrue(snapshot.lines[snapshot.scrollbackCount].isWrapped)
    }

    // ---------------------------------------------------------- selection --

    @Test
    fun `selection offsets are columns, so a wide glyph is two of them`() {
        val term = emulator()
        term.write("a界b\r\n")
        val line = term.snapshot().lines[0]
        assertEquals(4, terminalLineCellCount(line))
        assertEquals(0, terminalLineCharOffset(line, 0)) // a
        assertEquals(1, terminalLineCharOffset(line, 1)) // 界 starts here
        // Inside the glyph, offsets snap outward to the whole glyph: the right
        // half ends where the glyph ends, so no cut can fall inside 界.
        assertEquals(2, terminalLineCharOffset(line, 2))
        assertEquals(2, terminalLineCharOffset(line, 3)) // b
        assertEquals(3, terminalLineCharOffset(line, 4)) // past the end

        // Selecting the glyph's two columns hands over the glyph, once.
        val lines = term.snapshot().lines
        val selected = normalizeTerminalSelection(TerminalCellPosition(0, 1), TerminalCellPosition(0, 3), lines)!!
        // The glyph's two columns hand over the glyph, once.
        assertEquals("界", terminalSelectionText(lines, selected))
        assertFalse(terminalSelectionText(lines, selected)!!.contains("界界"))
    }
}
