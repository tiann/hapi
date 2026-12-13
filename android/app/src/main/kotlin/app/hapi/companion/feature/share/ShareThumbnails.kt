package app.hapi.companion.feature.share

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import coil.compose.AsyncImage
import java.io.File

/**
 * Share-picker thumbnail for image attachments — the Android twin of the web
 * share preview (`web/src/routes/share/index.tsx`: `h-16 w-16 rounded
 * object-cover` for the first image, a neutral tile otherwise). Non-image
 * attachments keep the plain filename/size row.
 */
internal object ShareThumbnails {

    /** 64dp, the web's `h-16 w-16`. */
    val SIZE = 64.dp

    /** Corner radius of the web's `rounded` tile. */
    val CORNER = 8.dp

    const val TAG_THUMBNAIL = "share-thumbnail"
    const val TAG_FALLBACK = "share-thumbnail-fallback"

    /** Web `file.type.startsWith('image/')`. */
    fun isImage(file: SharedFile): Boolean = file.mimeType.startsWith("image/")

    /**
     * The Coil model for one attachment's thumbnail, or null when the row gets
     * no thumbnail at all (non-images keep the current layout).
     *
     * The inbox's copied payload wins: it is the durable bytes the chat will
     * upload, and it outlives the share intent's URI grant. While the copy is
     * still running (or failed) the provider URI is offered instead — the
     * grant usually still covers it in-session, and an unreadable URI lands on
     * [ShareThumbnailFallback] rather than an empty tile.
     */
    fun model(root: File, batchId: String, file: SharedFile): Any? {
        if (!isImage(file)) return null
        val payload = ShareInbox.payloadFile(root, batchId, file.id)
        return if (payload.isFile) payload else file.sourceUri
    }
}

/**
 * One attachment's 64dp thumbnail. [model] null (an image whose bytes cannot be
 * resolved) renders the fallback tile directly; a load failure flips to the
 * same tile, so the picker never shows an empty square.
 */
@Composable
internal fun ShareFileThumbnail(model: Any?) {
    var failed by remember(model) { mutableStateOf(false) }
    if (model == null || failed) {
        ShareThumbnailFallback()
        return
    }
    AsyncImage(
        model = model,
        // Decorative: the row's headline already names the file.
        contentDescription = null,
        contentScale = ContentScale.Crop,
        onError = { failed = true },
        modifier = Modifier
            .size(ShareThumbnails.SIZE)
            .clip(RoundedCornerShape(ShareThumbnails.CORNER))
            .testTag(ShareThumbnails.TAG_THUMBNAIL),
    )
}

/** The web's neutral tile: same box, a drawn picture glyph (no asset needed). */
@Composable
internal fun ShareThumbnailFallback() {
    val hint = MaterialTheme.colorScheme.onSurfaceVariant
    Surface(
        color = MaterialTheme.colorScheme.surfaceVariant,
        shape = RoundedCornerShape(ShareThumbnails.CORNER),
        modifier = Modifier
            .size(ShareThumbnails.SIZE)
            .testTag(ShareThumbnails.TAG_FALLBACK),
    ) {
        Box(contentAlignment = Alignment.Center) {
            Canvas(Modifier.size(28.dp)) {
                val stroke = Stroke(width = 2.dp.toPx())
                val inset = 1.dp.toPx()
                val frame = Rect(inset, inset * 2, size.width - inset, size.height - inset)
                drawRoundRect(
                    color = hint,
                    topLeft = frame.topLeft,
                    size = Size(frame.width, frame.height),
                    cornerRadius = androidx.compose.ui.geometry.CornerRadius(3.dp.toPx()),
                    style = stroke,
                )
                // Sun + ridge: the picture-in-a-frame shorthand.
                drawCircle(
                    color = hint,
                    radius = frame.height * 0.11f,
                    center = Offset(frame.left + frame.width * 0.32f, frame.top + frame.height * 0.34f),
                )
                val ridge = Path().apply {
                    moveTo(frame.left + frame.width * 0.12f, frame.bottom - frame.height * 0.12f)
                    lineTo(frame.left + frame.width * 0.42f, frame.top + frame.height * 0.52f)
                    lineTo(frame.left + frame.width * 0.62f, frame.bottom - frame.height * 0.3f)
                    lineTo(frame.left + frame.width * 0.78f, frame.top + frame.height * 0.64f)
                    lineTo(frame.right - frame.width * 0.1f, frame.bottom - frame.height * 0.12f)
                }
                drawPath(ridge, color = hint, style = stroke)
            }
        }
    }
}