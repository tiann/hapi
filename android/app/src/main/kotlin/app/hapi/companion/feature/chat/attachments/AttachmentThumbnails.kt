package app.hapi.companion.feature.chat.attachments

import android.graphics.BitmapFactory
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Async decode outcome for a wire `previewUrl` thumbnail. */
sealed interface PreviewImage {
    /** Decode still running — render a neutral placeholder. */
    data object Loading : PreviewImage

    data class Ready(val bitmap: ImageBitmap) : PreviewImage

    /** Not a data URL / undecodable — fall back to the filename chip. */
    data object Unavailable : PreviewImage
}

/**
 * Decode an `AttachmentMetadata.previewUrl` data URL into a bubble thumbnail.
 *
 * Android-authored previews are ≤ 512 px JPEGs, but web-authored ones embed
 * the full original (up to 5 MB), so the decode downsamples to [maxDimension]
 * and runs off the main thread.
 */
@Composable
fun rememberPreviewImage(previewUrl: String?, maxDimension: Int = 512): State<PreviewImage> =
    produceState<PreviewImage>(initialValue = PreviewImage.Loading, previewUrl) {
        if (previewUrl == null) {
            value = PreviewImage.Unavailable
            return@produceState
        }
        value = withContext(Dispatchers.Default) {
            val bytes = AttachmentPolicy.bytesFromDataUrl(previewUrl)
            val bitmap = bytes?.let { decodeDownsampled(it, maxDimension) }
            if (bitmap != null) PreviewImage.Ready(bitmap) else PreviewImage.Unavailable
        }
    }

/**
 * Synchronous decode for composer chip thumbs — [ComposerAttachmentUi.previewBytes]
 * are preparer-made ≤ 512 px JPEGs, cheap enough to decode inline.
 */
@Composable
fun rememberChipThumbnail(previewBytes: ByteArray?): ImageBitmap? = remember(previewBytes) {
    previewBytes?.let { decodeDownsampled(it, AttachmentPolicy.PREVIEW_MAX_DIMENSION) }
}

/**
 * High-resolution decode of a wire `previewUrl` for the zoomable viewer:
 * bubble thumbnails are downsampled to the 512 px cap, but zooming wants crisp
 * pixels while still bounding giant web-authored images below GPU texture and
 * Canvas bitmap limits (keeps 1:1 up to 4095 px via `MAX_IMAGE_DIMENSION`).
 * Compose this only while the viewer is open; the caller falls back to its
 * thumbnail when null.
 */
@Composable
fun rememberFullPreviewImage(previewUrl: String?): State<ImageBitmap?> =
    produceState<ImageBitmap?>(initialValue = null, previewUrl) {
        if (previewUrl == null) return@produceState
        value = withContext(Dispatchers.Default) {
            val bytes = AttachmentPolicy.bytesFromDataUrl(previewUrl)
            bytes?.let { decodeDownsampled(it, AttachmentPolicy.MAX_IMAGE_DIMENSION) }
        }
    }

private fun decodeDownsampled(bytes: ByteArray, maxDimension: Int): ImageBitmap? {
    return try {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        val options = BitmapFactory.Options().apply {
            inSampleSize = AttachmentPolicy.sampleSizeFor(bounds.outWidth, bounds.outHeight, maxDimension)
        }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)?.asImageBitmap()
    } catch (_: Exception) {
        null
    } catch (_: OutOfMemoryError) {
        null
    }
}
