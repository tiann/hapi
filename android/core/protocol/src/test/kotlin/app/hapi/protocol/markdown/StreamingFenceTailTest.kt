package app.hapi.protocol.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * [MarkdownTransforms.hasUnclosedTrailingFence] — web
 * `splitStreamingMarkdownBlocks`' `hasUnclosedFence`, the flag that keeps a
 * streaming mermaid fence at its source until the closer arrives. The rules are
 * the parser's (GFM 4.5, the ones `repairTables` walks by): up to three leading
 * spaces, three or more backticks or tildes, a closer of the same family at
 * least as long as its opener carrying nothing else.
 */
class StreamingFenceTailTest {

    private fun unclosed(source: String) = MarkdownTransforms.hasUnclosedTrailingFence(source)

    @Test
    fun `a fence still being written is open`() {
        assertTrue(unclosed("```mermaid\ngraph TD\nA --> B"))
        assertTrue(unclosed("```mermaid\n"))
        assertTrue(unclosed("```mermaid"))
        assertTrue(unclosed("before\n\n```mermaid\ngraph TD"))
    }

    @Test
    fun `a fence that closed is not`() {
        assertFalse(unclosed("```mermaid\ngraph TD\nA --> B\n```"))
        assertFalse(unclosed("```mermaid\n```"))
        // Nothing after the closer, and text after it, both leave it closed.
        assertFalse(unclosed("```mermaid\nA --> B\n```\ntrailing words"))
    }

    @Test
    fun `only the tail counts - an earlier open fence was closed later`() {
        assertFalse(unclosed("```kotlin\nval a = 1\n```\n\nprose only"))
        assertTrue(unclosed("```kotlin\nval a = 1\n```\n\n```mermaid\ngraph TD"))
        assertTrue(unclosed("```kotlin\nnever closed"))
    }

    @Test
    fun `the tilde family closes only with tildes`() {
        assertTrue(unclosed("~~~mermaid\ngraph TD"))
        assertFalse(unclosed("~~~mermaid\ngraph TD\n~~~"))
        // A backtick line cannot close a tilde fence.
        assertTrue(unclosed("~~~mermaid\n```\ngraph TD"))
    }

    @Test
    fun `the closer must be at least as long as its opener`() {
        assertTrue(unclosed("````mermaid\ngraph TD\n```"))
        assertFalse(unclosed("````mermaid\ngraph TD\n````"))
        assertFalse(unclosed("```mermaid\ngraph TD\n`````"))
    }

    @Test
    fun `a closer carries nothing but spaces`() {
        assertFalse(unclosed("```mermaid\ngraph TD\n```   "))
        assertTrue(unclosed("```mermaid\ngraph TD\n``` trailing"))
    }

    @Test
    fun `three leading spaces are still a fence, four are code`() {
        assertTrue(unclosed("   ```mermaid\ngraph TD"))
        // Four spaces is an indented line, not a fence: nothing is open.
        assertFalse(unclosed("    ```mermaid\ngraph TD"))
    }

    @Test
    fun `a backtick fence's info string may not hold a backtick`() {
        // GFM 4.5: ```` info with a backtick is not a fence at all.
        assertFalse(unclosed("```mer`maid\ngraph TD"))
        // A tilde fence's info string may.
        assertTrue(unclosed("~~~mer`maid\ngraph TD"))
    }

    @Test
    fun `range scanner keeps boundary lines around CRLF fences and display math`() {
        val fence = "   ````mermaid\r\nA --> B\r\n\r\n```\r\n````\t"
        val math = "\\[a\n\n$$ stays within bracket math\n\\]\u2003"
        val source = "First\r\n\r\n$fence\r\n\r\n$math\n\nTail"
        val split = MarkdownTransforms.splitStreamingMarkdownBlocks(source)
        assertEquals(listOf("First", fence, math), split.completedBlocks)
        assertEquals("Tail", split.tailBlock)
        assertFalse(split.hasUnclosedFence)
        assertFalse(unclosed(source))
        val opened = "First\r\n\r\n   ~~~mermaid\r\nA --> B\r\n\r\n````"
        val partial = MarkdownTransforms.splitStreamingMarkdownBlocks(opened)
        assertEquals(listOf("First"), partial.completedBlocks)
        assertTrue(partial.hasUnclosedFence)
        assertTrue(unclosed(opened))
    }

    @Test
    fun `plain prose has nothing open`() {
        assertFalse(unclosed(""))
        assertFalse(unclosed("just a paragraph\nover two lines"))
        assertFalse(unclosed("a `code span` and *emphasis*"))
    }
}
