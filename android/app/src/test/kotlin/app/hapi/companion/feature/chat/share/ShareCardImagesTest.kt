package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import android.graphics.Color
import java.io.ByteArrayOutputStream
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6r — pictures on the shared card (D): the downsample maths, the decode
 * that keeps a 4000 px photo off the heap whole, the composition of a decoded
 * picture into the card's rounded rect, and the degrade path when the bytes
 * are not a picture.
 *
 * The native graphics mode is what makes `BitmapFactory` and `Canvas` real
 * here, so the assertions are about pixels rather than about calls.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ShareCardImagesTest {

    private fun png(width: Int, height: Int, color: Int = Color.RED): ByteArray {
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(color)
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        return out.toByteArray()
    }

    // ------------------------------------------------------- downsample --

    @Test
    fun aPictureAlreadySmallerThanTheBoxIsNotDownsampled() {
        assertEquals(1, ShareCardImages.sampleSize(400, 300, 984f, 590f))
    }

    @Test
    fun aBigPictureIsDownsampledByPowersOfTwoToItsBox() {
        // 4000 px wide into a 984 px box: a fourth is still 1000 px, which covers it.
        assertEquals(4, ShareCardImages.sampleSize(4000, 2000, 984f, 590f))
        // 8000 px wide would need an eighth.
        assertEquals(8, ShareCardImages.sampleSize(8000, 2000, 984f, 590f))
        // The power-of-two decode is never smaller than the box: it always fills it.
        val sample = ShareCardImages.sampleSize(4000, 2000, 984f, 590f)
        assertTrue(4000 / sample >= 984)
    }

    @Test
    fun aPhotoIsDecodedNoBiggerThanTheBox() {
        val decoded = assertNotNull(ShareCardImages.decode(png(4000, 2000), 984f, 590f))
        assertTrue(decoded.width <= 984, "decoded width ${decoded.width}")
        assertTrue(decoded.height <= 590, "decoded height ${decoded.height}")
        // Aspect ratio survives the downsample and the exact scale.
        assertTrue(abs(decoded.width.toFloat() / decoded.height - 2f) < 0.02f)
    }

    @Test
    fun aTallPictureIsDecodedToTheHeightBudget() {
        val decoded = assertNotNull(ShareCardImages.decode(png(200, 2000), 984f, 590f))
        assertEquals(590, decoded.height)
        assertTrue(decoded.width < 100)
    }

    @Test
    fun undecodableBytesGiveNoPicture() {
        assertNull(ShareCardImages.decode(ByteArray(0), 984f, 590f))
        assertNull(ShareCardImages.decode(byteArrayOf(1, 2, 3, 4, 5), 984f, 590f))
    }

    // ------------------------------------------------------ composition --

    @Test
    fun thePictureIsDrawnInsideItsRoundedRect() {
        val metrics = ShareCardMetrics(width = 320f, padding = 20f)
        val segment = ShareTurnSegment(
            role = "assistant",
            kind = ShareTurnSegmentKind.IMAGE,
            text = "shot.png",
            media = ShareMediaRef.Generated("img-1", "shot.png", "image/png"),
        )
        val bitmap = assertNotNull(ShareCardImages.decode(png(200, 100), metrics.imageMaxWidth, metrics.imageMaxHeight))
        val sizes = ShareCardImages.sizesOf(mapOf("generated:img-1" to bitmap))
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(segment),
            measurer = ShareCardBitmap.createMeasurer(),
            metrics = metrics,
            imageSizes = sizes,
        )
        val placed = layout.images.single()
        val card = ShareCardBitmap.renderBitmap(layout, mapOf("generated:img-1" to bitmap))

        // The middle of the rect carries the picture's red...
        val midX = ((placed.left + placed.right) / 2f).toInt()
        val midY = ((placed.top + placed.bottom) / 2f).toInt()
        assertEquals(Color.RED, card.getPixel(midX, midY))
        // ...while the rounded corner is still the card's white (D's radius).
        assertEquals(Color.WHITE, card.getPixel(placed.left.toInt() + 1, placed.top.toInt() + 1))
        // And nothing spilled outside the rect.
        assertEquals(Color.WHITE, card.getPixel((placed.right + 4).toInt(), midY))
    }

    @Test
    fun aMissingPictureLeavesAResolvedMapWithoutItsKey() = kotlinx.coroutines.runBlocking {
        val resolved = ShareCardImages.resolve(
            refs = listOf(ShareMediaRef.Attachment("m1", "a1", "shot.png", "image/png", previewUrl = null)),
            maxWidth = 984f,
            maxHeight = 590f,
        )
        assertTrue(resolved.isEmpty(), "no preview and no fetch: nothing to draw")
    }

    @Test
    fun attachmentPreviewBytesBecomeAPicture() = kotlinx.coroutines.runBlocking {
        val preview = app.hapi.companion.feature.chat.attachments.AttachmentPolicy
            .dataUrl("image/png", png(64, 32))
        val ref = ShareMediaRef.Attachment("m1", "a1", "shot.png", "image/png", previewUrl = preview)
        val resolved = ShareCardImages.resolve(listOf(ref), 984f, 590f)
        val picture = assertNotNull(resolved[ref.key])
        assertEquals(64, picture.width)
        assertEquals(32, picture.height)
    }

    @Test
    fun aFailedGenerateFetchFallsBackToTheFileName() = kotlinx.coroutines.runBlocking {
        val ref = ShareMediaRef.Generated("img-9", "missing.png", "image/png")
        val resolved = ShareCardImages.resolve(
            refs = listOf(ref),
            maxWidth = 984f,
            maxHeight = 590f,
            fetchGenerated = { _, _, _ -> error("HTTP 404") },
            generatedUrl = { "https://hub.invalid/generated-images/${it}" },
        )
        assertTrue(resolved.isEmpty())
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(ShareTurnSegment("assistant", ShareTurnSegmentKind.IMAGE, "missing.png", ref)),
            measurer = ShareCardBitmap.createMeasurer(),
            imageSizes = ShareCardImages.sizesOf(resolved),
        )
        assertTrue(layout.images.isEmpty(), "no picture was placed")
        assertTrue(layout.lines.any { it.text.contains("missing.png") }, "the file name is the stand-in")
    }
}
