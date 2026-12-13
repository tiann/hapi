package app.hapi.companion.feature.chat

import android.text.format.DateFormat
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.FullTextCopyIcon
import app.hapi.companion.ui.components.FullTextCopyState
import app.hapi.companion.ui.components.rememberFullTextCopy
import app.hapi.companion.ui.components.rememberFullTextCopyOnClick
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.MessageMetadataLabels
import app.hapi.protocol.chat.VisibleChatBlock
import java.text.SimpleDateFormat
import java.time.Instant
import java.time.ZoneId
import java.util.Date
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.feature.chat.share.ShareTurnEntry
import app.hapi.companion.ui.components.HapiIcons


/**
 * The row under a message (web `MessageActions`): 20px tall, 4px between its
 * items, each a 20px button with a 14px glyph in the hint color. An agent
 * response's row reads copy, the fork options, share-a-turn, details, time; a
 * user message's runs the other way (web `align="end"`): the time, share,
 * the fork options, copy. An item with nothing to show is left out.
 *
 * @param copyText a user message's own words, already materialized: the row
 * gates on them directly and copies them as they are.
 * @param footer the assistant run closing on this row: the copy button gates
 * on [ResponseFooter.hasCopyText] alone, and the run's parts are joined only
 * by the click that copies them — a footer rebuilt for every streaming
 * revision never pays for the join.
 * @param afterEndMargin the margin the block above ends with on the web (a
 * reasoning block's `my-3`, a review card's `my-1`): the row's own `mt-1`
 * folds into it, as CSS margins of neighbours do.
 */
@Composable
internal fun MessageActionsRow(
    modifier: Modifier = Modifier,
    alignEnd: Boolean = false,
    copyText: String? = null,
    footer: ResponseFooter? = null,
    history: (@Composable () -> Unit)? = null,
    branch: (() -> Unit)? = null,
    share: (() -> Unit)? = null,
    info: (() -> Unit)? = null,
    timestamp: String? = null,
    afterEndMargin: Dp = 0.dp,
    /** Reserved in the same row as the delivered timestamp/actions. */
    sendStatus: (@Composable () -> Unit)? = null,
) {
    val copy: FullTextCopyState? = when {
        copyText != null && copyText.isNotBlank() -> rememberFullTextCopy(copyText, revertAfterMs = 1_500)
        footer != null && footer.hasCopyText -> rememberRunCopy(footer, revertAfterMs = 1_500)
        else -> null
    }
    val detailsLabel = stringResource(R.string.chat_message_details)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        // web: `mt-1` over a 20px row, unless the block above already ends
        // with a margin at least that wide.
        modifier = modifier
            .padding(top = (4.dp - afterEndMargin).coerceAtLeast(0.dp))
            .height(20.dp)
            .testTag("chat-response-actions"),
    ) {
        val copyButton: @Composable () -> Unit = {
            copy?.let { state ->
                MessageActionButton(
                    onClick = state.invoke,
                    tag = "chat-message-copy",
                    description = state.label,
                    enabled = !state.busy,
                ) {
                    // web `CopyIcon`, then a green `CheckIcon` once copied.
                    FullTextCopyIcon(state, 14.dp, contentDescription = null)
                }
            }
        }
        val shareButton: @Composable () -> Unit = {
            share?.let { ShareTurnEntry(onClick = it) }
        }
        val historyActions: @Composable () -> Unit = {
            history?.invoke()
        }
        val branchButton: @Composable () -> Unit = {
            branch?.let { onClick ->
                val branchLabel = stringResource(R.string.branch_menu)
                MessageActionButton(onClick = onClick, tag = "chat-message-branch", description = branchLabel) {
                    Icon(HapiIcons.Fork, contentDescription = null, tint = MaterialTheme.hapi.hint, modifier = Modifier.size(14.dp))
                }
            }
        }
        val infoButton: @Composable () -> Unit = {
            info?.let { onClick ->
                MessageActionButton(onClick = onClick, tag = "chat-message-info", description = detailsLabel) {
                    // web `InfoIcon`, 14px.
                    Icon(HapiIcons.Info, contentDescription = null, tint = MaterialTheme.hapi.hint, modifier = Modifier.size(14.dp))
                }
            }
        }
        val time: @Composable () -> Unit = {
            if (timestamp != null) {
                // web: the time is 10px in the hint color, 4px further in (`ml-1`).
                Text(
                    text = timestamp,
                    style = HapiTypography.caption.copy(fontSize = 10.sp, lineHeight = 10.sp, fontFeatureSettings = "tnum"),
                    color = MaterialTheme.hapi.hint,
                    modifier = Modifier
                        .padding(start = 4.dp)
                        .testTag("chat-message-time"),
                )
            }
        }
        if (alignEnd) {
            // A user message's row is the mirror image (web `align="end"`):
            // the time (or pending status), share, fork/branch, copy last.
            if (sendStatus != null) sendStatus() else time()
            shareButton()
            branchButton()
            historyActions()
            copyButton()
        } else {
            // An agent response's: copy, the fork/branch options, share, details, the time.
            copyButton()
            historyActions()
            branchButton()
            shareButton()
            infoButton()
            time()
        }
    }
}

/** Preparation stays lazy but the click captures this revision immediately. */
@Composable
private fun rememberRunCopy(footer: ResponseFooter, revertAfterMs: Long): FullTextCopyState =
    rememberFullTextCopyOnClick(
        sourceKey = footer.copyKey,
        prefersExport = footer.requiresExport,
        readSource = { footer.copyText },
        revertAfterMs = revertAfterMs,
        exportChunks = footer::copyChunks,
    )

/** An agent response's row: its footer's copy, details and time, with [history] and [share] between. */
@Composable
internal fun ResponseActions(
    footer: ResponseFooter,
    onShowDetails: (VisibleChatBlock) -> Unit,
    modifier: Modifier = Modifier,
    history: (@Composable () -> Unit)? = null,
    share: (() -> Unit)? = null,
) {
    MessageActionsRow(
        modifier = modifier,
        footer = footer,
        history = history,
        share = share,
        info = footer.detailsBlock?.let { details -> { onShowDetails(details) } },
        timestamp = rememberMessageTimestamp(footer.timestamp),
    )
}

/** Which date fields a message timestamp shows (web `formatMessageTimestamp`). */
internal enum class MessageTimestampSkeleton(val skeleton: String) {
    /** Same calendar day: time only. */
    TIME("HHmm"),

    /** Same year: month, day and time. */
    MONTH_DAY("MMMdHHmm"),

    /** Older: the full date. */
    FULL("yMMMdHHmm"),
}

internal fun messageTimestampSkeleton(epochMs: Long, nowMs: Long, zone: ZoneId): MessageTimestampSkeleton {
    val date = Instant.ofEpochMilli(epochMs).atZone(zone).toLocalDate()
    val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
    return when {
        date == today -> MessageTimestampSkeleton.TIME
        date.year == today.year -> MessageTimestampSkeleton.MONTH_DAY
        else -> MessageTimestampSkeleton.FULL
    }
}

/** Locale-ordered, always 24-hour (web uses `hourCycle: 'h23'`). */
@Composable
internal fun rememberMessageTimestamp(epochMs: Long): String {
    val locale = LocalConfiguration.current.locales[0]
    val skeleton = messageTimestampSkeleton(epochMs, System.currentTimeMillis(), ZoneId.systemDefault())
    return remember(epochMs, locale, skeleton) {
        val pattern = DateFormat.getBestDateTimePattern(locale, skeleton.skeleton)
        SimpleDateFormat(pattern, locale).format(Date(epochMs))
    }
}

/**
 * The details popup's sentences from the app's resource tables — the four
 * languages of the P6j chat strings. Web `MessageMetadata.tsx` writes these
 * labels in English; the app says them in the reader's language.
 */
@Composable
internal fun rememberMessageMetadataLabels(): MessageMetadataLabels = MessageMetadataLabels(
    duration = stringResource(R.string.chat_metadata_duration),
    model = stringResource(R.string.chat_metadata_model),
    models = stringResource(R.string.chat_metadata_models),
    modelTierSuffix = stringResource(R.string.chat_metadata_model_tier_suffix),
    tier = stringResource(R.string.chat_metadata_tier),
    messageTokens = stringResource(R.string.chat_metadata_message_tokens),
    turn = stringResource(R.string.chat_metadata_turn),
    turns = stringResource(R.string.chat_metadata_turns),
    roundTokens = stringResource(R.string.chat_metadata_round_tokens),
    cachedInput = stringResource(R.string.chat_metadata_cached_input),
    cost = stringResource(R.string.chat_metadata_cost),
    round = stringResource(R.string.chat_metadata_round),
    tokensPerSecond = stringResource(R.string.chat_metadata_tokens_per_second),
    agyTokens = stringResource(R.string.chat_metadata_agy_tokens),
    agyTokensBreakdown = stringResource(R.string.chat_metadata_agy_tokens_breakdown),
    agyInput = stringResource(R.string.chat_metadata_agy_input),
    agyOutput = stringResource(R.string.chat_metadata_agy_output),
    agyThinking = stringResource(R.string.chat_metadata_agy_thinking),
)

/**
 * Message details popup: one pre-formatted metadata line per row.
 */
@Composable
internal fun MessageMetadataDialog(
    labels: List<String>,
    onDismiss: () -> Unit,
) {
    HapiAlertDialog(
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
        confirmButton = {
            HapiDialogDismissButton(stringResource(R.string.chat_message_details_close), onClick = onDismiss)
        },
    )
}
