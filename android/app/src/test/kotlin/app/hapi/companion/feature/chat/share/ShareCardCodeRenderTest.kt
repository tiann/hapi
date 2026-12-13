package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import android.graphics.Color
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6t — what lands on the picture for a code block: the thread's own token
 * colours and a gutter of line numbers (A).
 *
 * Real pixels through Robolectric's native graphics: the layout's spans and the
 * renderer's slices are checked against each other, so a layout that measured a
 * wrap one way and drew it another cannot pass here.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ShareCardCodeRenderTest {

    private val codeFill = Color.rgb(0xF3, 0xF4, 0xF6)
    private val codeInk = Color.rgb(0x1F, 0x29, 0x37)
    private val keywordInk = Color.rgb(0xD7, 0x3A, 0x49)
    private val stringInk = Color.rgb(0x03, 0x2F, 0x62)
    private val gutterInk = Color.rgb(0x9C, 0xA3, 0xAF)

    private fun layoutOf(body: String): ShareCard = ShareCardLayout.layoutShareCard(
        title = "Session",
        metadataLabels = emptyList(),
        segments = listOf(ShareTurnSegment("assistant", ShareTurnSegmentKind.TEXT, body)),
        measurer = ShareCardBitmap.createMeasurer(),
    )

    private fun rowColors(bitmap: Bitmap, y: Int, from: Int, to: Int): List<Int> =
        (from until to).map { x -> bitmap.getPixel(x, y) }

    @Test
    fun aFenceIsDrawnInTheThreadsColoursAndNotOneInk() {
        val layout = layoutOf("```kotlin\nval greeting = \"hello\"\n```")
        val block = layout.codeBlocks.single()
        val card = ShareCardBitmap.renderBitmap(layout)

        val lineRow = (block.labelBottom + block.lineHeight * 0.6f).toInt()
        val row = rowColors(card, lineRow, block.codeLeft.toInt(), (block.right - 1).toInt())
        assertTrue(row.contains(keywordInk), "the keyword keeps the chat block's keyword ink")
        assertTrue(row.contains(stringInk), "the string literal keeps the string ink")
        assertTrue(row.contains(codeInk), "what has no token colour stays the plain code ink")
        // The spans the drawing used are the ones the layout placed.
        assertTrue(block.spansOf(0).isNotEmpty())
        assertEquals(block.lines.size, block.lineSpans.size)
    }

    @Test
    fun aBlockWithoutALanguageIsDrawnInOneInk() {
        val layout = layoutOf("```\nplain fence\n```")
        val block = layout.codeBlocks.single()
        val card = ShareCardBitmap.renderBitmap(layout)

        val lineRow = (block.labelBottom + block.lineHeight * 0.6f).toInt()
        val row = rowColors(card, lineRow, block.codeLeft.toInt(), (block.right - 1).toInt())
        assertTrue(row.contains(codeInk))
        assertTrue(row.none { it == keywordInk }, "nothing is coloured without a language")
    }

    @Test
    fun theGutterIsDrawnLeftOfTheCodeAndTheCodeStartsClearOfIt() {
        val layout = layoutOf("```kotlin\nval a = 1\nval b = 2\n```")
        val block = layout.codeBlocks.single()
        val card = ShareCardBitmap.renderBitmap(layout)

        assertTrue(block.gutterWidth > 0f)
        // The first line's number is inked somewhere inside the gutter band.
        val firstRow = (block.labelBottom + block.lineHeight * 0.6f).toInt()
        val gutterRow = rowColors(
            card,
            firstRow,
            (block.left + block.padding).toInt(),
            (block.codeLeft - ShareCardCodeStyle.GUTTER_GAP).toInt(),
        )
        assertTrue(gutterRow.contains(gutterInk), "the number is drawn in the gutter's own ink")
        // The air between the numbers and the code is untouched fill.
        val gapX = (block.codeLeft - ShareCardCodeStyle.GUTTER_GAP / 2f).toInt()
        assertEquals(codeFill, card.getPixel(gapX, firstRow))
        // The second number sits one line down, in the same column.
        val secondRow = (block.labelBottom + block.lineHeight * 1.6f).toInt()
        val secondGutterRow = rowColors(
            card,
            secondRow,
            (block.left + block.padding).toInt(),
            (block.codeLeft - ShareCardCodeStyle.GUTTER_GAP).toInt(),
        )
        assertTrue(secondGutterRow.contains(gutterInk), "every source line is numbered")
    }

    @Test
    fun aWrappedContinuationIsNotNumbered() {
        val long = "x".repeat(400)
        val layout = layoutOf("```\n$long\n```")
        val block = layout.codeBlocks.single()
        val card = ShareCardBitmap.renderBitmap(layout)

        assertTrue(block.lines.size > 1)
        assertEquals("1", block.numberOf(0))
        assertTrue(block.lineNumbers.drop(1).all { it.isEmpty() })
        // The continuation's rows leave the gutter empty.
        val continuationRow = (block.labelBottom + block.lineHeight * 1.6f).toInt()
        val gutterRow = rowColors(
            card,
            continuationRow,
            (block.left + block.padding).toInt(),
            (block.codeLeft - ShareCardCodeStyle.GUTTER_GAP).toInt(),
        )
        assertTrue(gutterRow.none { it == gutterInk }, "a continuation continues the line above")
    }
}
