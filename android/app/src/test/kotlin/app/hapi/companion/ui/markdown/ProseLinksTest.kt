package app.hapi.companion.ui.markdown

import app.hapi.protocol.markdown.MarkdownTransforms
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.commonmark.node.Node

/**
 * The prose pass's link order (P7a), against the web's plugin chain
 * (`markdown-text.tsx`'s `MARKDOWN_PLUGINS`): a bare non-http(s) URI first, then
 * bare session citations, then workspace file paths. Each pass on the web sees
 * the tree the previous one left, so a later pass never rewrites what an
 * earlier one already turned into a link — [proseLinks] reproduces that by
 * dropping the spans an earlier pass claimed.
 */
class ProseLinksTest {

    private fun links(text: String) = proseLinks(text)

    @Test
    fun `a bare vscode URI is one URI link, not a file citation`() {
        val links = links("Open vscode://file/src/a.ts")

        assertEquals(1, links.size)
        val uri = links.single() as ProseLink.Uri
        assertEquals("vscode://file/src/a.ts", uri.url)
        // The `src/a.ts` tail is inside the URI: the file pass never sees it.
        assertTrue(links.none { it is ProseLink.File })
    }

    @Test
    fun `an observed vault URI keeps its query`() {
        val uri = links("See obsidian://open?vault=V&file=Notes/x.md")
            .filterIsInstance<ProseLink.Uri>()
            .single()

        assertEquals("obsidian://open?vault=V&file=Notes/x.md", uri.url)
        assertEquals("", uri.trailing)
        assertTrue(links("See obsidian://open?vault=V&file=Notes/x.md").none { it is ProseLink.File })
    }

    @Test
    fun `trailing punctuation is re-emitted after the link`() {
        val uri = links("See obsidian://open?vault=V.").filterIsInstance<ProseLink.Uri>().single()

        assertEquals("obsidian://open?vault=V", uri.url)
        assertEquals(".", uri.trailing)
    }

    @Test
    fun `a session citation and a file path keep their own spans`() {
        val text = "see /sessions/abc123 then src/main.kt:12 done"
        val links = links(text)

        val session = links.filterIsInstance<ProseLink.Session>().single()
        assertEquals("abc123", session.sessionId)
        val file = links.filterIsInstance<ProseLink.File>().single()
        assertEquals("src/main.kt", file.link.path)
        assertEquals(12, file.link.line)
        // Left to right, as the plugins would have emitted them.
        assertEquals(listOf(session, file), links)
        assertEquals("/sessions/abc123", text.substring(session.range))
        assertEquals("src/main.kt:12", text.substring(file.range))
    }

    @Test
    fun `the three passes interleave by position`() {
        val text = "src/a.kt first, obsidian://vault/n later, /sessions/s1 last"
        val kinds = links(text).map {
            when (it) {
                is ProseLink.File -> "file"
                is ProseLink.Uri -> "uri"
                is ProseLink.Session -> "session"
            }
        }

        assertEquals(listOf("file", "uri", "session"), kinds)
        links(text).zipWithNext().forEach { (left, right) ->
            assertTrue(left.range.first < right.range.first)
        }
    }

    @Test
    fun `a URI whose scheme is confirmable reaches HrefPolicy for the ask`() {
        // The renderer hands every URI to HrefPolicy (`appendClassifiedLink`);
        // `vscode`/`obsidian` are custom schemes, so the host confirms first.
        val decisions = links("vscode://file/a and obsidian://open?file=b")
            .filterIsInstance<ProseLink.Uri>()
            .map { app.hapi.protocol.markdown.HrefPolicy.classify(it.url) }

        assertEquals(
            listOf(
                app.hapi.protocol.markdown.HrefDecision.ConfirmFirst("vscode"),
                app.hapi.protocol.markdown.HrefDecision.ConfirmFirst("obsidian"),
            ),
            decisions,
        )
    }

    @Test
    fun `a denied scheme is still a link span - the policy blocks its tap`() {
        val uri = links("see file:///etc/passwd").filterIsInstance<ProseLink.Uri>().single()

        assertEquals("file:///etc/passwd", uri.url)
        assertEquals(
            app.hapi.protocol.markdown.HrefDecision.Blocked,
            app.hapi.protocol.markdown.HrefPolicy.classify(uri.url),
        )
    }

    @Test
    fun `plain prose carries no links`() {
        assertEquals(emptyList(), links("just a sentence, no citations"))
        assertEquals(emptyList(), links(""))
    }

    @Test
    fun `http links are GFM's, so the prose pass leaves them alone`() {
        // `https://…` arrives as a Link node, never as text the passes scan; a
        // stray one in a text run stays text (web: the plugin's negative
        // lookahead skips it).
        assertEquals(emptyList(), links("visit https://example.com/a.md today"))
    }

    // ── the trailing fence the diagram waits on ─────────────────────────────

    private fun document(source: String): Node = MarkdownTransforms.parse(source)

    @Test
    fun `the trailing mermaid fence is found whether or not it closed`() {
        val unclosed = document("```mermaid\ngraph TD\nA --> B")
        assertEquals("graph TD\nA --> B\n", text(trailingMermaidFence(unclosed)))

        val closed = document("```mermaid\ngraph TD\nA --> B\n```")
        assertEquals("graph TD\nA --> B\n", text(trailingMermaidFence(closed)))
    }

    @Test
    fun `only the last block can be the waiting fence`() {
        assertNull(trailingMermaidFence(document("```mermaid\ngraph TD\n```\n\nafter words")))
        assertNull(trailingMermaidFence(document("```kotlin\nval a = 1")))
        assertNull(trailingMermaidFence(document("plain prose")))
    }

    @Test
    fun `a fence nested in a list is still the tail`() {
        val fence = trailingMermaidFence(document("- a step\n  ```mermaid\n  graph TD\n  A --> B"))

        assertEquals("graph TD\nA --> B\n", text(fence))
    }

    private fun text(node: Node?): String? = (node as? org.commonmark.node.FencedCodeBlock)?.literal
}
