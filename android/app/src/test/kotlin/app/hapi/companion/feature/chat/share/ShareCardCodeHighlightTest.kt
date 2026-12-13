package app.hapi.companion.feature.chat.share

import app.hapi.companion.ui.markdown.CodeColors
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P6t — a code block on the shared card: the thread's own colours and a gutter
 * of line numbers (A).
 *
 * The card used to draw every fence in one ink. It now reuses the chat
 * `CodeBlock`'s highlighter (read-only, through `CodeHighlights`), measures a
 * line through that same span set and draws it through it, and numbers the
 * source lines down a gutter the layout reserves. A block too long, too wide or
 * in a language the highlighter does not know stays exactly what it was: plain
 * mono, wrapped or clipped, inside the same height budget.
 */
class ShareCardCodeHighlightTest {

    /** Deterministic metrics, mirroring the layout suite's fake. */
    private class FakeMeasurer(
        private val charWidth: Float = 10f,
        private val boldFactor: Float = 1f,
    ) : ShareTextMeasurer {
        override fun measureText(text: String, style: ShareCardTextStyle): Float =
            text.length * charWidthFor(style)

        override fun measureRun(text: String, style: ShareCardTextStyle, inline: ShareInlineStyle): Float =
            text.length * charWidthFor(style) * if (inline.bold) 1.2f else 1f

        /** A proportional-face fake: a bold token is wider, so the wrap must see it. */
        override fun measureSpan(text: String, style: ShareCardTextStyle, span: ShareCardCodeSpan): Float =
            text.length * charWidthFor(style) * if (span.bold) boldFactor else 1f

        override fun lineHeight(style: ShareCardTextStyle): Float = when (style) {
            ShareCardTextStyle.TITLE -> 20f
            ShareCardTextStyle.META -> 12f
            ShareCardTextStyle.USER, ShareCardTextStyle.AGENT -> 14f
            ShareCardTextStyle.FOOTER -> 10f
            ShareCardTextStyle.CODE -> 16f
            ShareCardTextStyle.CODE_LABEL -> 10f
            ShareCardTextStyle.TABLE, ShareCardTextStyle.TABLE_HEADER -> 14f
        }

        private fun charWidthFor(style: ShareCardTextStyle): Float = when (style) {
            ShareCardTextStyle.CODE, ShareCardTextStyle.CODE_LABEL -> charWidth * 0.6f
            ShareCardTextStyle.TABLE, ShareCardTextStyle.TABLE_HEADER -> charWidth * 0.8f
            else -> charWidth
        }
    }

    private val colors = CodeColors(dark = ShareCardCodeStyle.DARK, text = ShareCardCodeStyle.INK)

    private fun text(body: String) = ShareTurnSegment("assistant", ShareTurnSegmentKind.TEXT, body)

    private fun layoutOf(
        segment: ShareTurnSegment,
        measurer: ShareTextMeasurer = FakeMeasurer(),
        codeWrap: Boolean = true,
        maxHeightPx: Float = ShareCardLayout.DEFAULT_MAX_HEIGHT_PX,
        metrics: ShareCardMetrics = ShareCardMetrics(width = 1080f),
    ): ShareCard = ShareCardLayout.layoutShareCard(
        title = "Session",
        metadataLabels = emptyList(),
        segments = listOf(segment),
        measurer = measurer,
        metrics = metrics,
        maxHeightPx = maxHeightPx,
        codeWrap = codeWrap,
    )

    private fun ShareCardCodeBlock.textOf(index: Int): String = lines[index]

    // ------------------------------------------------------------ colours --

    @Test
    fun aKotlinFenceCarriesTheThreadsOwnColours() {
        val block = layoutOf(text("```kotlin\nval answer = \"forty two\"\n```")).codeBlocks.single()

        assertTrue(block.language == "KOTLIN")
        assertEquals(1, block.lines.size)
        val spans = block.lineSpans.single()
        assertTrue(spans.isNotEmpty(), "the fence is highlighted, not plain")
        val byColour = spans.groupBy { it.color }
        assertTrue(
            byColour.containsKey(colors.keyword),
            "a keyword keeps the chat block's keyword ink: ${spans.map { it.color }}",
        )
        assertTrue(byColour.containsKey(colors.string), "a string literal keeps the string ink")
        // Only what differs from the plain ink is a span: the identifier stays
        // out (a bold slice may keep the plain ink — its weight is the change).
        assertTrue(spans.all { it.color != ShareCardCodeStyle.INK || it.bold })
        // Spans stay inside the line and never overlap each other.
        var cursor = 0
        for (span in spans) {
            assertTrue(span.start >= cursor, "spans are ordered and disjoint")
            assertTrue(span.end > span.start)
            assertTrue(span.end <= block.lines.single().length)
            cursor = span.end
        }
    }

    @Test
    fun theColoursComeFromTheChatBlockAndNowhereElse() {
        // Same source, same language: the exposed highlighter is the single
        // palette, so the card's spans are a slice of it.
        val code = "val answer = 42"
        val exposed = app.hapi.companion.ui.markdown.CodeHighlights
            .spans(code, "kotlin", ShareCardCodeStyle.DARK, ShareCardCodeStyle.INK)
        val block = layoutOf(text("```kotlin\n$code\n```")).codeBlocks.single()
        assertEquals(
            exposed.map { ShareCardCodeSpan(it.start, it.end, it.argb, it.bold) },
            block.lineSpans.single(),
        )
    }

    @Test
    fun plainOrUnknownLanguagesKeepEveryLineUncoloured() {
        val plain = layoutOf(text("```\nplain fence\n```")).codeBlocks.single()
        assertTrue(plain.lineSpans.flatten().isEmpty(), "no language, no colour")

        // A language the highlighter does not know stays plain on the card too (P6w made
        // YAML one it does know — `CodeHighlighterP6wTest` pins the nine that joined).
        val unknown = layoutOf(text("```mermaid\ngraph TD; A-->B\n```")).codeBlocks.single()
        assertTrue(unknown.lineSpans.flatten().isEmpty(), "the highlighter does not know mermaid")
        // All still get their gutter: the numbers are geometry, not colour.
        assertTrue(plain.gutterWidth > 0f)
        assertTrue(unknown.gutterWidth > 0f)
    }

    // ------------------------------------------------------------- gutter --

    @Test
    fun theGutterNumbersEachSourceLineOnceAndLeavesContinuationsBlank() {
        val block = layoutOf(text("```kotlin\nval a = 1\nval b = 2\n```")).codeBlocks.single()

        assertEquals(listOf("1", "2"), block.lineNumbers)
        assertTrue(block.gutterWidth > 0f, "the layout reserves the gutter")
        // The code starts past the gutter; the numbers sit before it.
        assertEquals(block.left + block.padding + block.gutterWidth, block.codeLeft)
        assertTrue(
            block.codeLeft - ShareCardCodeStyle.GUTTER_GAP <= block.left + block.padding + 3 * 6f,
            "the gutter keeps its three-digit floor",
        )
    }

    @Test
    fun aWrappedLineNumbersItsFirstPieceOnly() {
        val long = "x".repeat(400)
        val block = layoutOf(text("```kotlin\nval a = 1\n$long\n```")).codeBlocks.single()

        assertTrue(block.lines.size > 3, "the long line wraps: ${block.lines.size} lines")
        assertEquals("1", block.lineNumbers.first())
        assertEquals("2", block.lineNumbers[1])
        assertTrue(block.lineNumbers.drop(2).all { it.isEmpty() }, "a continuation carries no number")
        // Nothing was dropped: the line's first piece and its continuations
        // still add up to the source it came from.
        assertEquals(long, block.lines.drop(1).joinToString(""))
    }

    // ---------------------------------------------------- measure and draw --

    @Test
    fun everyPlacedLineFitsTheWidthTheLayoutMeasuredItAt() {
        // A proportional-face measurer: bold spans are twice as wide, so a wrap
        // that ignored the spans would overrun the box the drawing uses.
        val measurer = FakeMeasurer(boldFactor = 2f)
        val metrics = ShareCardMetrics(width = 1080f)
        val code = "fun compute() = listOf(\"alpha\", \"beta\", \"gamma\", \"delta\")"
        val block = layoutOf(text("```kotlin\n$code\n```"), measurer = measurer, metrics = metrics).codeBlocks.single()

        val inner = metrics.contentWidth - 2 * metrics.codePadding - block.gutterWidth
        block.lines.forEachIndexed { index, line ->
            val width = ShareCardCodeStyle.lineWidth(line, block.spansOf(index), measurer)
            assertTrue(width <= inner + 0.5f, "line $index measures $width over $inner: $line")
        }
        assertEquals(code, block.lines.joinToString(""))
    }

    @Test
    fun aColouredLineKeepsItsColoursThroughAWrap() {
        val code = "val aVeryLongIdentifierName = \"" + "x".repeat(300) + "\""
        val block = layoutOf(text("```kotlin\n$code\n```")).codeBlocks.single()

        assertTrue(block.lines.size > 1)
        val continuationSpans = block.lineSpans.drop(1).flatten()
        assertTrue(
            continuationSpans.isNotEmpty(),
            "the string the continuation shows keeps its string ink: ${block.lines.joinToString("|")}",
        )
        // Each line's spans address that line's own characters — that is what
        // makes one span set serve both the measurement and the drawing.
        block.lines.indices.forEach { index ->
            block.spansOf(index).forEach { span ->
                assertTrue(span.start >= 0 && span.end <= block.textOf(index).length)
            }
        }
        // Every colour still used belongs to the fence's own palette.
        val palette = setOf(colors.keyword, colors.string, colors.constant, colors.entity, colors.comment)
        assertTrue(block.lineSpans.flatten().all { it.color in palette })
    }

    // -------------------------------------------------------------- budget --

    @Test
    fun aBlockTooTallIsClippedAndOnlyTheKeptLinesColour() {
        val body = (1..200).joinToString("\n") { "val line$it = $it" }
        val card = layoutOf(text("```kotlin\n$body\n```"), maxHeightPx = 600f)
        val block = card.codeBlocks.single()

        assertTrue(card.truncated)
        assertTrue(block.lines.size < 200)
        assertEquals(block.lines.size, block.lineSpans.size, "a span list per placed line, no more")
        assertEquals(block.lines.size, block.lineNumbers.size)
        assertEquals((1..block.lines.size).map { it.toString() }, block.lineNumbers)
    }

    @Test
    fun theWholeFenceIsStillWhatTheCopyActionCarries() {
        val code = "val a = 1\nval b = 2"
        val block = layoutOf(text("```kotlin\n$code\n```")).codeBlocks.single()
        assertEquals(code, block.text, "the source, not the coloured slices")
    }

    @Test
    fun aBlockPastTheHighlightersLimitColoursItsHeadAndLeavesTheTailPlain() {
        // P6y C: highlighting is budgeted, not all-or-nothing. A block past the
        // per-segment line cap keeps colour up to the cut (whole lines, never a
        // token cut in half) and the rest is plain text — the whole block no
        // longer goes grey, and the work stays bounded.
        val body = (1..410).joinToString("\n") { "val line$it = $it" }
        val block = layoutOf(text("```kotlin\n$body\n```")).codeBlocks.single()
        assertEquals(410, block.lines.size)
        assertEquals(block.lines.size, block.lineSpans.size, "a span list per placed line, no more")
        assertTrue(block.lineSpans.take(400).any { it.isNotEmpty() }, "the head of the block is coloured")
        assertTrue(block.lineSpans.drop(400).all { it.isEmpty() }, "the tail past the budget is plain")
    }
}
