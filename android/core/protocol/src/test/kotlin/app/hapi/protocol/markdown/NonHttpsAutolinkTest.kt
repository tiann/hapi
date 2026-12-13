package app.hapi.protocol.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * [MarkdownTransforms.detectNonHttpsUris] / [MarkdownTransforms.stripBareUriTrailing],
 * against the web plugin they port (`web/src/lib/remark-non-https-autolink.ts`
 * and its own test file): `scheme://…` becomes a link unless the scheme is
 * http/https (GFM's), trailing prose punctuation comes off, a `)`/`]` that
 * balances an opener inside the URI stays on.
 */
class NonHttpsAutolinkTest {

    private fun urls(text: String) = MarkdownTransforms.detectNonHttpsUris(text).map { it.url }

    // ── basic autolink ──────────────────────────────────────────────────────

    @Test
    fun `links the obsidian and vscode URIs an agent writes`() {
        assertEquals(
            listOf("obsidian://open?vault=V&file=F"),
            urls("Check obsidian://open?vault=V&file=F here"),
        )
        assertEquals(listOf("vscode://file/path/to/file"), urls("Open vscode://file/path/to/file"))
    }

    @Test
    fun `the whole match is the link text, no trailing text`() {
        val link = MarkdownTransforms.detectNonHttpsUris("obsidian://vault/file").single()

        assertEquals("obsidian://vault/file", link.url)
        assertEquals("", link.trailing)
        assertEquals(0 until 21, link.range)
    }

    @Test
    fun `http and https are left to GFM`() {
        assertEquals(emptyList(), urls("Visit http://example.com"))
        assertEquals(emptyList(), urls("Visit https://example.com"))
    }

    @Test
    fun `a scheme without the slashes is not a URI`() {
        assertEquals(emptyList(), urls("mailto:someone"))
    }

    @Test
    fun `several URIs in one run all link`() {
        assertEquals(
            listOf("obsidian://vault/a", "vscode://file/b"),
            urls("A: obsidian://vault/a and B: vscode://file/b done"),
        )
    }

    // ── trailing punctuation ────────────────────────────────────────────────

    @Test
    fun `sentence punctuation stays out of the link`() {
        val period = MarkdownTransforms.detectNonHttpsUris("See obsidian://open?vault=V.").single()
        assertEquals("obsidian://open?vault=V", period.url)
        assertEquals(".", period.trailing)

        val comma = MarkdownTransforms.detectNonHttpsUris("Link obsidian://open,").single()
        assertEquals("obsidian://open", comma.url)
        assertEquals(",", comma.trailing)

        val paren = MarkdownTransforms.detectNonHttpsUris("See (obsidian://open)").single()
        assertEquals("obsidian://open", paren.url)
        assertEquals(")", paren.trailing)
    }

    @Test
    fun `an unmatched closer takes the punctuation after it along`() {
        val link = MarkdownTransforms.detectNonHttpsUris("(see obsidian://x).").single()

        assertEquals("obsidian://x", link.url)
        assertEquals(").", link.trailing)
    }

    @Test
    fun `CJK sentence enders stay out of the link too`() {
        // remarkStripCjkAutolink runs over every autolinked node on the web. It
        // only trims punctuation that ends the run: text glued to the URI is
        // part of it, exactly as the web's `[^\s]*` takes it.
        val link = MarkdownTransforms.detectNonHttpsUris("打开 obsidian://vault/a，").single()

        assertEquals("obsidian://vault/a", link.url)
        assertEquals("\uFF0C", link.trailing)
    }

    // ── balanced brackets belong to the URI ─────────────────────────────────

    @Test
    fun `balanced parens and brackets stay inside the URI`() {
        assertEquals(
            listOf("obsidian://open?file=Note(1)"),
            urls("obsidian://open?file=Note(1)"),
        )
        assertEquals(
            listOf("obsidian://open?file=Note[1]"),
            urls("obsidian://open?file=Note[1]"),
        )
        assertEquals(
            listOf("obsidian://open?q=(a(b)c)"),
            urls("obsidian://open?q=(a(b)c)"),
        )
    }

    @Test
    fun `a period after a balanced-paren URI comes off without the paren`() {
        val link = MarkdownTransforms.detectNonHttpsUris("See obsidian://open?file=Note(1).").single()

        assertEquals("obsidian://open?file=Note(1)", link.url)
        assertEquals(".", link.trailing)
    }

    // ── boundaries ──────────────────────────────────────────────────────────

    @Test
    fun `a URI ends at whitespace, ASCII or CJK`() {
        assertEquals(listOf("vscode://a", "vscode://b"), urls("vscode://a vscode://b"))
        // JS `\s` stops at an ideographic space; Java's ASCII-only class would not.
        assertEquals(listOf("vscode://a"), urls("vscode://a\u3000tail"))
    }

    @Test
    fun `the trim is idempotent on an already clean URI`() {
        val split = MarkdownTransforms.stripBareUriTrailing("obsidian://open?vault=V")

        assertEquals("obsidian://open?vault=V", split.url)
        assertTrue(split.trailing.isEmpty())
    }
}
