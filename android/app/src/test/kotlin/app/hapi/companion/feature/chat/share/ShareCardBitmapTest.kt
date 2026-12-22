package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.test.core.app.ApplicationProvider
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ShareCardBitmapTest {

    @Test fun previewDimensionsKeepBitmapsWithinLimitUnchanged() {
        assertEquals(1080 to 1600, ShareCardBitmap.previewDimensions(1080, 1600))
        assertEquals(
            1080 to ShareCardBitmap.PREVIEW_MAX_EDGE_PX,
            ShareCardBitmap.previewDimensions(1080, ShareCardBitmap.PREVIEW_MAX_EDGE_PX),
        )
    }

    @Test fun previewDimensionsDownscaleTallCardsPreservingAspectRatio() {
        val (w, h) = ShareCardBitmap.previewDimensions(1080, 9000, maxEdgePx = 4096)
        assertEquals(4096, h)
        assertEquals(492, w)
        val sourceRatio = 1080.0 / 9000.0
        val previewRatio = w.toDouble() / h.toDouble()
        assertTrue(abs(sourceRatio - previewRatio) < 0.002, "ratio drifted: $sourceRatio vs $previewRatio")

        val (wideW, wideH) = ShareCardBitmap.previewDimensions(9000, 1080, maxEdgePx = 4096)
        assertEquals(4096, wideW)
        assertEquals(492, wideH)

        // Extreme thin aspect ratio never rounds a dimension down to zero.
        val (thinW, thinH) = ShareCardBitmap.previewDimensions(1, 9000, maxEdgePx = 4096)
        assertEquals(1, thinW)
        assertEquals(4096, thinH)
    }

    @Test fun shortBitmapIsReusedWithoutScalingOrRecycling() {
        val source = Bitmap.createBitmap(1080, 1200, Bitmap.Config.ARGB_8888)
        val preview = ShareCardBitmap.toPreviewBitmap(source)
        assertSame(source, preview)
        assertFalse(preview.isRecycled)
        assertEquals(1080, preview.width)
        assertEquals(1200, preview.height)
        preview.recycle()
    }

    @Test fun tallCardExportsFullResolutionPngWhilePreviewIsDownscaledSafely() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        // 150 short lines render ~6,200px tall: well above PREVIEW_MAX_EDGE_PX (4096)
        // and comfortably below DEFAULT_MAX_HEIGHT_PX (9000) so the whole answer fits.
        val longAnswer = (1..150).joinToString("\n") { line -> "Line $line: preview cap test" }
        val layout = ShareCardLayout.layoutShareCard(
            title = "Tall turn test",
            metadataLabels = listOf("Codex", "MacBook", "just now"),
            segments = listOf(
                ShareTurnSegment("user", ShareTurnSegmentKind.TEXT, "Give me a long explanation."),
                ShareTurnSegment("assistant", ShareTurnSegmentKind.TEXT, longAnswer),
            ),
            measurer = ShareCardBitmap.createMeasurer(),
            metrics = ShareCardMetrics(width = ShareCardBitmap.CARD_WIDTH_PX.toFloat()),
        )
        assertTrue(
            layout.height > ShareCardBitmap.PREVIEW_MAX_EDGE_PX,
            "expected a tall card > ${ShareCardBitmap.PREVIEW_MAX_EDGE_PX}px, got ${layout.height}",
        )

        val fullBitmap = ShareCardBitmap.renderBitmap(layout)
        val fullWidth = fullBitmap.width
        val fullHeight = fullBitmap.height
        assertEquals(ShareCardBitmap.CARD_WIDTH_PX, fullWidth)
        assertTrue(fullHeight > ShareCardBitmap.PREVIEW_MAX_EDGE_PX, "fullHeight=$fullHeight")

        // Export writes the full-resolution bitmap before creating the preview.
        val exported = ShareCardBitmap.writePng(context, fullBitmap, "tall-card-test.png")
        try {
            val preview = ShareCardBitmap.toPreviewBitmap(fullBitmap)
            assertNotSame(fullBitmap, preview)
            assertTrue(fullBitmap.isRecycled, "full bitmap must be recycled once downscaled preview is created")
            assertFalse(preview.isRecycled, "preview bitmap must remain live for Compose Image")
            assertTrue(preview.width <= ShareCardBitmap.PREVIEW_MAX_EDGE_PX, "preview.width=${preview.width}")
            assertTrue(preview.height <= ShareCardBitmap.PREVIEW_MAX_EDGE_PX, "preview.height=${preview.height}")
            assertEquals(ShareCardBitmap.PREVIEW_MAX_EDGE_PX, maxOf(preview.width, preview.height))

            val fullRatio = fullWidth.toDouble() / fullHeight.toDouble()
            val previewRatio = preview.width.toDouble() / preview.height.toDouble()
            assertTrue(abs(fullRatio - previewRatio) < 0.005, "aspect ratio drifted: $fullRatio vs $previewRatio")

            // Verify exported PNG file kept the full crisp resolution intact.
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(exported.absolutePath, bounds)
            assertEquals(fullWidth, bounds.outWidth)
            assertEquals(fullHeight, bounds.outHeight)

            preview.recycle()
        } finally {
            exported.delete()
        }
    }
}
