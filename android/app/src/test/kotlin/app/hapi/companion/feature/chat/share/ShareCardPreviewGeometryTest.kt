package app.hapi.companion.feature.chat.share

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * P6s — the share preview's geometry (B).
 *
 * The preview used to `Fit` the whole card into a 384 dp box, so a long turn
 * became a thin unreadable strip. It now draws the card 1:1 by screen width
 * inside a scrolling window; this suite pins the numbers that decision rests on
 * — the window height, the scale, and the mapping a tap takes back into card
 * coordinates (the path the picture zoom still depends on).
 */
class ShareCardPreviewGeometryTest {

    /** Deterministic metrics: no android.graphics on the JVM path. */
    private class FakeMeasurer(private val charWidth: Float = 10f) : ShareTextMeasurer {
        override fun measureText(text: String, style: ShareCardTextStyle): Float = text.length * charWidth

        override fun lineHeight(style: ShareCardTextStyle): Float = when (style) {
            ShareCardTextStyle.TITLE -> 20f
            ShareCardTextStyle.META -> 12f
            ShareCardTextStyle.USER, ShareCardTextStyle.AGENT -> 14f
            ShareCardTextStyle.FOOTER -> 10f
            ShareCardTextStyle.CODE -> 16f
            ShareCardTextStyle.CODE_LABEL -> 10f
            ShareCardTextStyle.TABLE, ShareCardTextStyle.TABLE_HEADER -> 14f
        }
    }

    @Test
    fun theWindowCapsAtThreeHundredEightyFourDp() {
        assertEquals(384f, ShareCardPreviewGeometry.windowHeightDp(900f))
        assertEquals(384f, ShareCardPreviewGeometry.windowHeightDp(640f))
    }

    @Test
    fun aShortViewportShrinksTheWindowToThreeFifthsOfIt() {
        assertEquals(300f, ShareCardPreviewGeometry.windowHeightDp(500f), 0.01f)
        assertEquals(240f, ShareCardPreviewGeometry.windowHeightDp(400f), 0.01f)
    }

    @Test
    fun anUnknownViewportKeepsTheCap() {
        assertEquals(384f, ShareCardPreviewGeometry.windowHeightDp(0f))
        assertEquals(384f, ShareCardPreviewGeometry.windowHeightDp(-1f))
    }

    @Test
    fun theCardIsDrawnOneToOneByScreenWidth() {
        // A 1080 px card in a 1080 px box: no scaling at all.
        assertEquals(1f, ShareCardPreviewGeometry.scale(1080f, 1080f))
        // Half the box: the card is halved, never squashed to a fixed height.
        assertEquals(0.5f, ShareCardPreviewGeometry.scale(540f, 1080f))
        assertEquals(0f, ShareCardPreviewGeometry.scale(0f, 1080f))
        assertEquals(0f, ShareCardPreviewGeometry.scale(540f, 0f))
    }

    @Test
    fun aLongCardIsTallerThanItsWindowSoItScrolls() {
        val scale = ShareCardPreviewGeometry.scale(1080f, 1080f)
        val contentHeight = ShareCardPreviewGeometry.contentHeight(scale, 5400f)
        val window = ShareCardPreviewGeometry.windowHeightDp(900f)
        assertEquals(5400f, contentHeight)
        assertTrue(ShareCardPreviewGeometry.scrollsVertically(contentHeight, window))
    }

    @Test
    fun aShortCardFitsItsWindowWithoutScrolling() {
        val contentHeight = ShareCardPreviewGeometry.contentHeight(0.5f, 600f)
        val window = ShareCardPreviewGeometry.windowHeightDp(900f)
        assertEquals(300f, contentHeight)
        assertFalse(ShareCardPreviewGeometry.scrollsVertically(contentHeight, window))
    }

    @Test
    fun aTapMapsBackIntoCardCoordinates() {
        // Half scale, scrolled 100 px down: a tap at y=50 is card y=300.
        assertEquals(300f, ShareCardPreviewGeometry.cardY(50f, 100, 0.5f))
        // Unscrolled, unscaled: the tap is the card coordinate.
        assertEquals(50f, ShareCardPreviewGeometry.cardY(50f, 0, 1f))
        assertEquals(120f, ShareCardPreviewGeometry.cardX(60f, 0, 0.5f))
    }

    @Test
    fun anUnmeasuredBoxMapsToTheOriginInsteadOfDividingByZero() {
        assertEquals(0f, ShareCardPreviewGeometry.cardX(10f, 0, 0f))
        assertEquals(0f, ShareCardPreviewGeometry.cardY(10f, 0, 0f))
        assertEquals(0f, ShareCardPreviewGeometry.contentHeight(0f, 500f))
    }

    @Test
    fun aTapOnATallCardLandsOnThePictureUnderTheFinger() {
        // A 1080-wide card with a picture 2000 px down, previewed at half scale
        // and scrolled 900 px: the finger has to be mapped through both.
        val card = ShareCardLayout.layoutShareCard(
            title = "Session",
            metadataLabels = emptyList(),
            segments = listOf(
                ShareTurnSegment(
                    role = "assistant",
                    kind = ShareTurnSegmentKind.IMAGE,
                    text = "shot.png",
                    media = ShareMediaRef.Generated("img-1", "shot.png", "image/png"),
                ),
            ),
            measurer = FakeMeasurer(),
            imageSizes = mapOf("generated:img-1" to ShareImageSize(1080, 600)),
        )
        val placed = card.images.single()
        val scale = ShareCardPreviewGeometry.scale(540f, card.width)
        val scroll = (placed.top * scale).toInt()

        val cardX = ShareCardPreviewGeometry.cardX(placed.left * scale + 1f, 0, scale)
        val cardY = ShareCardPreviewGeometry.cardY(1f, scroll, scale)
        assertEquals(placed.key, card.imageAt(cardX, cardY)?.key)
    }
}
