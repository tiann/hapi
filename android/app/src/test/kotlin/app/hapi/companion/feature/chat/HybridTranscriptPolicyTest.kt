package app.hapi.companion.feature.chat

import app.hapi.companion.ui.markdown.prepareDocument
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class HybridTranscriptPolicyTest {
    private fun rich(source: String) = projectTranscriptRichPlan(source, prepareDocument(source))
    private fun assistant(source: String) = AgentTextBlock("row", null, 1, null, text = source, meta = null)

    @Test fun `supported settled assistant text keeps identity and raw copy`() {
        val body = "Hello **chat** and [help](https://example.test)."
        val row = assertNotNull(nativeTranscriptBody(assistant(body), rich(body), 4, footer = null))
        assertEquals("row", row.id)
        assertEquals(4L, row.revision)
        assertEquals(body, row.copyText)
        assertEquals("Hello chat and help.", row.text)
        assertEquals(1, row.links.size)
    }

    @Test fun `active search flowing text and action footers stay on the stock row`() {
        val body = "A **body**"
        val block = assistant(body)
        val plan = rich(body)
        assertNull(nativeTranscriptBody(block, plan, 1, footer = null, locating = true))
        assertNull(nativeTranscriptBody(block, plan, 1, footer = null, streaming = true))
        assertNull(nativeTranscriptBody(block, plan, 1, footer = ResponseFooter(body, block, 42)))
    }

    @Test fun `fallback parsing stale plans and user rows never replace stock content`() {
        val body = "A **body**"
        val user = UserTextBlock("wire", "local", 10, null, body, null, "failed", null, null)
        assertNull(nativeTranscriptBody(user, rich(body), 1, footer = null))
        assertNull(nativeTranscriptBody(assistant(body), rich("Stale"), 1, footer = null))
        assertNull(nativeTranscriptBody(assistant(body), null, 1, footer = null))
        val unsupported = "# Heading"
        assertNull(nativeTranscriptBody(assistant(unsupported), rich(unsupported), 1, footer = null))
    }
}
