package app.hapi.protocol.markdown

import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableHead
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.Node
import org.commonmark.node.Paragraph
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue

class MarkdownTransformsTest {

    // ── repairTables (remark-repair-tables parity) ───────────────────────────

    @Test
    fun `pads a separator row truncated by streaming`() {
        val source = "| A | B | C |\n| --- | --- |\n| 1 | 2 | 3 |"

        val repaired = MarkdownTransforms.repairTables(source)

        assertEquals("| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |", repaired)
    }

    @Test
    fun `preserves alignment hints in existing separator cells`() {
        val source = "| A | B | C |\n|:--|--:|"

        val repaired = MarkdownTransforms.repairTables(source)

        assertEquals("| A | B | C |\n|:--|--:| --- |", repaired)
    }

    @Test
    fun `repairs a separator truncated to a single cell`() {
        val source = "| Name | Type | Default |\n| --- |"

        val repaired = MarkdownTransforms.repairTables(source)

        assertEquals("| Name | Type | Default |\n| --- | --- | --- |", repaired)
    }

    @Test
    fun `leaves headers without a leading pipe alone`() {
        val source = "A | B | C\n| --- | --- |"

        assertSame(source, MarkdownTransforms.repairTables(source))
    }

    @Test
    fun `never touches table-like lines inside fenced code`() {
        val source = "```\n| A | B | C |\n| --- |\n```"

        assertSame(source, MarkdownTransforms.repairTables(source))
    }

    @Test
    fun `a shorter fence does not close a longer opener`() {
        // GFM 4.5: the closer must be at least as long as the opener, so the
        // inner ``` keeps the ```` fence open and the table stays untouched.
        val source = "````\n```\n| A | B |\n| --- |\n````"

        assertSame(source, MarkdownTransforms.repairTables(source))
    }

    @Test
    fun `pipes inside code spans do not count as cells`() {
        val source = "| `a|b` | c |\n| --- |"

        assertEquals("| `a|b` | c |\n| --- | --- |", MarkdownTransforms.repairTables(source))
    }

    @Test
    fun `escaped pipes do not count as cells`() {
        val source = "| a \\| b | c |\n| --- |"

        assertEquals("| a \\| b | c |\n| --- | --- |", MarkdownTransforms.repairTables(source))
    }

    @Test
    fun `keeps indentation when replacing the separator`() {
        val source = "  | A | B |\n  | --- |"

        assertEquals("  | A | B |\n  | --- | --- |", MarkdownTransforms.repairTables(source))
    }

    @Test
    fun `returns the same instance when nothing needs repair`() {
        val source = "| A | B |\n| --- | --- |\n| 1 | 2 |"

        assertSame(source, MarkdownTransforms.repairTables(source))
    }

    // ── Parser configuration (disableIndentedCode + extensions) ──────────────

    @Test
    fun `indented code blocks are disabled`() {
        val doc = MarkdownTransforms.parse("intro\n\n    1. indented list continuation")

        assertTrue(collect(doc).none { it is IndentedCodeBlock })
    }

    @Test
    fun `fenced code blocks still parse`() {
        val doc = MarkdownTransforms.parse("```kotlin\nval x = 1\n```")

        val fence = collect(doc).filterIsInstance<FencedCodeBlock>().single()
        assertEquals("kotlin", fence.info)
        assertEquals("val x = 1\n", fence.literal)
    }

    @Test
    fun `double tilde strikes through but single tilde stays literal`() {
        val doc = MarkdownTransforms.parse("a ~~gone~~ and user@host:~\$ stays")

        val nodes = collect(doc)
        assertEquals(1, nodes.count { it is Strikethrough })
        val text = nodes.filterIsInstance<Text>().joinToString("") { it.literal }
        assertTrue(text.contains("user@host:~\$ stays"))
    }

    @Test
    fun `broken table parses into a full-width table after repair`() {
        val doc = MarkdownTransforms.parse("| A | B | C |\n| --- |\n| 1 | 2 | 3 |")

        val nodes = collect(doc)
        assertEquals(1, nodes.count { it is TableBlock })
        val head = nodes.filterIsInstance<TableHead>().single()
        assertEquals(3, collect(head).count { it is TableCell })
    }

    @Test
    fun `bare urls autolink`() {
        val doc = MarkdownTransforms.parse("see https://example.com/docs now")

        val link = collect(doc).filterIsInstance<Link>().single()
        assertEquals("https://example.com/docs", link.destination)
    }

    @Test
    fun `four-space indent inside prose stays a paragraph`() {
        val doc = MarkdownTransforms.parse("    plain indented prose")

        assertTrue(doc.firstChild is Paragraph)
    }

    // ── stripCjkAutolinkArtifacts ────────────────────────────────────────────

    @Test
    fun `strips trailing cjk comma from an autolinked url`() {
        val split = MarkdownTransforms.stripCjkAutolinkArtifacts("https://example.com/a，")

        assertEquals("https://example.com/a", split.url)
        assertEquals("，", split.trailing)
    }

    @Test
    fun `strips sentence-ender plus closing bracket`() {
        val split = MarkdownTransforms.stripCjkAutolinkArtifacts("https://example.com/a。）")

        assertEquals("https://example.com/a", split.url)
        assertEquals("。）", split.trailing)
    }

    @Test
    fun `plain ascii urls come back unchanged`() {
        val split = MarkdownTransforms.stripCjkAutolinkArtifacts("https://example.com/path")

        assertEquals("https://example.com/path", split.url)
        assertEquals("", split.trailing)
    }

    @Test
    fun `a closing bracket alone is not stripped`() {
        // Brackets are valid URL characters; they only come off behind a
        // sentence-ending punctuation mark, mirroring the web regex.
        val split = MarkdownTransforms.stripCjkAutolinkArtifacts("https://example.com/a）")

        assertEquals("https://example.com/a）", split.url)
        assertEquals("", split.trailing)
    }

    // ── CJK-friendly emphasis (remark-cjk-friendly parity, P7a) ──────────────

    /**
     * The web's own six (`web/src/components/assistant-ui/markdown-text.test.ts`,
     * describe "CJK emphasis flanking"): a `**` run that punctuation closes and
     * a CJK letter follows. CommonMark refuses to close these — the run is
     * preceded by punctuation and followed by a letter — so the asterisks used
     * to reach the reader literally. All sentences are synthetic.
     */
    @Test
    fun `emphasis closes before CJK particles that follow punctuation`() {
        val cases = listOf(
            // Korean particle after a closing parenthesis
            "**속도 제한(시속 30km)**은 지켜야 합니다" to "속도 제한(시속 30km)",
            // Korean particle after a closing double quote
            "**\"먼저 확인하세요\"**를 누르세요" to "\"먼저 확인하세요\"",
            // Korean particle after a closing single quote
            "**'조용히 진행하세요'**해 주세요" to "'조용히 진행하세요'",
            // Korean particle right after sentence-ending punctuation
            "**먼저 저장하세요.**그 다음에 실행하세요" to "먼저 저장하세요.",
            // Chinese particle after a full-width quote
            "**“示例”**的说明如下" to "“示例”",
            // Japanese particle after a corner bracket
            "**「注意事項」**を読んでください" to "「注意事項」",
        )
        for ((source, inner) in cases) {
            val document = MarkdownTransforms.parse(source)
            val strong = collect(document).filterIsInstance<StrongEmphasis>().single()
            assertEquals(inner, textOf(strong), source)
            assertEquals(
                source.replace("**$inner**", "<strong>$inner</strong>"),
                renderInline(document),
                source,
            )
            assertNoSentinel(source, document)
        }
    }

    /**
     * The web's five counter-examples: Latin and intraword markdown, which the
     * plugin must leave byte-identical — it only ever touches runs adjacent to
     * CJK text.
     */
    @Test
    fun `latin and intraword emphasis render unchanged`() {
        val cases = listOf(
            "plain **english emphasis** text" to "plain <strong>english emphasis</strong> text",
            "foo**bar**baz" to "foo<strong>bar</strong>baz",
            "**a**b" to "<strong>a</strong>b",
            "snake_case_name" to "snake_case_name",
            "2*3*4" to "2<em>3</em>4",
        )
        for ((source, expected) in cases) {
            assertEquals(expected, renderInline(MarkdownTransforms.parse(source)), source)
            assertSame(source, MarkdownTransforms.repairCjkEmphasis(source), source)
        }
    }

    @Test
    fun `an opener that a CJK punctuation follows is repaired too`() {
        // The mirror of the six above: mid-sentence, a run followed by CJK
        // punctuation is not left-flanking under CommonMark either.
        val cases = listOf(
            "説明**「注意」**です" to "説明<strong>「注意」</strong>です",
            "示例**“注意”**说明" to "示例<strong>“注意”</strong>说明",
            "あ**「注意」**い" to "あ<strong>「注意」</strong>い",
            // Intraword underscore stays literal: the `_` rule is untouched.
            "_斜体_中文" to "_斜体_中文",
        )
        for ((source, expected) in cases) {
            assertEquals(expected, renderInline(MarkdownTransforms.parse(source)), source)
            assertNoSentinel(source, MarkdownTransforms.parse(source))
        }
    }

    @Test
    fun `code spans and link destinations keep their own text`() {
        // The repair inserts an entity; a code span and a link destination are
        // the two literals a parser never resolves one in, so both would show
        // it verbatim if the strip did not reach them. The run inside the code
        // span is the one that fires: punctuation before it, CJK letter after.
        assertEquals("<code>(**은</code>", renderInline(MarkdownTransforms.parse("`(**은`")))
        assertEquals("<code>(**은</code>", renderInline(MarkdownTransforms.parse("``(**은``")))
        assertEquals("[a](b!(**은)", renderInline(MarkdownTransforms.parse("[a](b!(**은)")))
        assertEquals("<code>**code**</code>은 그대로", renderInline(MarkdownTransforms.parse("`**code**`은 그대로")))
        assertEquals(
            "<a href=\"https://example.com\">文档</a><strong>은</strong> 링크",
            renderInline(MarkdownTransforms.parse("[文档](https://example.com)**은** 링크")),
        )
    }

    /**
     * P7b: a run of three or more asterisks keeps its own stars. `***x***` is
     * strong inside emphasis, and a sentinel placed *inside* the pair re-flanks
     * the runs it holds: CommonMark then spends the opener and the closer
     * apart and a literal `**` is left in the text. Nothing a sentinel could do
     * inside the pair is worth that — the pair's own outer faces are still
     * repaired, which is what keeps `***「注意」***を` closing.
     */
    @Test
    fun `a three-star span keeps its own stars intact`() {
        val cases = listOf(
            // An emphasis run inside the strong-emphasis pair: the inner `*注*`
            // needs no help, and a sentinel there used to break the outer pair.
            "***「*注*」***的" to "<em><strong>「<em>注</em>」</strong></em>的",
            "***“*注*”***を読む" to "<em><strong>“<em>注</em>”</strong></em>を読む",
            "文字***「*注*」***，然后" to "文字<em><strong>「<em>注</em>」</strong></em>，然后",
            // Four asterisks: two strong runs, same rule.
            "****「*注*」****" to "<strong><strong>「<em>注</em>」</strong></strong>",
            // A strong run inside the pair.
            "***「**粗**」***" to "<em><strong>「<strong>粗</strong>」</strong></em>",
        )
        for ((source, expected) in cases) {
            val document = MarkdownTransforms.parse(source)
            assertEquals(expected, renderInline(document), source)
            // No stray asterisk survived: the pair stands whole.
            assertTrue(!textOf(document).contains('*'), "$source left a star in the text: ${textOf(document)}")
            assertNoSentinel(source, document)
            // Whatever the repair still does, it is outside the pair: the
            // asterisks it inserts next to are never strictly between the
            // opener and the closer.
            val repaired = MarkdownTransforms.repairCjkEmphasis(source)
            val firstStar = repaired.indexOf("***")
            val lastStar = repaired.lastIndexOf("***")
            val insideSpan = repaired.substring(firstStar + 3, lastStar)
            assertTrue(
                !insideSpan.contains("InvisibleComma"),
                "$source: no sentinel inside the pair: $repaired",
            )
        }
    }

    /** The outer faces are untouched by that rule: P7a's closing still happens. */
    @Test
    fun `the pair's own faces are still repaired`() {
        val cases = listOf(
            "***「注意」***を読む" to "<em><strong>「注意」</strong></em>を読む",
            "説明***「注意」***です" to "説明<em><strong>「注意」</strong></em>です",
            "文字***「注意」***之后" to "文字<em><strong>「注意」</strong></em>之后",
        )
        for ((source, expected) in cases) {
            val document = MarkdownTransforms.parse(source)
            assertEquals(expected, renderInline(document), source)
            assertNoSentinel(source, document)
        }
        // A half-streamed pair has no closer to protect and nothing to repair
        // inside it yet: the growing message does not flicker.
        assertSame("***「注", MarkdownTransforms.repairCjkEmphasis("***「注"))
    }

    @Test
    fun `a source with nothing to repair is returned as the same instance`() {
        val sources = listOf(
            "",
            "plain text",
            "**a**b",
            "| A | B |\n| --- | --- |",
            // Half-streamed sentences: a lone opener and a lone closer both
            // already behave, so a growing document does not flicker.
            "**“示例”",
            "示例**",
            // A run that CommonMark already closes before CJK text.
            "**注意**です",
        )
        for (source in sources) {
            assertSame(source, MarkdownTransforms.repairCjkEmphasis(source), source)
        }
    }

    /** No sentinel or entity may survive the parse: the rendered text is the source text. */
    private fun assertNoSentinel(source: String, document: Node) {
        val text = textOf(document)
        assertTrue(text.none { it == '\u2063' }, "$source kept the sentinel: $text")
        assertTrue(!text.contains("InvisibleComma"), "$source kept the entity: $text")
    }

    /** The document's own text, emphasis markers and all removed. */
    private fun textOf(node: Node): String = collect(node).filterIsInstance<Text>()
        .joinToString("") { it.literal }

    /** Canonical inline form: text, `code`, `<strong>`, `<em>`, links. */
    private fun renderInline(node: Node): String {
        val out = StringBuilder()
        fun walk(n: Node) {
            when (n) {
                is Text -> out.append(n.literal)
                is Code -> out.append("<code>").append(n.literal).append("</code>")
                is StrongEmphasis -> out.append("<strong>").also { children(n, ::walk) }.append("</strong>")
                is Emphasis -> out.append("<em>").also { children(n, ::walk) }.append("</em>")
                is Link -> out.append("<a href=\"").append(n.destination).append("\">")
                    .also { children(n, ::walk) }.append("</a>")
                else -> children(n, ::walk)
            }
        }
        walk(node)
        return out.toString()
    }

    private fun children(node: Node, walk: (Node) -> Unit) {
        var child = node.firstChild
        while (child != null) {
            walk(child)
            child = child.next
        }
    }

    private fun collect(root: Node): List<Node> {
        val out = mutableListOf<Node>()
        fun walk(node: Node) {
            out += node
            var child = node.firstChild
            while (child != null) {
                walk(child)
                child = child.next
            }
        }
        walk(root)
        return out
    }
}
