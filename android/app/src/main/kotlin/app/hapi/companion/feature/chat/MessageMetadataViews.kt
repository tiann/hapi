package app.hapi.companion.feature.chat

import android.text.format.DateFormat
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.FullTextCopyIcon
import app.hapi.companion.ui.components.rememberFullTextCopy
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.VisibleChatBlock
import java.text.SimpleDateFormat
import java.util.Date

/**
 * The row closing one agent response (web `MessageActions`, start-aligned):
 * copy, share, details and time. Glyphs sit in 28dp circles whose 16dp
 * artwork lines up with the prose's leading edge; Compose extends their
 * touch bounds to the 48dp minimum without padding the transcript.
 *
 * @param onShare shares the surrounding turn (prompt and response); the
 *   glyph shows only when the response has prose of its own.
 */
@Composable
internal fun ResponseActions(
    footer: ResponseFooter,
    onShowDetails: (VisibleChatBlock) -> Unit,
    modifier: Modifier = Modifier,
    onShare: (() -> Unit)? = null,
    /** Shares the turn as an image; drawn right after the text share when present. */
    onShareImage: (() -> Unit)? = null,
) {
    val copy = footer.copyText?.let { rememberFullTextCopy(it, revertAfterMs = 1_500) }
    val details = footer.detailsBlock
    val share = onShare.takeIf { footer.copyText != null }
    val leadsWithGlyph = copy != null || details != null
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = modifier
            .padding(top = if (leadsWithGlyph) 2.dp else 6.dp)
            .offset(x = if (leadsWithGlyph) (-6).dp else 0.dp)
            .testTag("chat-response-actions"),
    ) {
        if (copy != null) {
            ResponseActionGlyph(onClick = copy.invoke, enabled = !copy.busy, tag = "chat-message-copy") {
                val label = when {
                    copy.export -> copy.label
                    copy.copied -> stringResource(R.string.code_copied)
                    else -> stringResource(R.string.code_copy)
                }
                FullTextCopyIcon(copy, 16.dp, contentDescription = label)
            }
        }
        if (share != null) {
            ResponseActionGlyph(onClick = share, tag = "chat-message-share") {
                Icon(
                    painterResource(R.drawable.ic_sym_share),
                    contentDescription = stringResource(R.string.chat_message_share),
                    tint = MaterialTheme.hapi.textSecondary,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
        if (onShareImage != null) {
            ResponseActionGlyph(onClick = onShareImage, tag = "chat-share-turn") {
                Icon(
                    painterResource(R.drawable.ic_sym_image),
                    contentDescription = stringResource(R.string.chat_share_turn),
                    tint = MaterialTheme.hapi.textSecondary,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
        if (details != null) {
            ResponseActionGlyph(onClick = { onShowDetails(details) }, tag = "chat-message-info") {
                Icon(
                    painterResource(R.drawable.ic_sym_info),
                    contentDescription = stringResource(R.string.chat_message_details),
                    tint = MaterialTheme.hapi.textSecondary,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
        Text(
            text = rememberMessageTimestamp(footer.timestamp),
            style = HapiTypography.caption.copy(fontFeatureSettings = "tnum"),
            color = MaterialTheme.hapi.hint,
            modifier = Modifier
                .padding(start = if (leadsWithGlyph) 4.dp else 0.dp)
                .testTag("chat-message-time"),
        )
    }
}

/**
 * One 28dp circular glyph button in a message action row: the 16dp artwork
 * lines up with the prose's leading edge, and Compose extends the touch
 * bounds to the 48dp minimum without padding the transcript. Shared by the
 * response row (copy / share / details) and the fork / rewind row.
 */
@Composable
internal fun ResponseActionGlyph(
    onClick: () -> Unit,
    tag: String,
    enabled: Boolean = true,
    content: @Composable () -> Unit,
) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(28.dp)
            .clip(CircleShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag(tag),
    ) { content() }
}

/**
 * Time of day only, always 24-hour: the row stays short, and the date is
 * rarely what a reader wants from it.
 */
@Composable
private fun rememberMessageTimestamp(epochMs: Long): String {
    val locale = LocalConfiguration.current.locales[0]
    return remember(epochMs, locale) {
        val pattern = DateFormat.getBestDateTimePattern(locale, "HHmm")
        SimpleDateFormat(pattern, locale).format(Date(epochMs))
    }
}

/**
 * Message details popup: one pre-formatted metadata line per row.
 */
@Composable
internal fun MessageMetadataDialog(
    labels: List<String>,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.chat_message_details)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                labels.forEach { label ->
                    Text(
                        label,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }
            }
        },
        confirmButton = {},
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(stringResource(R.string.chat_message_details_close))
            }
        },
    )
}
