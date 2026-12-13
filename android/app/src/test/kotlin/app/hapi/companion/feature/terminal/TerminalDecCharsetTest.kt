package app.hapi.companion.feature.terminal

import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * P7b: the DEC special graphics character set — the line-drawing set every
 * box-drawing TUI (and `dialog`, `mc`, `whiptail`) frames itself with. `ESC ( 0`
 * names it as G0, `ESC ) 0` as G1, and SO/SI pick which one the printed bytes
 * come from.
 *
 * The rules are kept deliberately narrow: only the printing block 0x5F–0x7E is
 * translated, only while the designated slot holds the graphics set, and every
 * mapped glyph is one column wide — so a stream that never asks for the set
 * prints exactly the text it printed before.
 */
class TerminalDecCharsetTest {

    private fun emulator(cols: Int = 20, rows: Int = 4) = TerminalEmulator(cols, rows)

    private fun TerminalSnapshot.row(row: Int): String =
        lines[scrollbackCount + row].runs.joinToString("") { it.text }.trimEnd()

    private fun TerminalSnapshot.rawRow(row: Int): String =
        lines[scrollbackCount + row].runs.joinToString("") { it.text }

    /** `ESC ( 0`: the special graphics set becomes G0. */
    private val designateG0Graphics = "\u001B(0"

    /** `ESC ( B`: G0 back to US-ASCII. */
    private val designateG0Ascii = "\u001B(B"

    @Test
    fun `a box is drawn with the graphics set`() {
        val term = emulator()
        // `lqqk` / `x  x` / `mqqj`: the classic frame, in the ASCII letters a
        // TUI uses for its corners and edges.
        term.write(designateG0Graphics)
        term.write("lqqk\r\n")
        term.write("x  x\r\n")
        term.write("mqqj")
        val snapshot = term.snapshot()
        assertEquals("┌──┐", snapshot.row(0))
        assertEquals("│  │", snapshot.row(1))
        assertEquals("└──┘", snapshot.row(2))
    }

    @Test
    fun `the whole printing block maps, and only that block`() {
        val term = emulator(cols = 40)
        term.write(designateG0Graphics)
        term.write("`abcdefghijklmnopqrstuvwxyz{|}~")
        assertEquals(
            "◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·",
            term.snapshot().row(0),
        )
        // Outside 0x5F–0x7E nothing changes: digits, uppercase, punctuation and
        // the space keep their meaning, which is what makes the set usable next
        // to ordinary text in the same row.
        val plain = emulator()
        plain.write(designateG0Graphics)
        plain.write("AZ 019 _\r\n")
        // 0x5F itself is the blank of the set (a frame's empty cell).
        assertEquals("AZ 019  ", plain.snapshot().rawRow(0))
    }

    @Test
    fun `the designation is per slot and SO-SI choose between the slots`() {
        val term = emulator()
        // G1 gets the graphics set, G0 stays ASCII: nothing changes until SO.
        term.write("\u001B)0")
        term.write("q")
        assertEquals("q", term.snapshot().row(0))
        // SO (0x0E) prints from G1 …
        term.write("\u000E")
        term.write("q")
        assertEquals("q─", term.snapshot().row(0))
        // … and SI (0x0F) goes back to G0.
        term.write("\u000F")
        term.write("q")
        assertEquals("q─q", term.snapshot().row(0))
    }

    @Test
    fun `an ASCII designation restores plain text`() {
        val term = emulator()
        term.write(designateG0Graphics)
        term.write("q")
        term.write(designateG0Ascii)
        term.write("q")
        assertEquals("─q", term.snapshot().row(0))
    }

    @Test
    fun `a set this emulator does not carry leaves ASCII alone`() {
        val term = emulator()
        // `ESC ( 5` is the Dutch replacement set, which the grid does not
        // carry: the stream stays ASCII instead of inventing glyphs, and the
        // sequence is consumed rather than counted as unknown.
        val before = term.unknownSequenceCount
        term.write("\u001B(5")
        term.write("q@[")
        assertEquals("q@[", term.snapshot().row(0))
        assertEquals(before, term.unknownSequenceCount)
    }

    @Test
    fun `the graphics glyphs are one column wide`() {
        val term = emulator()
        term.write(designateG0Graphics)
        term.write("qqqq\r\n")
        val snapshot = term.snapshot()
        assertEquals("────", snapshot.row(0))
        // Ambiguous-width line art stays narrow (as in xterm without
        // `unicode11`), so a frame columns up with the ASCII around it.
        assertEquals(4, terminalLineCellCount(snapshot.lines[0]))
    }

    @Test
    fun `DECSC and DECRC carry the designation and the shift state`() {
        val term = emulator()
        term.write(designateG0Graphics)
        term.write("qq") // two rules, cursor at column 2
        term.write("\u001B7") // DECSC: save cursor + charsets
        term.write(designateG0Ascii)
        term.write(">>") // plain text, cursor at column 4
        term.write("\u001B8") // DECRC: back to the graphics set, at column 2
        term.write("q")
        // The rule lands where the cursor was saved, and only a restored
        // graphics set can draw it.
        assertEquals("───>", term.snapshot().row(0))
        assertEquals(3, term.snapshot().cursorCol)
    }

    @Test
    fun `RIS drops the designation`() {
        val term = emulator()
        term.write(designateG0Graphics)
        term.write("\u001Bc")
        term.write("q")
        assertEquals("q", term.snapshot().row(0))
    }

    @Test
    fun `a graphics glyph never lands on a second column`() {
        val term = emulator(cols = 4)
        term.write(designateG0Graphics)
        term.write("qqqqq")
        val snapshot = term.snapshot()
        // Five narrow cells on a four-column row wrap exactly like ASCII.
        assertEquals("────", snapshot.row(0))
        assertEquals("─", snapshot.row(1))
    }
}
