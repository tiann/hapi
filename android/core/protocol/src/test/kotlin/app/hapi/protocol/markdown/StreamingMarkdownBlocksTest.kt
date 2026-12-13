package app.hapi.protocol.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * P7b: `splitStreamingMarkdownBlocks`, the web's streaming split
 * (`web/src/components/assistant-ui/markdown-text.tsx`), ported case for case
 * from `markdown-streaming.test.tsx`.
 *
 * A message the agent is still writing is cut where its finished blocks end, so
 * those blocks are parsed once instead of on every token. The cut may not fall
 * inside a fenced code block or a display-math block, whatever blank lines they
 * contain — the tail must never start in the middle of a diagram or an equation.
 */
class StreamingMarkdownBlocksTest {

    private fun split(source: String) = MarkdownTransforms.splitStreamingMarkdownBlocks(source)

    @Test
    fun `splits completed paragraphs from the active streaming tail on blank lines`() {
        val result = split("First paragraph\n\nSecond paragraph\n\nStreaming tail")
        assertEquals(listOf("First paragraph", "Second paragraph"), result.completedBlocks)
        assertEquals("Streaming tail", result.tailBlock)
        assertFalse(result.hasUnclosedFence)
    }

    @Test
    fun `an empty source has nothing to split`() {
        val result = split("")
        assertEquals(emptyList(), result.completedBlocks)
        assertEquals("", result.tailBlock)
        assertFalse(result.hasUnclosedFence)
    }

    @Test
    fun `a message with no finished block is all tail`() {
        val result = split("Only the paragraph being written")
        assertEquals(emptyList(), result.completedBlocks)
        assertEquals("Only the paragraph being written", result.tailBlock)
    }

    @Test
    fun `trailing blank lines move the last paragraph into the finished blocks`() {
        // The agent has finished the paragraph and started a new one: the tail is
        // empty, and nothing is live until the next token lands.
        val result = split("Done\n\n")
        assertEquals(listOf("Done"), result.completedBlocks)
        assertEquals("", result.tailBlock)
    }

    @Test
    fun `runs of blank lines never start a block`() {
        val result = split("One\n\n\n\n\nTwo\n\nThree")
        assertEquals(listOf("One", "Two"), result.completedBlocks)
        assertEquals("Three", result.tailBlock)
    }

    @Test
    fun `a blank line with carriage returns separates blocks too`() {
        val result = split("One\r\n\r\nTwo\r\n\r\nThree")
        assertEquals(listOf("One", "Two"), result.completedBlocks)
        assertEquals("Three", result.tailBlock)
    }

    @Test
    fun `unclosed backtick and tilde fences stay whole across internal blank lines`() {
        val backtick = split("Intro\n\n```ts\nconst a = 1\n\nconst b = 2")
        assertEquals(listOf("Intro"), backtick.completedBlocks)
        assertEquals("```ts\nconst a = 1\n\nconst b = 2", backtick.tailBlock)
        assertTrue(backtick.hasUnclosedFence)

        val tilde = split("Intro\n\n~~~py\na = 1\n\nb = 2")
        assertEquals(listOf("Intro"), tilde.completedBlocks)
        assertEquals("~~~py\na = 1\n\nb = 2", tilde.tailBlock)
        assertTrue(tilde.hasUnclosedFence)
    }

    @Test
    fun `a closed fence followed by a blank line becomes a finished block`() {
        val result = split("Intro\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nSummary")
        assertEquals(listOf("Intro", "```ts\nconst a = 1\n\nconst b = 2\n```"), result.completedBlocks)
        assertEquals("Summary", result.tailBlock)
        assertFalse(result.hasUnclosedFence)
    }

    @Test
    fun `unclosed dollar math stays whole across internal blank lines and splits once closed`() {
        val openMath = split("Before\n\n$$\nx = 1\n\ny = 2")
        assertEquals(listOf("Before"), openMath.completedBlocks)
        assertEquals("$$\nx = 1\n\ny = 2", openMath.tailBlock)
        assertFalse(openMath.hasUnclosedFence)

        val closedMath = split("Before\n\n$$\nx = 1\n\ny = 2\n$$\n\nAfter")
        assertEquals(listOf("Before", "$$\nx = 1\n\ny = 2\n$$"), closedMath.completedBlocks)
        assertEquals("After", closedMath.tailBlock)
        assertFalse(closedMath.hasUnclosedFence)
    }

    @Test
    fun `the bracket math form is never cut open either`() {
        val open = split("Before\n\n\\[\nx = 1\n\ny = 2")
        assertEquals(listOf("Before"), open.completedBlocks)
        assertEquals("\\[\nx = 1\n\ny = 2", open.tailBlock)

        val closed = split("Before\n\n\\[\nx = 1\n\\]\n\nAfter")
        assertEquals(listOf("Before", "\\[\nx = 1\n\\]"), closed.completedBlocks)
        assertEquals("After", closed.tailBlock)
    }

    @Test
    fun `a single-line display math block does not open a math region`() {
        val result = split("$$\n\nAfter")
        // `$$` alone is an opener; the tail holds it and nothing is split off
        // after it, which is exactly the web's behaviour.
        assertEquals(emptyList(), result.completedBlocks)
        assertEquals("$$\n\nAfter", result.tailBlock)
    }

    @Test
    fun `the split is lossless — blocks and tail rebuild the source`() {
        val source = "One\n\n```\ncode\n\nmore\n```\n\nTwo *emph*\n\n- a\n- b\n\nTail"
        val result = split(source)
        val rebuilt = buildString {
            result.completedBlocks.forEach { append(it).append("\n\n") }
            append(result.tailBlock)
        }
        assertEquals(source, rebuilt)
    }

    @Test
    fun `link reference definitions are detected so a split can be avoided`() {
        assertTrue(MarkdownTransforms.hasReferenceDefinitionLine("Text\n\n[ref]: https://example.org/a"))
        assertTrue(MarkdownTransforms.hasReferenceDefinitionLine("[a]: /x"))
        assertFalse(MarkdownTransforms.hasReferenceDefinitionLine("see [ref] here"))
        assertFalse(MarkdownTransforms.hasReferenceDefinitionLine("a [b]\n\nc"))
    }
}
