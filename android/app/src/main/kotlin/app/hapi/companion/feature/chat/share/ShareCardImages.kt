package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import app.hapi.companion.feature.chat.attachments.AttachmentPolicy
import java.io.File
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Picture plumbing for the shared card (D): the bytes of a
 * [ShareMediaRef], a decoder that downsamples to the box the card reserved,
 * and the aspect-preserving fit every picture is drawn through.
 *
 * The fetch half is injected (hub-generated images, message attachment
 * previews) so a JVM test can hand over its own bytes, and a failure of any
 * kind — no fetcher, a refused fetch, undecodable bytes — simply leaves the
 * key out of the map, which is what makes the layout fall back to the file
 * name.
 */
object ShareCardImages {

    /** Widest sample size `BitmapFactory` is asked for; bigger is never useful on a card. */
    private const val MAX_SAMPLE_SIZE = 64

    /**
     * Power-of-two `inSampleSize` whose decoded picture is still at least the
     * target box in both directions: the smallest decode that can fill it, so
     * a 48-megapixel camera photo never lands on the heap whole.
     */
    fun sampleSize(sourceWidth: Int, sourceHeight: Int, maxWidth: Float, maxHeight: Float): Int {
        if (sourceWidth <= 0 || sourceHeight <= 0 || maxWidth <= 0f || maxHeight <= 0f) return 1
        val scale = minOf(maxWidth / sourceWidth, maxHeight / sourceHeight)
        if (scale >= 1f) return 1
        val limit = 1.0 / scale
        var sample = 1
        while (sample * 2 <= (limit.toInt()) && sample < MAX_SAMPLE_SIZE) sample *= 2
        return sample
    }

    /** The box one picture may fill on a card of [metrics] (width, height). */
    fun boxFor(metrics: ShareCardMetrics): Pair<Float, Float> = metrics.imageMaxWidth to metrics.imageMaxHeight

    /** The intrinsic sizes the layout needs for [pictures]. */
    fun sizesOf(pictures: Map<String, Bitmap>): Map<String, ShareImageSize> =
        pictures.mapValues { (_, bitmap) -> ShareImageSize(bitmap.width, bitmap.height) }

    /**
     * Decode [bytes] to the biggest picture that fits ([maxWidth], [maxHeight])
     * at the source's aspect ratio: bounds first, a power-of-two downsample,
     * then one exact scale. Null when the bytes are not a picture.
     */
    fun decode(bytes: ByteArray, maxWidth: Float, maxHeight: Float): Bitmap? {
        if (bytes.isEmpty() || maxWidth <= 0f || maxHeight <= 0f) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        return try {
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            val options = BitmapFactory.Options().apply {
                inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight, maxWidth, maxHeight)
            }
            val sampled = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: return null
            val fitted = fittedImageSize(
                ShareImageSize(sampled.width, sampled.height),
                maxWidth,
                maxHeight,
            )
            if (fitted.width == sampled.width && fitted.height == sampled.height) {
                sampled
            } else {
                Bitmap.createScaledBitmap(sampled, fitted.width, fitted.height, true)
            }
        } catch (_: OutOfMemoryError) {
            null
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    /**
     * Resolve every referenced picture the card can draw. Keys that cannot be
     * read are absent from the result, which the layout reads as "show the
     * file name instead".
     *
     * @param fetchGenerated the hub's generated-media byte fetcher (null in
     *   previews and tests).
     * @param generatedUrl the hub endpoint for a generated image id.
     * @param fetchAttachmentPreview inline-preview bytes the message page left
     *   out (null when the host has no such fetch).
     */
    suspend fun resolve(
        refs: List<ShareMediaRef>,
        maxWidth: Float,
        maxHeight: Float,
        fetchGenerated: (suspend (url: String, imageId: String, fileName: String) -> File)? = null,
        generatedUrl: (imageId: String) -> String? = { null },
        fetchAttachmentPreview: (suspend (messageId: String, attachmentId: String) -> ByteArray?)? = null,
        decodeBytes: (ByteArray, Float, Float) -> Bitmap? = ::decode,
    ): Map<String, Bitmap> = withContext(Dispatchers.IO) {
        val out = mutableMapOf<String, Bitmap>()
        for (ref in refs.distinctBy { it.key }) {
            if (out.containsKey(ref.key)) continue
            val bytes = try {
                readBytes(ref, fetchGenerated, generatedUrl, fetchAttachmentPreview)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
            val picture = bytes?.let { runCatching { decodeBytes(it, maxWidth, maxHeight) }.getOrNull() }
            if (picture != null) out[ref.key] = picture
        }
        out
    }

    private suspend fun readBytes(
        ref: ShareMediaRef,
        fetchGenerated: (suspend (url: String, imageId: String, fileName: String) -> File)?,
        generatedUrl: (imageId: String) -> String?,
        fetchAttachmentPreview: (suspend (messageId: String, attachmentId: String) -> ByteArray?)?,
    ): ByteArray? = when (ref) {
        is ShareMediaRef.LocalFile -> File(ref.path).takeIf { it.isFile }?.readBytes()

        is ShareMediaRef.Attachment -> {
            ref.previewUrl?.let { AttachmentPolicy.bytesFromDataUrl(it) }
                ?: fetchAttachmentPreview?.invoke(ref.messageId, ref.attachmentId)
        }

        is ShareMediaRef.Generated -> {
            val fetcher = fetchGenerated
            val url = generatedUrl(ref.imageId)
            if (fetcher == null || url == null) {
                null
            } else {
                fetcher(url, ref.imageId, ref.fileName).takeIf { it.isFile }?.readBytes()
            }
        }
    }
}
