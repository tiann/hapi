package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6s — what a rendered formula actually puts on the card (A): the block
 * bitmap inside the rect the layout reserved, square-cornered, and the inline
 * bitmap one line tall at the baseline. Real pixels through Robolectric's
 * native graphics, so a formula that silently draws nothing cannot hide behind
 * a passing layout test.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ShareCardMathRenderTest {

    private val formulaInk = Color.rgb(0x1F, 0x29, 0x37)
    private val background = Color.WHITE

    private fun text(body: String) = ShareTurnSegment("assistant", ShareTurnSegmentKind.TEXT, body)

    private fun measurer() = ShareCardBitmap.createMeasurer()

    private fun layoutOf(
        segments: List<ShareTurnSegment>,
        imageSizes: Map<String, ShareImageSize> = emptyMap(),
    ): ShareCard = ShareCardLayout.layoutShareCard(
        title = "Session",
        metadataLabels = emptyList(),
        segments = segments,
        measurer = measurer(),
        imageSizes = imageSizes,
    )

    /** A solid rectangle standing in for a KaTeX capture. */
    private fun formulaBitmap(width: Int, height: Int): Bitmap {
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        Canvas(bitmap).drawRect(
            0f, 0f, width.toFloat(), height.toFloat(),
            Paint().apply { color = formulaInk },
        )
        return bitmap
    }

    @Test
    fun aDisplayFormulaIsDrawnInsideItsReservedRect() {
        val segments = listOf(text("$$\nx^2\n$$"))
        val key = ShareCardMath.requestsOf(segments).single().key
        val layout = layoutOf(segments, imageSizes = mapOf(key to ShareImageSize(600, 120)))
        val placed = layout.images.single()
        val card = ShareCardBitmap.renderBitmap(layout, mapOf(key to formulaBitmap(600, 120)))

        // Ink in the middle of the reserved rect…
        assertEquals(
            formulaInk,
            card.getPixel(((placed.left + placed.right) / 2).toInt(), ((placed.top + placed.bottom) / 2).toInt()),
        )
        // …and none just outside it, so the formula is not bled over the card.
        assertEquals(background, card.getPixel(placed.left.toInt() - 2, placed.top.toInt() + 4))
    }

    @Test
    fun aFormulaIsNotClippedIntoARoundedPictureCorner() {
        val segments = listOf(text("$$\ny\n$$"))
        val key = ShareCardMath.requestsOf(segments).single().key
        val layout = layoutOf(segments, imageSizes = mapOf(key to ShareImageSize(400, 100)))
        val placed = layout.images.single()
        val card = ShareCardBitmap.renderBitmap(layout, mapOf(key to formulaBitmap(400, 100)))

        // The very corner of the box carries ink: a picture's radius would have
        // rounded it away.
        assertEquals(formulaInk, card.getPixel(placed.left.toInt(), placed.top.toInt()))
        assertEquals(0f, placed.radius)
    }

    @Test
    fun anInlineFormulaIsDrawnOneLineTall() {
        val segment = text("area \\(x^2\\) end")
        val key = ShareCardMath.requestsOf(listOf(segment)).single().key
        val layout = layoutOf(listOf(segment), imageSizes = mapOf(key to ShareImageSize(200, 100)))
        val line = layout.lines.first { it.runs.any { run -> run.mathKey == key } }
        val card = ShareCardBitmap.renderBitmap(layout, mapOf(key to formulaBitmap(200, 100)))

        // The inline box is one line tall, so its ink sits within the line's band.
        val lineHeight = measurer().lineHeight(line.style)
        val box = ShareCardLayout.inlineMathSize(ShareImageSize(200, 100), lineHeight)
        assertEquals(lineHeight.toInt(), box.height)
        val ink = (line.top + lineHeight / 2f).toInt()
        val from = line.left.toInt()
        val to = (line.left + box.width).toInt()
        val hit = (from until to).any { x -> card.getPixel(x, ink) == formulaInk }
        assertTrue(hit, "the formula bitmap is painted inside the line")
    }

    @Test
    fun anUnresolvedInlineFormulaStillDrawsItsSource() {
        // No bitmap for the key: the run falls back to the code chip it always was.
        val layout = layoutOf(listOf(text("area \\(x^2\\) end")))
        val card = ShareCardBitmap.renderBitmap(layout)
        val line = layout.lines.first { it.runs.any { run -> run.inline.code } }
        val inked = (line.top.toInt() until (line.top + 40).toInt()).any { y ->
            (line.left.toInt() until (line.left + 600).toInt()).any { x ->
                card.getPixel(x, y) != background
            }
        }
        assertTrue(inked, "the LaTeX source is printed when no bitmap resolved")
    }
}
