package app.hapi.protocol.markdown

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SessionPathLinksTest {

    // ── parseSessionPathHref (web sessionReference.test.ts mirror) ──────────

    @Test
    fun `parses plain and encoded session paths`() {
        assertEquals("abc-def", SessionPathLinks.parseSessionPathHref("/sessions/abc-def"))
        // decodeURIComponent('%2F') == '/': the id may contain slashes.
        assertEquals("a/b", SessionPathLinks.parseSessionPathHref("/sessions/a%2Fb"))
    }

    @Test
    fun `rejects absolute URLs and non-session paths`() {
        assertNull(SessionPathLinks.parseSessionPathHref("https://example.com/sessions/x"))
        assertNull(SessionPathLinks.parseSessionPathHref("/settings/general"))
    }

    @Test
    fun `rejects dotted tails that look like filenames`() {
        assertNull(SessionPathLinks.parseSessionPathHref("/sessions/chat.tsx"))
        assertNull(SessionPathLinks.parseSessionPathHref("web/src/routes/sessions/chat.tsx"))
    }

    @Test
    fun `strips a single trailing slash and decodes id`() {
        assertEquals("abc", SessionPathLinks.parseSessionPathHref("/sessions/abc/"))
    }

    // ── detectBareSessionCitations (web remark plugin mirror) ───────────────

    @Test
    fun `linkifies bare session path in a citation sentence`() {
        val text = "See session \"upstream issue/pr discovery\" (/sessions/abc-def) for context"

        val citations = SessionPathLinks.detectBareSessionCitations(text)

        assertEquals(1, citations.size)
        val citation = citations.single()
        assertEquals("abc-def", citation.sessionId)
        assertEquals("/sessions/abc-def", citation.display)
        assertEquals("/sessions/abc-def", text.substring(citation.range))
    }

    @Test
    fun `detects citations at end of text and before a sentence period`() {
        // Locks the JVM `$`-vs-JS edge: Java `$` also matches before a final
        // line terminator, but a trailing `\n` satisfies the whitespace
        // alternative anyway, so both engines agree.
        assertEquals(
            listOf("/sessions/abc"),
            SessionPathLinks.detectBareSessionCitations("check /sessions/abc").map { it.display },
        )
        assertEquals(
            listOf("/sessions/abc"),
            SessionPathLinks.detectBareSessionCitations("check /sessions/abc\n").map { it.display },
        )
        // The sentence period is NOT part of the citation (`.tsx` tails).
        val withPeriod = SessionPathLinks.detectBareSessionCitations("done. see /sessions/abc.")
        assertEquals(listOf("/sessions/abc"), withPeriod.map { it.display })
        assertEquals("/sessions/abc", "done. see /sessions/abc.".substring(withPeriod.single().range))
    }

    @Test
    fun `does not steal source paths under a sessions directory`() {
        assertTrue(
            SessionPathLinks.detectBareSessionCitations(
                "lives in web/src/routes/sessions/chat.tsx for this view",
            ).isEmpty(),
        )
    }

    @Test
    fun `ignores non-session paths`() {
        assertTrue(
            SessionPathLinks.detectBareSessionCitations("see /settings/general and ./src/foo.ts").isEmpty(),
        )
    }

    @Test
    fun `detects base-url prefixed and dot-slash citations`() {
        assertEquals(
            listOf("abc-def"),
            SessionPathLinks.detectBareSessionCitations("hubs/main/sessions/abc-def here").map { it.sessionId },
        )
        assertEquals(
            listOf("abc-def"),
            SessionPathLinks.detectBareSessionCitations("./sessions/abc-def here").map { it.sessionId },
        )
    }

    @Test
    fun `requires a slash-delimited prefix boundary`() {
        // `aaa.` is not a prefix segment (those must end in `/`), and there is
        // no whitespace/paren boundary mid-word — nothing linkifies.
        assertTrue(SessionPathLinks.detectBareSessionCitations("aaa.sessions/abc").isEmpty())
        // Contrast: a proper slash-delimited prefix IS a citation.
        assertEquals(
            listOf("abc"),
            SessionPathLinks.detectBareSessionCitations("see a/sessions/abc").map { it.sessionId },
        )
    }

    // ── whitespace class (JS `\s`, not the JVM's) ────────────────────────────

    /** Every ECMAScript `\s` code point: WhiteSpace ∪ LineTerminator. */
    private val JS_WHITESPACE = listOf(
        "\t", "\n", "\u000B", "\u000C", "\r", " ",
        "\u00A0", // NBSP
        "\u1680",
        "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006", "\u2007",
        "\u2008", "\u2009", "\u200A",
        "\u2028", "\u2029",
        "\u202F", "\u205F",
        "\u3000", // ideographic space (Chinese/Japanese prose)
        "\uFEFF",
    )

    @Test
    fun `every JS whitespace code point delimits a bare citation like on the web`() {
        // The web regex is `(?:^|[\s(])…(?=[\s),;:!?]…)`: JS `\s` is every
        // WhiteSpace/LineTerminator code point. `java.util.regex`'s `\s` is
        // ASCII-only on the JVM (and a third set, ICU's, on a device), so a
        // citation wrapped in U+3000 or NBSP — routine around CJK text —
        // rendered as plain text here and as a link on the web.
        for (ws in JS_WHITESPACE) {
            val text = "x${ws}/sessions/abc${ws}y"
            val citations = SessionPathLinks.detectBareSessionCitations(text)
            assertEquals(1, citations.size, "leading + trailing ${ws.codePointNames()}")
            val citation = citations.single()
            assertEquals("abc", citation.sessionId)
            assertEquals("/sessions/abc", citation.display)
            assertEquals("/sessions/abc", text.substring(citation.range))
        }
        // The start-of-input alternative is untouched by the class.
        for (ws in JS_WHITESPACE) {
            assertEquals(
                listOf("/sessions/abc"),
                SessionPathLinks.detectBareSessionCitations("/sessions/abc${ws}tail").map { it.display },
                "trailing ${ws.codePointNames()}",
            )
        }
    }

    @Test
    fun `full-width space and nbsp wrapped citations are the web's link decisions`() {
        // Exact sentences the web plugin linkifies (node, `remark-session-path-links`).
        assertEquals(
            listOf("/sessions/abc"),
            SessionPathLinks.detectBareSessionCitations("see\u00A0/sessions/abc\u00A0for context").map { it.display },
        )
        assertEquals(
            listOf("/sessions/abc"),
            SessionPathLinks.detectBareSessionCitations("参看\u3000/sessions/abc\u3000之后").map { it.display },
        )
        assertEquals(
            listOf("/sessions/abc"),
            SessionPathLinks.detectBareSessionCitations("前\u3000/sessions/abc").map { it.display },
        )
        // No boundary before the path (a CJK character is not whitespace): the
        // web leaves it as text, and so must this.
        assertTrue(SessionPathLinks.detectBareSessionCitations("参看/sessions/abc\u3000之后").isEmpty())
    }

    @Test
    fun `a code point outside JS whitespace still does not delimit`() {
        // U+0085 NEL is whitespace for ICU (a device's `\s`) but not for JS:
        // the web does not linkify this, and the explicit class keeps the
        // decision identical on every engine.
        assertTrue(SessionPathLinks.detectBareSessionCitations("x\u0085/sessions/abc\u0085y").isEmpty())
        assertTrue(SessionPathLinks.detectBareSessionCitations("x\u200B/sessions/abc\u200By").isEmpty())
    }

    private fun String.codePointNames(): String = buildString {
        for (c in this@codePointNames) append("U+%04X ".format(c.code))
    }.trim()

    @Test
    fun `keeps session and file-path detection disjoint on a mixed line`() {
        val text = "open /sessions/abc-def then src/a.ts"

        val citations = SessionPathLinks.detectBareSessionCitations(text)
        val files = MarkdownTransforms.detectFilePathLinks(text)

        assertEquals(1, citations.size)
        assertEquals(1, files.size)
        assertEquals("abc-def", citations.single().sessionId)
        assertEquals("src/a.ts", files.single().path)
        // Guards the Markdown.kt merge: ranges must not overlap.
        assertTrue(citations.single().range.last < files.single().range.first)
    }

    @Test
    fun `trivial text without a sessions path yields nothing`() {
        // Floor case: no 'sessions/' substring can never linkify. The stronger
        // invariant (explicit-link labels never reach the bare detector — the
        // Markdown.kt walker appends them with insideLink = true) lives in the
        // Compose module and is not exercisable from this pure-JVM suite.
        assertTrue(SessionPathLinks.detectBareSessionCitations("t").isEmpty())
    }
}
