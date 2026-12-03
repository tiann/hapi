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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import app.hapi.companion.R
import app.hapi.companion.ui.components.textShareIntent
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.VisibleChatBlock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Prepared card image plus the text fallback for the same turn. */
private data class PreparedCard(
    val imageFile: java.io.File,
    val image: Bitmap,
    val plainText: String,
)

/**
 * Share-one-turn dialog: renders the anchored question-and-answer turn to a
 * card image, previews it, and hands it to the system share panel. When the
 * image cannot be produced or no target accepts images, the turn's plain
 * text goes out instead — as a UTF-8 file when it is too large for Binder.
 *
 * The turn is captured when the dialog opens ([ShareTurnCapture]). The
 * transcript rebuilds its block list while a session is running; those
 * updates must not clear the preview, disable Share, or restart the
 * rendering of a turn that is already complete.
 */
@Composable
internal fun ShareTurnDialog(
    target: VisibleChatBlock,
    blocks: List<VisibleChatBlock>,
    info: ShareTurnSessionInfo?,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val capture = remember(target) { ShareTurnCapture.open(target, blocks) }
    val segments = capture.segments
    val plainText = capture.plainText
    val title = info?.title.orEmpty().ifEmpty { ShareTurnFileNames.FALLBACK_TITLE }
    val caption = remember(info, context) {
        info?.let { buildCaption(context, it) }.orEmpty()
    }
    val footerText = stringResource(R.string.chat_share_turn_footer)
    val chooserTitle = stringResource(R.string.chat_share_turn)

    var prepared by remember(target) { mutableStateOf<PreparedCard?>(null) }
    var preparing by remember(target) { mutableStateOf(segments.isNotEmpty()) }
    var failure by remember(target) { mutableStateOf(false) }

    LaunchedEffect(target, segments, title, caption, footerText) {
        if (segments.isEmpty()) return@LaunchedEffect
        prepared = null
        preparing = true
        failure = false
        val card = try {
            prepareStagedShare(
                render = {
                    val layout = ShareCardLayout.layoutShareCard(
                        title = title,
                        metadataLabels = caption,
                        segments = segments,
                        measurer = ShareCardBitmap.createMeasurer(),
                        metrics = ShareCardMetrics(width = ShareCardBitmap.CARD_WIDTH_PX.toFloat()),
                        footerText = footerText,
                    )
                    ShareCardBitmap.renderBitmap(layout)
                },
                store = { bitmap ->
                    ShareCardBitmap.writePng(
                        context,
                        bitmap,
                        ShareTurnFileNames.shareImageFileName(title, System.currentTimeMillis()),
                    )
                },
                finish = { bitmap, file -> PreparedCard(file, bitmap, plainText) },
            )
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
        prepared = card
        preparing = false
        failure = card == null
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
                            Image(
                                bitmap = card.image.asImageBitmap(),
                                contentDescription = null,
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

/** Caption entries under the card title, with localized time wording. */
private fun buildCaption(context: Context, info: ShareTurnSessionInfo): List<String> {
    val now = System.currentTimeMillis()
    return ShareTurnMetadata.buildLabels(
        info = info,
        formatRelativeTime = { thenMs ->
            when (val bucket = ShareTurnMetadata.classifyRelativeTime(now, thenMs)) {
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
