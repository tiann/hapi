package app.hapi.companion.ui.markdown

import app.hapi.companion.feature.chat.share.ShareCardCodeStyle
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P6w D — the config and markup families the highlighter used to leave grey.
 *
 * Shiki knows YAML, SQL, HTML, CSS, TOML, INI, diffs, Dockerfile and Makefile;
 * `CodeBlock` coloured shell, JSON and the library's C-like languages and
 * nothing else, so those nine read as one plain mass — which is what told a
 * reader "this block has no colours". What is added is **limited rules, not
 * grammars**: a comment, a key or a tag or a property, a quoted string, a
 * number or a literal and each family's own keywords. Token-for-token equality
 * with shiki is not the claim (and is not tested here); the claim is that a
 * config, a query, a diff and a Makefile each come back with the few colours a
 * reader looks for, that nothing unrecognised is mispainted, and that the shared
 * card draws the very same spans — `knows()` gates both.
 */
class CodeHighlighterP6wTest {
    private val colors = CodeColors(dark = false, text = 0xFF111827.toInt())

    private val names = mapOf(
        colors.keyword to "keyword", colors.string to "string", colors.constant to "constant",
        colors.comment to "comment", colors.entity to "entity", colors.text to "text",
    )

    /** Each coloured token with the name of what it is, in text order. */
    private fun spans(code: String, language: String): List<Pair<String, String>> =
        CodeHighlighter.highlight(code, language, colors)
            .filterIsInstance<dev.snipme.highlights.model.ColorHighlight>()
            .map { code.substring(it.location.start, it.location.end) to names.getValue(it.rgb) }

    private fun coloured(code: String, language: String): Map<String, String> = spans(code, language).toMap()

    // ----------------------------------------------------------- knows() --

    @Test
    fun `the nine families are known, by every name the aliases give them`() {
        for (name in listOf("yaml", "yml", "sql", "pgsql", "mysql", "html", "htm", "css", "toml", "ini",
            "properties", "diff", "docker", "dockerfile", "make", "makefile")) {
            assertTrue(CodeHighlighter.knows(name), "knows($name)")
        }
        // Still not a language this colours: the alias table does not invent grammars.
        assertTrue(!CodeHighlighter.knows("mermaid"))
        assertTrue(!CodeHighlighter.knows(""))
        assertEquals(null, CodeHighlighter.resolve("text"))
    }

    // -------------------------------------------------------------- YAML --

    @Test
    fun `yaml keys, strings, literals and comments`() {
        val code = """
            # what this is
            name: "hapi"
            port: 8080
            debug: true
            list:
              - a
        """.trimIndent()
        val tokens = coloured(code, "yaml")
        assertEquals("entity", tokens["name"])
        assertEquals("string", tokens["\"hapi\""])
        assertEquals("constant", tokens["8080"])
        assertEquals("constant", tokens["true"])
        assertEquals("comment", tokens["# what this is"])
        assertEquals("entity", tokens["list"])
    }

    @Test
    fun `a yaml document mark is a keyword`() {
        assertEquals("keyword", coloured("---\nname: x\n", "yaml")["---"])
    }

    @Test
    fun `a hash inside a value is not a comment`() {
        val tokens = coloured("tag: a#b\n", "yaml")
        assertTrue("#b" !in tokens, "tokens=$tokens")
    }

    // --------------------------------------------------------------- SQL --

    @Test
    fun `sql keywords are read without case, and strings and comments with it`() {
        val code = "SELECT id, name FROM users WHERE name = 'a b' -- the row\n"
        val tokens = coloured(code, "sql")
        assertEquals("keyword", tokens["SELECT"])
        assertEquals("keyword", tokens["FROM"])
        assertEquals("keyword", tokens["WHERE"])
        assertEquals("string", tokens["'a b'"])
        assertEquals("comment", tokens["-- the row"])
    }

    @Test
    fun `a sql call is an entity and a block comment is a comment`() {
        val tokens = coloured("/* meta */\nselect count(*) from t;\n", "sql")
        assertEquals("comment", tokens["/* meta */"])
        assertEquals("entity", tokens["count"])
        assertEquals("keyword", tokens["select"])
    }

    // -------------------------------------------------------------- HTML --

    @Test
    fun `html tags, attributes and their values`() {
        val code = """<a class="link" href='/x'>go</a><!-- note -->"""
        val tokens = coloured(code, "html")
        assertEquals("entity", tokens["a"])
        assertEquals("constant", tokens["class"])
        assertEquals("string", tokens["\"link\""])
        assertEquals("constant", tokens["href"])
        assertEquals("string", tokens["'/x'"])
        assertEquals("comment", tokens["<!-- note -->"])
    }

    @Test
    fun `a doctype reads as a keyword`() {
        assertEquals("keyword", coloured("<!DOCTYPE html>\n", "html")["DOCTYPE"])
    }

    // --------------------------------------------------------------- CSS --

    @Test
    fun `css selectors, properties and lengths`() {
        val code = "a.card {\n  color: #fff;\n  margin: 12px;\n}\n"
        val tokens = coloured(code, "css")
        assertEquals("entity", tokens["a"])
        assertEquals("entity", tokens["card"])
        assertEquals("constant", tokens["color"])
        assertEquals("constant", tokens["#fff"])
        assertEquals("constant", tokens["margin"])
        assertEquals("constant", tokens["12px"])
    }

    @Test
    fun `an at-rule is a keyword and a comment is a comment`() {
        val tokens = coloured("@media screen { /* x */ }\n", "css")
        assertEquals("keyword", tokens["@media"])
        assertEquals("comment", tokens["/* x */"])
    }

    // --------------------------------------------------------- TOML / INI --

    @Test
    fun `toml sections, keys and literals`() {
        val code = "[server]\nport = 8080\nname = \"hapi\"\non = true\n"
        val tokens = coloured(code, "toml")
        assertEquals("entity", tokens["[server]"])
        assertEquals("entity", tokens["port"])
        assertEquals("constant", tokens["8080"])
        assertEquals("string", tokens["\"hapi\""])
        assertEquals("constant", tokens["true"])
    }

    @Test
    fun `ini sections, keys and its own comment mark`() {
        val code = "; a note\n[db]\nhost = localhost\n"
        val tokens = coloured(code, "ini")
        assertEquals("comment", tokens["; a note"])
        assertEquals("entity", tokens["[db]"])
        assertEquals("entity", tokens["host"])
    }

    @Test
    fun `a properties fence is an ini fence`() {
        assertEquals(CodeHighlighter.resolve("properties"), CodeHighlighter.resolve("ini"))
        assertTrue(CodeHighlighter.knows("properties"))
    }

    // -------------------------------------------------------------- diff --

    @Test
    fun `a diff says what was added, what was removed and where the hunk is`() {
        val code = """
            diff --git a/x b/x
            --- a/x
            +++ b/x
            @@ -1 +1 @@
            -old
            +new
             context
        """.trimIndent()
        val tokens = spans(code, "diff").toMap()
        assertEquals("entity", tokens["+++ b/x"])
        assertEquals("entity", tokens["--- a/x"])
        assertEquals("keyword", tokens["@@ -1 +1 @@"])
        assertEquals("string", tokens["+new"])
        assertEquals("keyword", tokens["-old"])
        assertEquals("comment", tokens["diff --git a/x b/x"])
        // A context line is nobody's change: it keeps the text's own colour.
        assertTrue(" context" !in tokens, "tokens=$tokens")
    }

    // --------------------------------------------------------- Dockerfile --

    @Test
    fun `a dockerfile's instructions, flags and arguments`() {
        val code = "FROM node:20 AS build\nRUN npm ci --silent\n# a note\n"
        val tokens = coloured(code, "dockerfile")
        assertEquals("keyword", tokens["FROM"])
        assertEquals("keyword", tokens["RUN"])
        assertEquals("constant", tokens["--silent"])
        assertEquals("comment", tokens["# a note"])
    }

    // ---------------------------------------------------------- Makefile --

    @Test
    fun `a makefile's targets, variables and assignments`() {
        val code = "CC := clang\nall: $(OBJS)\n\tcc -o app $(OBJS)\n# a note\n"
        val tokens = coloured(code, "makefile")
        assertEquals("keyword", tokens[":="])
        assertEquals("constant", tokens["$(OBJS)"])
        assertEquals("entity", tokens["all"])
        assertEquals("comment", tokens["# a note"])
        // A recipe line is shell, and stays the text's own colour here.
        assertTrue("cc" !in tokens, "tokens=$tokens")
    }

    // ------------------------------------------------- shared card parity --

    @Test
    fun `the shared card draws the same spans, because knows() gates both`() {
        val code = "name: \"hapi\"\nport: 8080\n"
        val cardSpans = ShareCardCodeStyle.spansOf(code.split("\n"), "yaml")
        assertTrue(cardSpans.any { it.isNotEmpty() }, "card spans=$cardSpans")
        val chat = spans(code, "yaml")
        assertEquals("entity", chat.toMap()["name"])
        assertEquals("constant", chat.toMap()["8080"])
        // The two read from one list of spans: the card's first line carries the key's ink.
        assertEquals(colors.entity, cardSpans.first().first().color)
    }

    @Test
    fun `an unknown language draws nothing on the card either`() {
        assertTrue(ShareCardCodeStyle.spansOf(listOf("a: 1"), "mermaid").all { it.isEmpty() })
    }

    // -------------------------------------------------- nothing may throw --

    @Test
    fun `odd and truncated input yields spans, never an exception`() {
        for (language in listOf("yaml", "sql", "html", "css", "toml", "ini", "diff", "dockerfile", "makefile")) {
            for (code in listOf("", "\n", "\"", "'", "`", "<", "&", "{", "$(", "@", "\\", "\u0000", "a".repeat(5000))) {
                CodeHighlighter.highlight(code, language, colors)
            }
        }
        // A pathological one-liner (an unterminated quote across a whole line) is still fine.
        CodeHighlighter.highlight("key: \"" + "x".repeat(20_000), "yaml", colors)
        assertTrue(true)
    }
}
