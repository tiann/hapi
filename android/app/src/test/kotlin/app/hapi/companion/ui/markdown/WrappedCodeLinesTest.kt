package app.hapi.companion.ui.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P6x: the wrap branch's line split. Each source line becomes its own row so
 * the gutter number can sit beside it, which means the split — numbering and
 * the half-open character range each row shows — is the whole contract; the
 * rendered alignment is pinned in `CodeBlockWrapGutterTest`.
 */
class WrappedCodeLinesTest {

    @Test
    fun `every newline ends a line and the last line runs to the end of the text`() {
        val code = "one\ntwo\nthree"
        val lines = wrappedCodeLines(code, startLine = 1)

        assertEquals(listOf(1, 2, 3), lines.map { it.number })
        assertEquals(listOf("one", "two", "three"), lines.map { code.substring(it.start, it.end) })
        // The newline itself belongs to no line: the ranges are contiguous but
        // for the separator, so no row renders a stray line break.
        assertEquals(listOf(0 to 3, 4 to 7, 8 to 13), lines.map { it.start to it.end })
    }

    @Test
    fun `the gutter starts at startLine, for a slice of a file`() {
        val lines = wrappedCodeLines("a\nb", startLine = 9_998)
        assertEquals(listOf(9_998, 9_999), lines.map { it.number })
    }

    @Test
    fun `an empty line keeps its own row`() {
        // `a\n\nb`: the blank second line is a row of its own — dropping it
        // would shift every number below it up by one.
        val code = "a\n\nb"
        val lines = wrappedCodeLines(code, startLine = 1)

        assertEquals(3, lines.size)
        assertEquals(listOf("a", "", "b"), lines.map { code.substring(it.start, it.end) })
        assertEquals(listOf("1", "2", "3"), lines.map { it.number.toString() })
    }

    @Test
    fun `an empty text is one empty line, and a trailing newline adds none`() {
        assertEquals(listOf(1), wrappedCodeLines("", startLine = 1).map { it.number })
        assertEquals(0, wrappedCodeLines("", startLine = 1).single().let { it.end - it.start })

        // `CodeBlock` strips the trailing newline before splitting; should one
        // reach here, it closes the last line rather than opening a new one.
        val closed = wrappedCodeLines("a\n", startLine = 1)
        assertEquals(listOf("a", ""), closed.map { "a\n".substring(it.start, it.end) })
        assertTrue(closed.map { it.number } == listOf(1, 2))
    }

    @Test
    fun `the ranges cover the text without overlap and stay ordered`() {
        val code = "x\nyy\n\nzzz"
        val lines = wrappedCodeLines(code, startLine = 1)
        var cursor = 0
        for (line in lines) {
            assertEquals(cursor, line.start, "line ${line.number} starts where the previous one ended")
            assertTrue(line.end >= line.start)
            cursor = line.end + 1
        }
        assertEquals(code.length, cursor - 1, "the last line ends at the end of the text")
    }
}
