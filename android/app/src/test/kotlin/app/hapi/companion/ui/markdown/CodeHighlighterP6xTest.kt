package app.hapi.companion.ui.markdown

import app.hapi.companion.feature.chat.share.ShareCardCodeStyle
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * P6x B — the five fences that still read as one grey mass.
 *
 * PowerShell, XML, Markdown, SCSS and GraphQL are the names a fence carries
 * most often after the P6w nine. Three of them were already *resolved* —
 * `ps1`/`ps` → powershell, `md` → markdown, `gql` → graphql — but resolution
 * only renamed them onto something nothing coloured, so the alias table bought
 * the reader nothing. `knows()` is the one gate the chat block and the shared
 * card both ask, so both gain the colours together.
 *
 * As with P6w: limited rules, not grammars. What is checked is that each fence
 * comes back with the few colours a reader looks for, that nothing
 * unrecognised is mispainted, that the card draws the same spans, and that no
 * input makes a scanner throw.
 */
class CodeHighlighterP6xTest {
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

    /** The ranges drawn bold — markdown's `**…**`, which the theme renders as a weight. */
    private fun bold(code: String, language: String): List<String> =
        CodeHighlighter.highlight(code, language, colors)
            .filterIsInstance<dev.snipme.highlights.model.BoldHighlight>()
            .map { code.substring(it.location.start, it.location.end) }

    // ----------------------------------------------------------- knows() --

    @Test
    fun `the five new families are known, by every name the aliases give them`() {
        for (name in listOf(
            "powershell", "ps1", "ps",
            "xml",
            "markdown", "md",
            "scss",
            "graphql", "gql",
        )) {
            assertTrue(CodeHighlighter.knows(name), "knows($name)")
        }
        // The alias table still invents no grammar: an unknown name stays unknown.
        assertFalse(CodeHighlighter.knows("mermaid"))
        assertFalse(CodeHighlighter.knows("svelte"))
    }

    @Test
    fun `an alias is no longer a name nothing colours`() {
        // The whole point of the alias table: `ps1`, `md` and `gql` resolve onto
        // a scanner instead of onto a name with no colours behind it.
        assertEquals("powershell", CodeHighlighter.resolve("PS1"))
        assertEquals("markdown", CodeHighlighter.resolve("language-md"))
        assertEquals("graphql", CodeHighlighter.resolve("gql"))
        val code = "\$files = Get-ChildItem -Path ."
        assertTrue(spans(code, "ps1").isNotEmpty(), "a `ps1` fence must colour something")
        assertTrue(spans("# heading", "md").isNotEmpty(), "a `md` fence must colour something")
        assertTrue(spans("# note\nquery { id }", "gql").isNotEmpty(), "a `gql` fence must colour something")
    }

    // -------------------------------------------------------- PowerShell --

    @Test
    fun `powershell cmdlets, parameters, variables and comments`() {
        val code = """
            # List the files
            ${'$'}files = Get-ChildItem -Path . -Recurse
            if (${'$'}files.Count -gt 0) { Write-Host "found ${'$'}count" }
            <# a block
               comment #>
        """.trimIndent()
        val tokens = coloured(code, "powershell")
        assertEquals("comment", tokens["# List the files"])
        assertEquals("constant", tokens["\$files"])
        // The cmdlet is one word, the parameter is its argument's name.
        assertEquals("entity", tokens["Get-ChildItem"])
        assertEquals("constant", tokens["-Path"])
        assertEquals("constant", tokens["-Recurse"])
        assertEquals("keyword", tokens["if"])
        assertEquals("keyword", tokens["-gt"])
        assertEquals("string", tokens["\"found \$count\""])
        assertEquals("comment", tokens["<# a block\n   comment #>"])
    }

    @Test
    fun `powershell literals and types read as constants`() {
        val tokens = coloured("\$ok = \$true\n[int]\$n = 42\n", "powershell")
        assertEquals("constant", tokens["\$true"])
        assertEquals("constant", tokens["[int]"])
        assertEquals("constant", tokens["42"])
    }

    // --------------------------------------------------------------- XML --

    @Test
    fun `xml tags, attributes and values`() {
        val code = """
            <?xml version="1.0" encoding="utf-8"?>
            <!-- a note -->
            <session id="abc" state="active">
              <title>Hello</title>
            </session>
        """.trimIndent()
        val tokens = coloured(code, "xml")
        assertEquals("string", tokens["\"abc\""])
        assertEquals("entity", tokens["session"])
        assertEquals("constant", tokens["id"])
        assertEquals("comment", tokens["<!-- a note -->"])
        // The declaration's name is a keyword, as the html scanner reads `<!DOCTYPE`.
        assertEquals("keyword", tokens["xml"])
    }

    // ---------------------------------------------------------- Markdown --

    @Test
    fun `markdown headings, quotes, list markers, rules and inline code`() {
        val code = """
            # A heading
            > quoted
            - an item
            1. numbered
            ---
            Inline `code` and [a link](https://example.com).
        """.trimIndent()
        val tokens = coloured(code, "markdown")
        assertEquals("keyword", tokens["#"])
        assertEquals("keyword", tokens[">"])
        assertEquals("keyword", tokens["-"])
        assertEquals("constant", tokens["1."])
        assertEquals("comment", tokens["---"])
        assertEquals("string", tokens["`code`"])
        assertEquals("entity", tokens["[a link]"])
        assertEquals("string", tokens["(https://example.com)"])
    }

    @Test
    fun `markdown bold is a weight and a fenced block is left alone`() {
        val code = """
            Some **strong** words.

            ```kotlin
            # not a heading: this is a comment in the fence
            val x = 1
            ```
        """.trimIndent()
        assertEquals(listOf("**strong**"), bold(code, "markdown"))
        val tokens = coloured(code, "markdown")
        // The fence's body is the fence's language, not markdown: its `#` is not a heading.
        assertFalse(tokens.containsKey("# not a heading: this is a comment in the fence"), "tokens=$tokens")
        assertFalse(tokens.containsKey("val"), "the fence's code must keep its own colour")
        assertEquals("comment", tokens["```kotlin"])
    }

    // -------------------------------------------------------------- SCSS --

    @Test
    fun `scss variables, interpolation, parent selectors and its at-rules`() {
        val code = """
            ${'$'}gutter: 16px;
            @mixin card(${'$'}pad) { padding: ${'$'}pad; }
            .row {
              &:hover { color: #fff; }
              width: calc(#{${'$'}gutter} * 2px);
              // a line comment
            }
        """.trimIndent()
        val tokens = coloured(code, "scss")
        assertEquals("constant", tokens["\$gutter"])
        assertEquals("keyword", tokens["@mixin"])
        assertEquals("keyword", tokens["&"])
        assertEquals("constant", tokens["#fff"])
        assertEquals("comment", tokens["// a line comment"])
        assertTrue(tokens.keys.any { it.startsWith("#{") }, "the interpolation must be a span: $tokens")
    }

    @Test
    fun `a scss rule that would be a comment in css is left alone outside scss`() {
        // `url(http://…)` keeps its value in both dialects: a `//` there is not a comment.
        val scss = coloured(".a { background: url(http://x/y.png); }", "scss")
        assertFalse(scss.keys.any { it.contains("//x/y.png") }, "tokens=$scss")
        val css = coloured(".a { background: url(http://x/y.png); }", "css")
        assertFalse(css.keys.any { it.contains("//x/y.png") }, "tokens=$css")
    }

    // ----------------------------------------------------------- GraphQL --

    @Test
    fun `graphql fields, arguments, variables and types`() {
        val code = """
            # fetch a page
            query Feed(${'$'}first: Int = 10) {
              posts(first: ${'$'}first) {
                id
                title
              }
            }
            fragment Post on Post { id }
            type Post { id: ID! }
        """.trimIndent()
        val tokens = coloured(code, "graphql")
        assertEquals("comment", tokens["# fetch a page"])
        assertEquals("keyword", tokens["query"])
        assertEquals("constant", tokens["\$first"])
        assertEquals("constant", tokens["10"])
        assertEquals("entity", tokens["posts"])
        assertEquals("keyword", tokens["fragment"])
        assertEquals("keyword", tokens["on"])
        assertEquals("keyword", tokens["type"])
        assertEquals("entity", tokens["Post"])
        assertEquals("entity", tokens["ID"])
    }

    @Test
    fun `graphql block strings are one string`() {
        val code = "type Query { about: String }\n# \"\"\"\nmutation { \"\"\"a block\"\"\" }\n"
        val tokens = coloured(code, "graphql")
        assertEquals("string", tokens["\"\"\"a block\"\"\""])
    }

    // ------------------------------------------------- shared card parity --

    @Test
    fun `the shared card draws the same spans, because knows() gates both`() {
        val cases = mapOf(
            "powershell" to "\$files = Get-ChildItem -Path .",
            "xml" to "<id>abc</id>",
            "markdown" to "# A heading",
            "scss" to "\$gutter: 16px;",
            "graphql" to "query { id }",
        )
        for ((language, code) in cases) {
            val card = ShareCardCodeStyle.spansOf(code.split("\n"), language)
            assertTrue(card.any { it.isNotEmpty() }, "the card must colour a $language fence: $card")
            assertTrue(spans(code, language).isNotEmpty(), "$language in the thread")
        }
        // One list of spans behind both: the card's first span carries the entity ink a key gets.
        assertEquals(colors.entity, ShareCardCodeStyle.spansOf(listOf("<session>"), "xml").first().first().color)
    }

    @Test
    fun `an unknown language still draws nothing on the card`() {
        assertTrue(ShareCardCodeStyle.spansOf(listOf("# hello"), "mermaid").all { it.isEmpty() })
    }

    // -------------------------------------------------- nothing may throw --

    @Test
    fun `odd and truncated input yields spans, never an exception`() {
        val languages = listOf("powershell", "xml", "markdown", "scss", "graphql", "ps1", "md", "gql")
        val samples = listOf(
            "", "\n", "\"", "'", "`", "```", "~~~", "<", ">", "&", "{", "}", "#", "#{", "\$", "\${", "<#",
            "@", "\\", "\u0000", "-", "--", "**", "[]()", "a".repeat(5000),
        )
        for (language in languages) {
            for (code in samples) {
                CodeHighlighter.highlight(code, language, colors)
            }
        }
        // A pathological one-liner is still fine: an unterminated fence, an unclosed comment, a quote to the end.
        CodeHighlighter.highlight("```" + "x".repeat(20_000), "markdown", colors)
        CodeHighlighter.highlight("<#" + "x".repeat(20_000), "powershell", colors)
        CodeHighlighter.highlight("\"\"\"" + "x".repeat(20_000), "graphql", colors)
        assertTrue(true)
    }
}
