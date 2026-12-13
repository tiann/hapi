package app.hapi.companion.ui.markdown

import app.hapi.protocol.markdown.MarkdownTransforms
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The streaming fence guard (P7a), against web `MermaidDiagram`'s
 * `skipStreamingUnclosed` and `MermaidFallback`: while the agent is still
 * writing the fence at the very end of the message, mermaid is never asked, so
 * the block shows its source and no error notice; the diagram draws once the
 * closer arrives.
 */
class MermaidStreamingTest {

    private val streaming = MarkdownStreaming(isStreaming = true, hasUnclosedFence = true)
    private val settled = MarkdownStreaming(isStreaming = false, hasUnclosedFence = false)

    @Test
    fun `a live unclosed trailing fence is held at its source`() {
        assertTrue(mermaidFenceSuppressed(streaming, isTrailingFence = true))
        // What the block then shows: the source, never an error notice
        // (the render state stays Loading because nothing was ever asked).
        assertEquals(
            MermaidFallbackUi(showSource = true, showErrorNotice = false),
            mermaidFallbackUi(MermaidRenderState.Loading),
        )
    }

    @Test
    fun `nothing waits once the fence closed`() {
        // A turn still streaming whose tail fence closed: the diagram draws.
        assertFalse(
            mermaidFenceSuppressed(
                MarkdownStreaming(isStreaming = true, hasUnclosedFence = false),
                isTrailingFence = true,
            ),
        )
        // And a settled message never waits, closed or not: a fence that never
        // closed is a real parse error, and mermaid's reason is worth showing.
        assertFalse(mermaidFenceSuppressed(settled, isTrailingFence = true))
        assertFalse(
            mermaidFenceSuppressed(
                MarkdownStreaming(isStreaming = false, hasUnclosedFence = true),
                isTrailingFence = true,
            ),
        )
    }

    @Test
    fun `an earlier diagram is not held by a later tail`() {
        assertFalse(mermaidFenceSuppressed(streaming, isTrailingFence = false))
    }

    @Test
    fun `the default streaming state is settled`() {
        assertEquals(MarkdownStreaming(isStreaming = false, hasUnclosedFence = false), MarkdownStreaming())
    }

    @Test
    fun `the guard reads the parser's own fence rules`() {
        // The flag the callers compute is `MarkdownTransforms.hasUnclosedTrailingFence`:
        // one fence per message, so only the tail can be open, and prose after a
        // closer leaves nothing open.
        assertTrue(MarkdownTransforms.hasUnclosedTrailingFence("```mermaid\ngraph TD\nA --> B"))
        assertFalse(MarkdownTransforms.hasUnclosedTrailingFence("```mermaid\ngraph TD\nA --> B\n```"))
    }

    @Test
    fun `a held block still shows the fence header and its source`() {
        val document = prepareDocument("```mermaid\ngraph TD\nA --> B")
        val fence = trailingMermaidFence(document.document)
        assertTrue(fence != null)
        assertTrue(mermaidFenceSuppressed(streaming, isTrailingFence = fence === document.trailingMermaidFence))
    }
}
