package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * P6t — Mermaid on the shared card (B).
 *
 * A ```mermaid fence used to land on the card as a `MERMAID` code block. It is
 * now keyed like a formula, rendered off-screen through the same capture
 * pipeline before layout, and placed as the card's own picture of the diagram —
 * with the fence's source as the fallback whenever the renderer gives nothing
 * back, which is the half that must never break a card.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ShareCardMermaidTest {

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

    private val diagram = "graph TD\n  A[Start] --> B{Ready?}\n  B -->|yes| C[Done]"

    private fun text(body: String) = ShareTurnSegment("assistant", ShareTurnSegmentKind.TEXT, body)

    private fun bitmap(width: Int, height: Int): Bitmap =
        Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)

    private fun layoutOf(
        segments: List<ShareTurnSegment>,
        imageSizes: Map<String, ShareImageSize> = emptyMap(),
        metrics: ShareCardMetrics = ShareCardMetrics(width = 1080f),
    ): ShareCard = ShareCardLayout.layoutShareCard(
        title = "Session",
        metadataLabels = emptyList(),
        segments = segments,
        measurer = FakeMeasurer(),
        metrics = metrics,
        imageSizes = imageSizes,
    )

    // -------------------------------------------------------- recognition --

    @Test
    fun aMermaidFenceBecomesADiagramBlockWithAStableKey() {
        val blocks = ShareCardMarkdown.parse("```mermaid\n$diagram\n```")
        val rendered = blocks.filterIsInstance<ShareContentBlock.Mermaid>().single()
        assertEquals(diagram, rendered.source)
        assertEquals(ShareCardMermaid.keyFor(diagram), rendered.key)
        assertTrue(rendered.key.startsWith(ShareCardMermaid.KEY_PREFIX))
        // The key is a pure function of the source, like a formula's.
        assertEquals(rendered.key, ShareCardMermaid.keyFor("  $diagram  "))
    }

    @Test
    fun onlyTheExactMermaidLanguageDispatches() {
        val kotlin = ShareCardMarkdown.parse("```kotlin\nval a = 1\n```").single()
        assertTrue(kotlin is ShareContentBlock.Code, "an ordinary fence stays a code block")
        // The web dispatches on the exact key, and so does the card.
        val nearMisses = listOf("Mermaid", "mermaid.js", "MERMAID")
        nearMisses.forEach { language ->
            val block = ShareCardMarkdown.parse("```$language\n$diagram\n```").single()
            assertTrue(block is ShareContentBlock.Code, "$language is not the mermaid fence")
        }
    }

    @Test
    fun aDiagramKeyNeverCollidesWithAFormulaOrAPictureKey() {
        assertTrue(ShareCardMermaid.keyFor("x").startsWith(ShareCardMermaid.KEY_PREFIX))
        assertFalse(ShareCardMath.KEY_PREFIX == ShareCardMermaid.KEY_PREFIX)
    }

    // ----------------------------------------------------------- pipeline --

    @Test
    fun requestsCoverEveryDiagramOnce() {
        val requests = ShareCardMermaid.requestsOf(
            listOf(
                text("```mermaid\n$diagram\n```"),
                text("before\n\n```mermaid\n$diagram\n```"),
                text("```mermaid\ngraph LR\n  A --> B\n```"),
            ),
        )
        assertEquals(2, requests.size, "the same diagram asked twice is one bitmap")
        assertEquals(diagram, requests.first().source)
        assertTrue(requests.all { it.key.startsWith(ShareCardMermaid.KEY_PREFIX) })
    }

    @Test
    fun requestsIgnoreEverythingThatIsNotADiagram() {
        assertTrue(ShareCardMermaid.requestsOf(listOf(text("plain prose **and** `code`"))).isEmpty())
        assertTrue(ShareCardMermaid.requestsOf(listOf(text("```kotlin\nval a = 1\n```"))).isEmpty())
        assertTrue(ShareCardMermaid.requestsOf(emptyList()).isEmpty())
    }

    @Test
    fun resolveKeepsSuccessesAndDropsFailures() = runTest {
        val requests = ShareCardMermaid.requestsOf(
            listOf(text("```mermaid\ngraph TD\n  A --> B\n```\n\n```mermaid\nnot a diagram\n```")),
        )
        assertEquals(2, requests.size)
        val resolved = ShareCardMermaid.resolve(requests) { request ->
            if (request.source.startsWith("graph")) bitmap(400, 120) else throw IllegalStateException("mermaid said no")
        }
        assertEquals(listOf(requests.first().key), resolved.keys.toList())
        assertEquals(400, resolved.getValue(requests.first().key).width)
    }

    @Test
    fun resolveWithoutARendererRendersNothing() = runTest {
        val requests = ShareCardMermaid.requestsOf(listOf(text("```mermaid\ngraph TD\n  A --> B\n```")))
        assertTrue(ShareCardMermaid.resolve(requests).isEmpty())
        assertTrue(ShareCardMermaid.resolve(emptyList()) { bitmap(1, 1) }.isEmpty())
        // A renderer that answers nothing is the same as no renderer: the card
        // falls back to the source.
        assertTrue(ShareCardMermaid.resolve(requests) { null }.isEmpty())
        assertTrue(ShareCardMermaid.resolve(requests) { bitmap(0, 0) }.isEmpty())
    }

    // ------------------------------------------------------------- layout --

    @Test
    fun aRenderedDiagramIsPlacedAsTheCardsOwnPicture() {
        val segments = listOf(text("```mermaid\n$diagram\n```"))
        val key = ShareCardMermaid.requestsOf(segments).single().key
        val metrics = ShareCardMetrics(width = 1080f)
        val card = layoutOf(segments, imageSizes = mapOf(key to ShareImageSize(900, 300)))

        val placed = card.images.single()
        assertEquals(key, placed.key)
        assertTrue(placed.diagram, "a diagram is the card's own picture")
        assertFalse(placed.math)
        assertEquals(metrics.codeRadius, placed.radius, "it keeps the code box's corners")
        assertEquals(900f, placed.right - placed.left)
        assertEquals(300f, placed.bottom - placed.top)
        assertTrue(card.codeBlocks.isEmpty(), "the source must not be printed under a drawn diagram")
        assertTrue(card.pictures.isEmpty(), "diagrams stay out of the picture gallery")
        assertFalse(card.truncated)
    }

    @Test
    fun aDiagramWithoutABitmapFallsBackToItsFenceSource() {
        val card = layoutOf(listOf(text("```mermaid\ngraph TD\n  A --> B\n```")))
        assertTrue(card.images.isEmpty())
        val block = card.codeBlocks.single()
        assertEquals("MERMAID", block.language, "the code block the card always drew")
        assertEquals(listOf("graph TD", "  A --> B"), block.lines)
        assertEquals("graph TD\n  A --> B", block.text)
        assertFalse(card.truncated)
    }

    @Test
    fun aFailedCaptureLeavesTheCardIntact() = runTest {
        // The whole pipeline with a renderer that throws for everything.
        val segments = listOf(text("before\n\n```mermaid\n$diagram\n```\n\nafter"))
        val requests = ShareCardMermaid.requestsOf(segments)
        val pictures = ShareCardMermaid.resolve(requests) { error("renderer exploded") }
        val card = layoutOf(segments, imageSizes = ShareCardImages.sizesOf(pictures))

        assertTrue(card.images.isEmpty())
        assertEquals("MERMAID", card.codeBlocks.single().language)
        assertTrue(card.lines.any { it.text == "before" })
        assertTrue(card.lines.any { it.text == "after" })
    }

    @Test
    fun aTallDiagramIsScaledIntoTheCardHeightBudget() {
        val segments = listOf(text("```mermaid\n$diagram\n```"))
        val key = ShareCardMermaid.requestsOf(segments).single().key
        val metrics = ShareCardMetrics(width = 1080f)
        val card = layoutOf(segments, imageSizes = mapOf(key to ShareImageSize(600, 4_000)))

        val placed = card.images.single()
        assertEquals(metrics.imageMaxHeight, placed.bottom - placed.top, 1f)
        assertTrue(placed.right - placed.left <= metrics.imageMaxWidth)
        assertTrue(card.height <= ShareCardLayout.DEFAULT_MAX_HEIGHT_PX)
    }

    @Test
    fun aDiagramPastTheCardsBudgetIsDroppedAndTheCardSaysSo() {
        // A body that already fills the budget: the diagram that follows it can
        // never be placed, and the card marks itself truncated instead of
        // overrunning its own height cap.
        val body = (1..700).joinToString("\n") { "line $it" }
        val segments = listOf(text(body), text("```mermaid\n$diagram\n```"))
        val key = ShareCardMermaid.requestsOf(segments).single().key
        val card = layoutOf(segments, imageSizes = mapOf(key to ShareImageSize(900, 300)))

        assertTrue(card.truncated)
        assertTrue(card.images.isEmpty())
        assertTrue(card.height <= ShareCardLayout.DEFAULT_MAX_HEIGHT_PX)
        assertTrue(card.lines.any { it.style == ShareCardTextStyle.FOOTER }, "the closing footer survives")
    }
}
