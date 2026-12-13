package app.hapi.companion.feature.chat.attachments

import android.graphics.BitmapFactory
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.CancellationException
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
 * Fetch-then-decode thumbnail for an attachment whose inline preview the
 * message page left out (`hasPreview`): the bytes are asked for once the row
 * composes — a LazyColumn only composes what is near the viewport, which is
 * the laziness web gets from its `IntersectionObserver` — and decoded with the
 * same downsample cap as [rememberPreviewImage], so a full-size camera photo
 * cannot take the heap with it. No bytes (404, an older hub, offline) decode
 * to [PreviewImage.Unavailable], which the bubble renders as its chip.
 */
@Composable
fun rememberLazyPreviewImage(
    messageId: String,
    attachmentId: String,
    fetch: (suspend (messageId: String, attachmentId: String) -> ByteArray?)?,
    maxDimension: Int = 512,
): State<PreviewImage> = produceState<PreviewImage>(
    initialValue = PreviewImage.Loading,
    messageId,
    attachmentId,
    fetch,
) {
    if (fetch == null) {
        value = PreviewImage.Unavailable
        return@produceState
    }
    val bytes = try {
        fetch(messageId, attachmentId)
    } catch (cancellation: CancellationException) {
        throw cancellation
    } catch (_: Exception) {
        null
    }
    if (bytes == null || bytes.isEmpty()) {
        value = PreviewImage.Unavailable
        return@produceState
    }
    value = withContext(Dispatchers.Default) {
        decodeDownsampled(bytes, maxDimension)?.let { PreviewImage.Ready(it) } ?: PreviewImage.Unavailable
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
 * Full-resolution decode of a wire `previewUrl` for the zoomable viewer:
 * bubble thumbnails are downsampled to the 512 px cap, but zooming (the web
 * viewer shows the original) wants the source pixels. Compose this only while
 * the viewer is open; the caller falls back to its thumbnail when null.
 */
@Composable
fun rememberFullPreviewImage(previewUrl: String?): State<ImageBitmap?> =
    produceState<ImageBitmap?>(initialValue = null, previewUrl) {
        if (previewUrl == null) return@produceState
        value = withContext(Dispatchers.Default) {
            val bytes = AttachmentPolicy.bytesFromDataUrl(previewUrl)
            try {
                bytes?.let { BitmapFactory.decodeByteArray(it, 0, it.size) }?.asImageBitmap()
            } catch (_: OutOfMemoryError) {
                null
            }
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
