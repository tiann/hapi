package app.hapi.companion.feature.chat.share

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * P6r — the card's content layer: markdown in, styled runs and blocks out.
 *
 * The share card used to print the agent's source (`**bold**`, ``` fences…).
 * It now carries what the thread shows: emphasis as run styling (A), fences
 * and CLI output as code blocks (B), GFM tables as tables (C), and media as
 * pictures (D). Everything here is plain Kotlin over the very parser the
 * transcript renders with (`MarkdownTransforms.parse`).
 */
class ShareCardContentTest {

    private fun proseRuns(blocks: List<ShareContentBlock>): List<ShareInlineRun> =
        blocks.filterIsInstance<ShareContentBlock.Prose>().flatMap { it.runs }

    private fun onlyProse(markdown: String): List<ShareInlineRun> {
        val blocks = ShareCardMarkdown.parse(markdown)
        assertEquals(1, blocks.size, "expected exactly one paragraph in <$markdown>")
        return (blocks.single() as ShareContentBlock.Prose).runs
    }

    // ------------------------------------------------- emphasis → runs (A) --

    @Test
    fun boldItalicStrikeCodeAndLinksBecomeRuns() {
        val runs = onlyProse("plain **bold** *ital* ~~gone~~ `snippet` [label](https://example.dev)")

        assertEquals(
            listOf("plain ", "bold", " ", "ital", " ", "gone", " ", "snippet", " ", "label"),
            runs.map { it.text },
        )
        assertEquals(listOf(false, true, false, false, false, false, false, false, false, false), runs.map { it.inline.bold })
        assertEquals(listOf(false, false, false, true, false, false, false, false, false, false), runs.map { it.inline.italic })
        assertEquals(listOf(false, false, false, false, false, true, false, false, false, false), runs.map { it.inline.strike })
        assertEquals(listOf(false, false, false, false, false, false, false, true, false, false), runs.map { it.inline.code })
        assertEquals(listOf(false, false, false, false, false, false, false, false, false, true), runs.map { it.inline.link })
    }

    @Test
    fun nestedEmphasisKeepsBothFlags() {
        val runs = onlyProse("**bold *and italic***")
        assertTrue(runs.all { it.inline.bold }, "a strong emphasis holds its inner emphasis")
        assertTrue(runs.any { it.inline.italic })
    }

    @Test
    fun markdownSourceNeverReachesTheCard() {
        val runs = onlyProse("use **this** and `that` — [docs](https://example.dev)")
        val text = runs.joinToString("") { it.text }
        listOf("**", "`", "](", "~~").forEach { marker ->
            assertFalse(text.contains(marker), "the card text still carries $marker: $text")
        }
    }

    @Test
    fun softBreaksSurviveAsLineBreaks() {
        val runs = onlyProse("first line\nsecond line")
        assertEquals("first line\nsecond line", runs.joinToString("") { it.text })
    }

    @Test
    fun headingWordsAreBold() {
        val runs = onlyProse("## Release notes")
        assertEquals("Release notes", runs.joinToString("") { it.text })
        assertTrue(runs.all { it.inline.bold })
    }

    @Test
    fun listItemsKeepTheirMarkers() {
        val blocks = ShareCardMarkdown.parse("- one\n- two")
        val texts = blocks.filterIsInstance<ShareContentBlock.Prose>().map { block ->
            block.runs.joinToString("") { it.text }
        }
        assertEquals(listOf("• one", "• two"), texts)
    }

    // ------------------------------------------------- fences → code (B) --

    @Test
    fun aFenceBecomesACodeBlockWithItsLanguage() {
        val blocks = ShareCardMarkdown.parse(
            """
            Here is how:

            ```kotlin
            fun main() {
                println("hi")
            }
            ```
            """.trimIndent(),
        )
        assertEquals(2, blocks.size)
        assertTrue(blocks[0] is ShareContentBlock.Prose)
        val code = blocks[1] as ShareContentBlock.Code
        assertEquals("kotlin", code.language)
        // The body keeps its indentation and never its fence.
        assertEquals("fun main() {\n    println(\"hi\")\n}", code.text)
        assertFalse(code.text.contains("```"))
    }

    @Test
    fun anUnlabelledFenceHasNoLanguage() {
        val code = ShareCardMarkdown.parse("```\n$ ls -la\n```").single() as ShareContentBlock.Code
        assertEquals(null, code.language)
        assertEquals("$ ls -la", code.text)
    }

    @Test
    fun cliOutputIsACodeBlockWithoutMarkdownParsing() {
        val segment = ShareTurnSegment("assistant", ShareTurnSegmentKind.CODE, "a **not bold** line\r\n$ done")
        val block = ShareCardMarkdown.blocksFor(segment).single() as ShareContentBlock.Code
        assertEquals(null, block.language)
        // B: CLI output is drawn verbatim — no emphasis, no fence.
        assertEquals("a **not bold** line\r\n$ done", block.text)
    }

    // ------------------------------------------------- tables → grid (C) --

    @Test
    fun aGfmTableKeepsItsHeaderAndCells() {
        val blocks = ShareCardMarkdown.parse(
            """
            | name | status |
            | --- | --- |
            | alpha | **ok** |
            | beta | slow |
            """.trimIndent(),
        )
        val table = blocks.single() as ShareContentBlock.Table
        assertEquals(listOf("name", "status"), table.header.map { cell -> cell.joinToString("") { it.text } })
        assertEquals(2, table.rows.size)
        assertEquals(listOf("alpha", "ok"), table.rows[0].map { cell -> cell.joinToString("") { it.text } })
        assertTrue(table.rows[0][1].single().inline.bold, "cell emphasis survives")
        assertEquals(listOf("beta", "slow"), table.rows[1].map { cell -> cell.joinToString("") { it.text } })
    }

    @Test
    fun aStreamingTruncatedTableIsRepairedBeforeParsing() {
        // The header has three columns, the delimiter row only two: the
        // parser's repair pads it, so the card still gets a table.
        val table = ShareCardMarkdown.parse(
            """
            | a | b | c |
            | --- | --- |
            | 1 | 2 | 3 |
            """.trimIndent(),
        ).single() as ShareContentBlock.Table
        assertEquals(3, table.header.size)
        assertEquals(listOf("1", "2", "3"), table.rows.single().map { it.joinToString("") { run -> run.text } })
    }

    // ------------------------------------------------- media → picture (D) --

    @Test
    fun aGeneratedPictureSegmentCarriesItsBytesKey() {
        val segment = ShareTurnSegment(
            role = "assistant",
            kind = ShareTurnSegmentKind.IMAGE,
            text = "drawing.png",
            media = ShareMediaRef.Generated("img-1", "drawing.png", "image/png"),
        )
        val picture = ShareCardMarkdown.blocksFor(segment).single() as ShareContentBlock.Picture
        assertEquals("generated:img-1", picture.key)
        assertEquals("drawing.png", picture.fallbackLabel)
    }

    @Test
    fun blankMarkdownProducesNoBlocks() {
        assertTrue(ShareCardMarkdown.parse("   \n\n ").isEmpty())
        // A thematic rule alone has no line on the card.
        assertTrue(ShareCardMarkdown.parse("---").isEmpty())
    }

    @Test
    fun inlineMathKeepsItsSourceInACodeRun() {
        // `\(…\)` is the supported inline-math form (single dollars are off).
        val runs = proseRuns(ShareCardMarkdown.parse("area is \\(x^2\\)"))
        assertTrue(runs.any { it.text == "x^2" && it.inline.code }, "math reaches the card as a code run")
    }
}
