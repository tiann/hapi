package app.hapi.companion.feature.chat.share

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import app.hapi.companion.R
import app.hapi.companion.feature.chat.stableId
import app.hapi.companion.ui.components.textShareIntent
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.VisibleChatBlock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/** Prepared full-resolution PNG plus its GPU-safe preview bitmap and text fallback. */
internal data class PreparedCard(
    val imageFile: java.io.File,
    val preview: Bitmap,
    val plainText: String,
)

/**
 * Share-one-turn dialog: renders the anchored question-and-answer turn to a
 * card image, previews a GPU-safe bitmap of it, and hands the full-resolution
 * PNG to the system share panel. When the image cannot be produced or no target
 * accepts images, the turn's plain text goes out instead — as a UTF-8 file when
 * it is too large for Binder.
 *
 * The turn and its session header facts are frozen when the dialog opens
 * ([ShareTurnCapture]). While a session is running, live transcript rebuilds
 * and SSE metadata updates (title, model, relative timestamps) must not clear
 * the preview, disable Share, or restart rendering.
 */
@Composable
internal fun ShareTurnDialog(
    target: VisibleChatBlock,
    blocks: List<VisibleChatBlock>,
    info: ShareTurnSessionInfo?,
    onDismiss: () -> Unit,
    nowMs: () -> Long = System::currentTimeMillis,
    ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    renderCard: (ShareTurnCapture) -> Bitmap = ::renderCapturedCard,
    onPrepared: ((PreparedCard?) -> Unit)? = null,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val footerString = stringResource(R.string.chat_share_turn_footer)
    val chooserTitle = stringResource(R.string.chat_share_turn)
    val targetId = target.stableId
    val capturedAtMs = remember(targetId) { nowMs() }
    val capture = remember(targetId) {
        ShareTurnCapture.open(
            target = target,
            blocks = blocks,
            info = info,
            buildCaption = { buildCaption(context, it, capturedAtMs) },
            footerText = footerString,
        )
    }
    val segments = capture.segments
    val plainText = capture.plainText
    val title = capture.title

    var prepared by remember(targetId) { mutableStateOf<PreparedCard?>(null) }
    var preparing by remember(targetId) { mutableStateOf(segments.isNotEmpty()) }
    var failure by remember(targetId) { mutableStateOf(false) }

    LaunchedEffect(targetId, capture) {
        if (segments.isEmpty()) return@LaunchedEffect
        prepared = null
        preparing = true
        failure = false
        val card = try {
            prepareStagedShare(
                io = ioDispatcher,
                render = { renderCard(capture) },
                store = { fullBitmap ->
                    ShareCardBitmap.writePng(
                        context,
                        fullBitmap,
                        ShareTurnFileNames.shareImageFileName(title, capturedAtMs),
                    )
                },
                finish = { fullBitmap, file ->
                    PreparedCard(
                        imageFile = file,
                        preview = ShareCardBitmap.toPreviewBitmap(fullBitmap),
                        plainText = plainText,
                    )
                },
                releaseRendered = { fullBitmap ->
                    if (!fullBitmap.isRecycled) fullBitmap.recycle()
                },
                releaseFinished = { finished ->
                    if (!finished.preview.isRecycled) finished.preview.recycle()
                },
            )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        } catch (_: OutOfMemoryError) {
            null
        }
        prepared = card
        preparing = false
        failure = card == null
        onPrepared?.invoke(card)
    }

    fun shareText() {
        scope.launch {
            try {
                val send = textShareIntent(context, plainText).apply {
                    putExtra(Intent.EXTRA_TITLE, title)
                }
                context.startActivity(Intent.createChooser(send, chooserTitle))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Nothing to hand the text to, or the launch was refused.
                failure = true
            }
        }
    }

    fun shareImage(card: PreparedCard) {
        try {
            val uri = FileProvider.getUriForFile(context, context.packageName + ".attachments", card.imageFile)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "image/png"
                putExtra(Intent.EXTRA_STREAM, uri)
                putExtra(Intent.EXTRA_TITLE, title)
                clipData = ClipData.newRawUri("HAPI", uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(Intent.createChooser(send, chooserTitle))
        } catch (_: Exception) {
            // No target takes the image, or the file cannot be handed out:
            // the turn's text goes instead.
            shareText()
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(chooserTitle) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                when {
                    segments.isEmpty() -> Text(
                        stringResource(R.string.chat_share_turn_empty),
                        style = MaterialTheme.typography.bodyMedium,
                    )

                    preparing -> Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(
                            Modifier.size(14.dp),
                            strokeWidth = 1.5.dp,
                            color = MaterialTheme.hapi.textSecondary,
                        )
                        Text(
                            stringResource(R.string.chat_share_turn_preparing),
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }

                    else -> {
                        prepared?.let { card ->
                            val previewImage = remember(card) { card.preview.asImageBitmap() }
                            Image(
                                bitmap = previewImage,
                                contentDescription = null,
                                contentScale = ContentScale.FillWidth,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(max = 384.dp)
                                    .verticalScroll(rememberScrollState()),
                            )
                        }
                        if (failure) {
                            Text(
                                stringResource(R.string.chat_share_turn_error),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.error,
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val card = prepared
                    when {
                        card != null -> shareImage(card)
                        segments.isNotEmpty() -> shareText()
                        else -> onDismiss()
                    }
                },
                enabled = segments.isNotEmpty() && !preparing,
            ) {
                Text(
                    stringResource(
                        if (preparing) R.string.chat_share_turn_preparing
                        else R.string.chat_share_turn_share,
                    ),
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(stringResource(R.string.chat_message_details_close))
            }
        },
    )
}

/** Render a frozen [ShareTurnCapture] at full export resolution. */
private fun renderCapturedCard(capture: ShareTurnCapture): Bitmap {
    val layout = ShareCardLayout.layoutShareCard(
        title = capture.title,
        metadataLabels = capture.caption,
        segments = capture.segments,
        measurer = ShareCardBitmap.createMeasurer(),
        metrics = ShareCardMetrics(width = ShareCardBitmap.CARD_WIDTH_PX.toFloat()),
        footerText = capture.footerText,
    )
    return ShareCardBitmap.renderBitmap(layout)
}

/** Caption entries under the card title, with localized time wording. */
private fun buildCaption(
    context: Context,
    info: ShareTurnSessionInfo,
    nowMs: Long,
): List<String> {
    return ShareTurnMetadata.buildLabels(
        info = info,
        formatRelativeTime = { thenMs ->
            when (val bucket = ShareTurnMetadata.classifyRelativeTime(nowMs, thenMs)) {
                ShareRelativeTime.JustNow -> context.getString(R.string.chat_share_turn_just_now)
                is ShareRelativeTime.MinutesAgo ->
                    context.getString(R.string.chat_share_turn_minutes_ago, bucket.minutes)

                is ShareRelativeTime.HoursAgo ->
                    context.getString(R.string.chat_share_turn_hours_ago, bucket.hours)

                is ShareRelativeTime.DaysAgo ->
                    context.getString(R.string.chat_share_turn_days_ago, bucket.days)
                is ShareRelativeTime.AbsoluteDate -> ShareTurnMetadata.formatAbsoluteDate(bucket)
                null -> ""
            }
        },
        formatTimestamp = { thenMs ->
            ShareTurnMetadata.formatTimestamp(thenMs, java.time.ZoneId.systemDefault(), java.util.Locale.getDefault())
        },
    )
}
