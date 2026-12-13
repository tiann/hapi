package app.hapi.companion.feature.chat

import androidx.annotation.StringRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredHeight
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.rememberSpinnerTurns
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens

/** What is happening to a row the agent does not have yet (web `UserSendPhase`, plus the words it says while a delivery is still settling). */
internal enum class SendPhase(@StringRes val label: Int) {
    /** The send failed on the way (a failed row is a message of the thread, not a waiting one). */
    Failed(R.string.send_status_failed),
    /** On its way: until the agent takes it, "sending" is the honest word. */
    Sending(R.string.send_status_sending),
    /** The agent is working on a turn that was already under way when the hub took it. */
    Waiting(R.string.pending_row_waiting),
    /** The agent is free and has not taken it: it is not on its way, and goes out only when it is sent. */
    Parked(R.string.pending_row_parked),
    /**
     * A steer for this row was asked for and its request is still out (web
     * `steerPending` → `queuedMessages.steerRequesting`). Not a settled word:
     * the mark keeps turning until the hub answers.
     */
    SteerRequesting(R.string.pending_row_steer_requesting),
    /** The hub holds the row for a turn it is dispatching (web `deliveryPending` → `queuedMessages.deliveryPending`). */
    DeliveryPending(R.string.pending_row_delivery_pending),
    /** The row waits for a compaction to make room for it (web `waitingForCompaction` → `queuedMessages.compactionPending`). */
    CompactionPending(R.string.pending_row_compaction_pending),
    /** Its delivery could not be made out and is not still confirming (web `needsResolution` → `queuedMessages.steerOutcomeUnknown`). */
    OutcomeUnknown(R.string.pending_row_unknown),
}

/**
 * What a waiting row's line says (web `getUserSendStatusKey`): only a row
 * the hub already has can be parked, or waiting behind an active turn.
 * Agent busy alone does not make it wait: the hub can report thinking the
 * moment a prompt is queued.
 *
 * A row still on this device's wire says `sending` regardless of other flags.
 * Otherwise unsettled delivery states precede the settled words: a compaction
 * ([waitingForCompaction]), then a dispatch under way ([deliveryPending]),
 * then an outcome to resolve ([QueuedRowUi.indeterminate]), then a steer
 * still being asked for ([steerPending], the one the row does not carry
 * yet; a caller that does not know it passes false, which leaves the
 * settled words).
 */
internal fun sendPhaseOf(
    row: QueuedRowUi,
    agentBusy: Boolean,
    steerPending: Boolean = false,
    deliveryPending: Boolean = false,
    waitingForCompaction: Boolean = false,
): SendPhase = when {
    row.sending -> SendPhase.Sending
    waitingForCompaction -> SendPhase.CompactionPending
    deliveryPending -> SendPhase.DeliveryPending
    row.indeterminate -> SendPhase.OutcomeUnknown
    steerPending -> SendPhase.SteerRequesting
    row.parked -> SendPhase.Parked
    row.queued && agentBusy -> SendPhase.Waiting
    else -> SendPhase.Sending
}

/** Which surface the line is drawn on: a prompt's bubble in its own colours, or the pending panel's row. */
internal enum class SendLineSurface { Bubble, Panel }

/** The web's `text-[11px] leading-4`: what a send line is written in. */
internal val sendLineStyle: TextStyle =
    HapiTypography.wholeLines(HapiTypography.caption.copy(fontSize = 11.sp, lineHeight = 16.sp))

/** The web's `text-sm leading-none font-semibold`: a row's ↻ and ↑, 14px of text in a 14px box. */
internal val sendGlyphStyle: TextStyle =
    HapiTypography.wholeLines(HapiTypography.caption.copy(fontSize = 14.sp, lineHeight = 14.sp)).copy(fontWeight = FontWeight.SemiBold)

/** The colour the line and its buttons take on [surface]: the bubble's own text colour at 60%, or the panel's hint. */
@Composable
internal fun sendLineInk(surface: SendLineSurface): Color = when (surface) {
    SendLineSurface.Bubble -> MaterialTheme.hapiTokens.chatUserFg.copy(alpha = 0.6f)
    SendLineSurface.Panel -> MaterialTheme.hapiTokens.hint
}

/** "Send" on a parked row takes the link colour in the panel; on a bubble it is as its neighbours are. */
@Composable
internal fun sendWordInk(surface: SendLineSurface): Color = when (surface) {
    SendLineSurface.Bubble -> sendLineInk(surface)
    SendLineSurface.Panel -> MaterialTheme.hapiTokens.link
}

/** How the line's parts sit: `gap-2` before what can be done, `gap-1.5` inside what is said. */
private val lineGap = 8.dp
private val saidGap = 6.dp

/**
 * The line under the text of a row the agent does not have yet (web
 * `UserSendLine`): what is happening to the message and, at the end of the
 * same line, what can still be done with it. The line is as wide as the
 * bubble, so the buttons cost the text no room: a long message wraps at the
 * width of the bubble and not at the width of what is left beside it.
 *
 * On a bubble the line is 16 high and its buttons overhang it above and
 * below, so the reach under a finger is a full 32 while a bubble gains one
 * line only.
 *
 * Asked how wide it is, it is as wide as its parts — the bubble grows for it,
 * up to its cap (web `w-fit`). Told how wide to be, it takes that and the
 * words give way first — they are measured last — so that the buttons keep
 * their room at the end of the line (`ml-auto`).
 */
@Composable
internal fun UserSendLine(
    phase: SendPhase,
    surface: SendLineSurface,
    modifier: Modifier = Modifier,
    /** Why a failed send failed, after the word for it (web `getSendFailure`); null says nothing. */
    failure: String? = null,
    /** Retries the failed send from its row. */
    onRetry: (() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit,
) {
    val failed = phase == SendPhase.Failed
    val colour = if (failed) HapiPalette.red500 else sendLineInk(surface)
    val words = stringResource(phase.label)
    // One run of text that truncates as a whole: the word, then — at 70% — why.
    // A recovered send can have an empty reason (e.g. it was too old to replay).
    val said = buildAnnotatedString {
        append(words)
        if (!failure.isNullOrEmpty()) withStyle(SpanStyle(color = colour.copy(alpha = 0.7f))) { append(" · "); append(failure) }
    }
    // The parts, in the order the web's flex row holds them.
    val mark: @Composable () -> Unit = { SendStatusIcon(phase, colour) }
    val saidSlot: @Composable () -> Unit = {
        Text(
            text = said,
            style = sendLineStyle,
            color = colour,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.testTag("user-send-words").semantics { contentDescription = said.text },
        )
    }
    // `shrink-0 font-medium`, underlined: the way to say the message again from here.
    val call: (() -> Unit)? = onRetry?.takeIf { failed }
    var retry: (@Composable () -> Unit)? = null
    if (call != null) {
        retry = @Composable {
            val label = stringResource(R.string.send_action_retry)
            Text(
                text = label,
                style = sendLineStyle.copy(fontWeight = FontWeight.Medium, textDecoration = TextDecoration.Underline),
                color = colour,
                maxLines = 1,
                modifier = Modifier
                    .testTag("send-retry")
                    .clickable(role = Role.Button, onClick = call)
                    .semantics { contentDescription = label; role = Role.Button },
            )
        }
    }
    val done: @Composable () -> Unit = {
        Row(
            Modifier.testTag("user-send-actions"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            content = actions,
        )
    }
    Layout(
        contents = listOfNotNull(mark, saidSlot, retry, done),
        // `mt-1`: 4px under the text or the attachments.
        modifier = modifier.padding(top = 4.dp).testTag("user-send-line"),
    ) { slots, constraints ->
        // One part in each slot, as they were given.
        val parts = slots.map { it.single() }
        val markM = parts[0]
        val wordsM = parts[1]
        val againM = parts.getOrNull(2)?.takeIf { parts.size == 4 }
        val doneM = parts.last()
        val tight = saidGap.roundToPx()
        val gap = lineGap.roundToPx()
        val free = Constraints(maxWidth = constraints.maxWidth)
        // What can be done keeps its room, and so does the retry; the mark is what it is.
        val doneP = doneM.measure(free)
        val againP = againM?.measure(Constraints(maxWidth = (constraints.maxWidth - doneP.width - gap).coerceAtLeast(0)))
        val markP = markM.measure(Constraints())
        val kept = doneP.width + gap + (againP?.let { it.width + tight } ?: 0) + markP.width + tight
        // The words have what is left, and say less if that is not enough for all of it.
        val wordsP = wordsM.measure(Constraints(maxWidth = (constraints.maxWidth - kept).coerceAtLeast(0)))
        val width = maxOf(constraints.minWidth, kept + wordsP.width)
        val height = 16.dp.roundToPx()
        layout(width, height) {
            var x = 0
            markP.placeRelative(x, (height - markP.height) / 2)
            x += markP.width + tight
            wordsP.placeRelative(x, (height - wordsP.height) / 2)
            if (againP != null) {
                againP.placeRelative(x + wordsP.width + tight, (height - againP.height) / 2)
            }
            doneP.placeRelative(width - doneP.width, (height - doneP.height) / 2)
        }
    }
}

/** The mark next to the words (`UserSendStatus` on the web). */
@Composable
internal fun SendStatusIcon(phase: SendPhase, ink: Color) {
    when (phase) {
        SendPhase.Failed -> Icon(
            HapiIcons.X, contentDescription = null, tint = ink,
            modifier = Modifier.size(14.dp).testTag("send-status-icon"),
        )
        // Web `settledWords`: everything but `sending` and `steerRequesting`
        // takes the clock; those two keep the spinner turning.
        SendPhase.SteerRequesting -> SendingSpinner(Modifier.size(12.dp).testTag("send-spinner"), ink)
        SendPhase.Sending -> SendingSpinner(Modifier.size(12.dp).testTag("send-spinner"), ink)
        SendPhase.Waiting, SendPhase.Parked, SendPhase.DeliveryPending, SendPhase.CompactionPending, SendPhase.OutcomeUnknown -> Icon(
            HapiIcons.QueueClock, contentDescription = null, tint = ink,
            modifier = Modifier.size(14.dp).testTag("send-status-icon"),
        )
    }
}

/**
 * The web's spinner (`UserSendStatus.tsx`): a ring at 30% and a quarter of it
 * whole — its svg as it is, in a 16-box shown at 12 — turning once a second,
 * in a straight line (Tailwind's `animate-spin`).
 */
@Composable
private fun SendingSpinner(modifier: Modifier, tint: Color) {
    // P6f: one turn a second, and a still ring under reduced motion.
    val turn = rememberSpinnerTurns(label = "send-spinner")
    Icon(imageVector = HapiIcons.Spinner, contentDescription = null, tint = tint, modifier = modifier.rotate(turn))
}

/**
 * A button of a send line, in the size and shape of the pending panel's (web
 * `ROW_BUTTON_CLASS`, `BUBBLE_BUTTON_CLASS`): a 32px square for a finger with
 * a 14px glyph, at 40% while disabled. [overhang] is the bubble's: the button
 * is laid out 32 tall on a line 16 high, centred on it.
 */
@Composable
internal fun SendLineButton(
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
    tag: String,
    ink: Color,
    overhang: Boolean,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Box(
        modifier
            .then(if (overhang) Modifier.height(16.dp).requiredHeight(32.dp).width(32.dp) else Modifier.size(32.dp))
            .clip(RoundedCornerShape(4.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag(tag)
            .semantics(mergeDescendants = true) {
                contentDescription = label
                role = Role.Button
                if (!enabled) disabled()
            }
            .alpha(if (enabled) 1f else 0.4f),
        contentAlignment = Alignment.Center,
    ) { content() }
}

/**
 * A button in words where its neighbours have an icon: "Send" on a parked row
 * (web `ROW_WORD_BUTTON_CLASS`, `BUBBLE_WORD_BUTTON_CLASS`). The height, the
 * overhang and the reach under a finger are those of the icon buttons beside
 * it.
 */
@Composable
internal fun SendLineWordButton(
    text: String,
    onClick: () -> Unit,
    tag: String,
    ink: Color,
    overhang: Boolean,
) {
    Box(
        Modifier
            .then(if (overhang) Modifier.height(16.dp).requiredHeight(32.dp) else Modifier.height(32.dp))
            .clip(RoundedCornerShape(4.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .testTag(tag)
            .semantics(mergeDescendants = true) { contentDescription = text; role = Role.Button }
            // `px-2.5` where a finger does the tapping.
            .padding(horizontal = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text = text, style = sendLineStyle.copy(fontWeight = FontWeight.SemiBold), color = ink, maxLines = 1)
    }
}

/**
 * Web `cancelLabel`: a send still on this device is stopped, not cancelled;
 * a prompt a task inserted is skipped, not cancelled (the task moves on, and
 * the history lists the prompt as cancelled — web `queuedMessages.skipTaskPrompt`).
 */
@Composable
internal fun cancelLabel(row: QueuedRowUi): String = stringResource(
    when {
        row.fromTask -> R.string.pending_action_skip_task_prompt
        row.sending -> R.string.send_action_cancel_sending
        else -> R.string.pending_action_cancel
    },
)

/**
 * What a message the agent does not have yet offers, in the web's order
 * (`UserSendActions`, `WaitingRow`): ↻ when its delivery could not be made
 * out; ⚡ while the agent runs a turn that takes steering; then ↑ "send now"
 * — a button in words on a parked row — where nothing is running to deliver
 * it into; then ✎, which hands the text back, and ✕, which is last, at the
 * edge, and red.
 */
@Composable
internal fun RowScope.WaitingRowActions(
    row: QueuedRowUi,
    surface: SendLineSurface,
    onSteer: (String) -> Unit,
    onDeliverNow: (String) -> Unit,
    onRetry: (String) -> Unit,
    onEdit: (String) -> Unit,
    onCancel: (String) -> Unit,
) {
    val overhang = surface == SendLineSurface.Bubble
    val ink = sendLineInk(surface)
    val requestingSteer = !row.sending && row.steerPending && !row.waitingForCompaction && !row.deliveryPending
    when {
        row.indeterminate -> SendLineButton(
            stringResource(R.string.pending_action_retry), row.canAct && !row.steerPending, { onRetry(row.id) }, "pending-row-retry", ink, overhang,
        ) {
            // The web's ↻: the font's own glyph, as on it.
            Text(text = "↻", style = sendGlyphStyle, color = ink)
        }
        row.canSteer || requestingSteer -> SendLineButton(
            stringResource(R.string.pending_action_steer), !row.steerPending, { onSteer(row.id) }, "pending-row-steer", ink, overhang,
        ) {
            Icon(HapiIcons.QueueSteer, contentDescription = null, tint = ink, modifier = Modifier.size(14.dp))
        }
        // Not on its way: the agent is free and left it in the queue (a stop), or the session is
        // not there to take it. It is sent from its row, by words and not by an arrow.
        row.canDeliverNow && row.parked -> SendLineWordButton(
            text = stringResource(if (row.resumeToSend) R.string.pending_action_resume_and_send else R.string.pending_action_send_parked),
            onClick = { onDeliverNow(row.id) },
            tag = "pending-row-parked-send",
            ink = sendWordInk(surface),
            overhang = overhang,
        )
        row.canDeliverNow -> SendLineButton(
            stringResource(R.string.pending_action_deliver_now), true, { onDeliverNow(row.id) }, "pending-row-deliver-now", ink, overhang,
        ) {
            Text(text = "↑", style = sendGlyphStyle, color = ink)
        }
    }
    // Edit and cancel keep their place while a request for this row is on its
    // way: a control that comes and goes makes the line lurch.
    //
    // Web `canCancel`: a send still on this device's wire can be stopped
    // before the hub has echoed it (`canStopSend`); otherwise it takes the
    // hub's echo. Web `canEdit` takes that too, and not what carries files:
    // handed back to the composer, only its text could follow — and never a
    // prompt a task inserted (the task tracks that row, web `!fromTask`).
    val canCancel = !row.steerPending && (row.canAct || row.canStopSend)
    val canEdit = canCancel && !row.fromTask && row.attachmentNames.isEmpty()
    SendLineButton(stringResource(R.string.pending_action_edit), canEdit, { onEdit(row.id) }, "pending-row-edit", ink, overhang) {
        Icon(HapiIcons.QueueEdit, contentDescription = null, tint = ink, modifier = Modifier.size(14.dp))
    }
    SendLineButton(cancelLabel(row), canCancel, { onCancel(row.id) }, "pending-row-cancel", HapiPalette.red500, overhang) {
        Icon(HapiIcons.Close, contentDescription = null, tint = HapiPalette.red500, modifier = Modifier.size(14.dp))
    }
}
