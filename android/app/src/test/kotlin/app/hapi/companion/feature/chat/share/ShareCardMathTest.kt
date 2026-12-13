package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6s — math on the shared card (A).
 *
 * The card used to print a display formula as a `math` code block and an
 * inline one as a code chip. Both are now recognised, keyed, rendered
 * off-screen into the same bitmap map the pictures travel in, and placed by
 * the same layout — with the LaTeX source as the fallback when the renderer
 * gives nothing back, which is the half that must never break a card.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ShareCardMathTest {

    /** Deterministic metrics, mirroring the layout suite's fake. */
    private class FakeMeasurer(private val charWidth: Float = 10f) : ShareTextMeasurer {
        override fun measureText(text: String, style: ShareCardTextStyle): Float =
            text.length * charWidthFor(style)

        override fun measureRun(text: String, style: ShareCardTextStyle, inline: ShareInlineStyle): Float =
            text.length * charWidthFor(style) * if (inline.bold) 1.2f else 1f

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

    private fun text(body: String) = ShareTurnSegment("assistant", ShareTurnSegmentKind.TEXT, body)

    private fun layoutOf(
        segments: List<ShareTurnSegment>,
        imageSizes: Map<String, ShareImageSize> = emptyMap(),
    ): ShareCard = ShareCardLayout.layoutShareCard(
        title = "Session",
        metadataLabels = emptyList(),
        segments = segments,
        measurer = FakeMeasurer(),
        imageSizes = imageSizes,
    )

    private fun bitmap(width: Int, height: Int): Bitmap =
        Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)

    // ------------------------------------------------------- recognition --

    @Test
    fun displayMathBecomesItsOwnBlockWithAStableKey() {
        val blocks = ShareCardMarkdown.parse("$$\na^2 + b^2 = c^2\n$$")
        val math = blocks.filterIsInstance<ShareContentBlock.Math>().single()
        assertEquals("a^2 + b^2 = c^2", math.latex)
        assertEquals(ShareCardMath.keyFor("a^2 + b^2 = c^2", display = true), math.key)
        // The key is a pure function of the source: the same formula asked twice
        // is the same bitmap.
        assertEquals(math.key, ShareCardMath.keyFor("  a^2 + b^2 = c^2  ", display = true))
        assertTrue(math.key.startsWith(ShareCardMath.KEY_PREFIX))
    }

    @Test
    fun inlineMathKeepsItsSourceAndCarriesAKey() {
        val blocks = ShareCardMarkdown.parse("area is \\(x^2\\)")
        val runs = blocks.filterIsInstance<ShareContentBlock.Prose>().flatMap { it.runs }
        val math = runs.single { it.mathKey != null }
        assertEquals("x^2", math.text, "the run keeps the LaTeX the card falls back to")
        assertTrue(math.inline.code, "the fallback draws as the code chip it always was")
        assertEquals(ShareCardMath.keyFor("x^2", display = false), math.mathKey)
    }

    @Test
    fun displayAndInlineKeysDiffer() {
        assertTrue(
            ShareCardMath.keyFor("x", display = true) != ShareCardMath.keyFor("x", display = false),
            "display and inline renderings of one formula are different pictures",
        )
    }

    @Test
    fun aFormulaNeverMergesIntoNeighbouringText() {
        val blocks = ShareCardMarkdown.parse("a \\(x\\) b")
        val runs = blocks.filterIsInstance<ShareContentBlock.Prose>().flatMap { it.runs }
        assertEquals(listOf("a ", "x", " b"), runs.map { it.text })
        assertNull(runs.first().mathKey)
        assertNull(runs.last().mathKey)
    }

    // ----------------------------------------------------------- pipeline --

    @Test
    fun requestsCoverBlocksAndInlineRunsOnce() {
        val requests = ShareCardMath.requestsOf(
            listOf(
                text("first \\(a\\) and \\(a\\) again"),
                text("$$\nb\n$$"),
            ),
        )
        assertEquals(listOf("a" to false, "b" to true), requests.map { it.latex to it.display })
        // `a` appears twice in the prose and once more below: one bitmap.
        assertEquals(requests.size, requests.map { it.key }.distinct().size)
    }

    @Test
    fun tableCellsContributeTheirInlineFormulas() {
        val requests = ShareCardMath.requestsOf(listOf(text("| a | b |\n| - | - |\n| \\(x\\) | 1 |")))
        assertEquals(listOf("x"), requests.map { it.latex })
    }

    @Test
    fun resolveKeepsSuccessesAndDropsFailures() = runTest {
        val requests = ShareCardMath.requestsOf(listOf(text("\\(ok\\) and \\(boom\\)")))
        assertEquals(2, requests.size)
        val resolved = ShareCardMath.resolve(requests) { request ->
            if (request.latex == "ok") bitmap(40, 12) else throw IllegalStateException("katex said no")
        }
        assertEquals(listOf(requests.first().key), resolved.keys.toList())
        assertEquals(40, resolved.getValue(requests.first().key).width)
    }

    @Test
    fun resolveWithoutARendererRendersNothing() = runTest {
        val requests = ShareCardMath.requestsOf(listOf(text("\\(x\\)")))
        assertTrue(ShareCardMath.resolve(requests).isEmpty())
        assertTrue(ShareCardMath.resolve(emptyList()) { bitmap(1, 1) }.isEmpty())
    }

    @Test
    fun resolveIgnoresEmptyBitmapsAndNulls() = runTest {
        val requests = ShareCardMath.requestsOf(listOf(text("\\(a\\) \\(b\\)")))
        val resolved = ShareCardMath.resolve(requests) { request ->
            if (request.latex == "a") null else bitmap(0, 0)
        }
        assertTrue(resolved.isEmpty())
    }

    @Test
    fun aBlankCaptureIsAFailureAndAnInkedOneIsNot() {
        val blank = bitmap(32, 16)
        assertNull(ShareCardMath.cropToInk(blank), "a transparent capture means the renderer never painted")
        blank.setPixel(16, 8, 0xFF1F2937.toInt())
        assertEquals(1 to 1, ShareCardMath.cropToInk(blank)?.let { it.width to it.height })
    }

    @Test
    fun aCaptureIsCroppedToTheFormulasOwnBox() {
        // A full-card capture with a small formula in the middle: the card needs
        // the formula's ratio, not the page's width.
        val capture = bitmap(200, 40)
        for (y in 10 until 30) {
            for (x in 50 until 150) capture.setPixel(x, y, 0xFF1F2937.toInt())
        }
        val cropped = ShareCardMath.cropToInk(capture)!!
        assertEquals(100 to 20, cropped.width to cropped.height)
        // Ink already touching every edge is its own box: the capture is reused.
        val tight = bitmap(8, 8)
        for (y in 0 until 8) for (x in 0 until 8) tight.setPixel(x, y, 0xFF000000.toInt())
        assertTrue(ShareCardMath.cropToInk(tight) === tight)
    }

    // ------------------------------------------------------------- layout --

    @Test
    fun aResolvedFormulaIsPlacedAsABitmapBlock() {
        val segments = listOf(text("$$\nx\n$$"))
        val key = ShareCardMarkdown.parse("$$\nx\n$$").filterIsInstance<ShareContentBlock.Math>().single().key
        val card = layoutOf(segments, imageSizes = mapOf(key to ShareImageSize(400, 100)))

        val placed = card.images.single()
        assertEquals(key, placed.key)
        assertTrue(placed.math, "a formula is not a photo")
        assertEquals(0f, placed.radius, "a formula keeps square corners")
        assertEquals(400f, placed.right - placed.left)
        assertEquals(100f, placed.bottom - placed.top)
        assertTrue(card.codeBlocks.isEmpty(), "the source must not be printed under a drawn formula")
        assertTrue(card.pictures.isEmpty(), "formulas stay out of the picture gallery")
    }

    @Test
    fun anUnresolvedFormulaFallsBackToItsSource() {
        val card = layoutOf(listOf(text("$$\nx\n$$")))
        assertTrue(card.images.isEmpty())
        val block = card.codeBlocks.single()
        assertEquals("MATH", block.language, "the fallback is the math code block the card always drew")
        assertEquals(listOf("x"), block.lines)
    }

    @Test
    fun aFailedCaptureLeavesTheCardIntact() = runTest {
        // The whole pipeline with a renderer that throws for everything: the
        // layout still produces the source, and nothing propagates.
        val segments = listOf(text("before\n\n$$\ny\n$$\n\nafter"))
        val requests = ShareCardMath.requestsOf(segments)
        val pictures = ShareCardMath.resolve(requests) { error("renderer exploded") }
        val card = layoutOf(segments, imageSizes = ShareCardImages.sizesOf(pictures))
        assertTrue(card.images.isEmpty())
        assertEquals(listOf("y"), card.codeBlocks.single().lines)
        assertTrue(card.lines.any { it.text == "before" })
        assertTrue(card.lines.any { it.text == "after" })
        assertFalse(card.truncated)
    }

    @Test
    fun aTallFormulaIsScaledIntoTheCardHeightBudget() {
        val segments = listOf(text("$$\nhuge\n$$"))
        val key = ShareCardMath.requestsOf(segments).single().key
        val metrics = ShareCardMetrics(width = 1080f)
        val card = layoutOf(segments, imageSizes = mapOf(key to ShareImageSize(984, 4000)))

        val placed = card.images.single()
        assertEquals(metrics.imageMaxHeight, placed.bottom - placed.top, 1f)
        assertTrue(placed.right - placed.left <= metrics.imageMaxWidth)
    }

    // ------------------------------------------------------ inline layout --

    @Test
    fun anInlineFormulaMeasuresAsItsBitmapNotItsSource() {
        val run = ShareInlineRun("\\frac{a}{b}", ShareInlineStyle(code = true), mathKey = "math:i1")
        val measurer = FakeMeasurer()
        val metrics = ShareCardMetrics(width = 1080f)
        val plain = ShareCardLayout.runWidth(run, ShareCardTextStyle.AGENT, measurer, metrics)
        val withMath = ShareCardLayout.runWidth(
            run,
            ShareCardTextStyle.AGENT,
            measurer,
            metrics,
            mathSizes = mapOf("math:i1" to ShareImageSize(100, 20)),
        )
        // One line tall, the bitmap's own ratio: 14 (AGENT line height) * 100/20.
        assertEquals(70f, withMath)
        assertTrue(plain > withMath, "the LaTeX source is the wider fallback: $plain")
    }

    @Test
    fun anInlineFormulaIsAtomicWhenTheLineWraps() {
        val runs = listOf(
            ShareInlineRun("ab ", ShareInlineStyle.Plain),
            ShareInlineRun("x^2", ShareInlineStyle(code = true), mathKey = "math:i1"),
            ShareInlineRun(" cd", ShareInlineStyle.Plain),
        )
        val lines = ShareCardLayout.wrapRuns(
            runs,
            maxWidth = 40f,
            style = ShareCardTextStyle.AGENT,
            measurer = FakeMeasurer(),
            mathSizes = mapOf("math:i1" to ShareImageSize(100, 20)),
        )
        // The formula is 70 wide, wider than the line: it is never split by
        // character, it takes a line of its own and the prose resumes after it.
        assertEquals(3, lines.size)
        assertEquals(
            listOf("x^2"),
            lines.flatMap { line -> line.filter { it.mathKey == "math:i1" }.map { it.text } },
            "the formula reaches the card whole",
        )
    }

    @Test
    fun inlineMathSizesToOneLineHeightAtItsOwnRatio() {
        assertEquals(ShareImageSize(50, 14), ShareCardLayout.inlineMathSize(ShareImageSize(100, 28), 14f))
        assertEquals(ShareImageSize(0, 0), ShareCardLayout.inlineMathSize(ShareImageSize(0, 0), 14f))
        assertEquals(ShareImageSize(0, 0), ShareCardLayout.inlineMathSize(ShareImageSize(10, 10), 0f))
    }
}
