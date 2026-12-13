package app.hapi.companion.feature.chat

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.composer.ScheduleSend
import app.hapi.companion.feature.settings.CARD_SHADOW
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.store.SessionTasksState
import app.hapi.protocol.wire.SessionTask
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.temporal.ChronoUnit
import java.util.Locale
import kotlin.math.ceil

/**
 * What waits behind the conversation's pending tab (web `summarizePendingPanel`):
 * the messages sent while the agent was working, the sends scheduled for
 * a time still ahead, and the session's repeat and queue tasks.
 */
internal data class PendingSummary(
    val waiting: List<QueuedRowUi>,
    val scheduled: List<QueuedRowUi>,
    val tasks: List<SessionTask> = emptyList(),
    /** The task list could not be read on a hub that has the routes: worth a look, and shown with its retry. */
    val tasksFailed: Boolean = false,
) {
    /** The messages waiting, the scheduled sends and the tasks. */
    val count: Int get() = waiting.size + scheduled.size + tasks.size

    /**
     * Web `nextAt`: the earliest moment something here goes out by itself;
     * null when nothing is due ahead.
     */
    fun nextAt(now: Long): Long? {
        var next = scheduled.mapNotNull { it.scheduledAt }.minOrNull()
        for (task in tasks) {
            // A paused task runs at nothing, and one that is due has no next time to show.
            val at = task.nextRunAt ?: continue
            if (task.isPaused || at <= now) continue
            if (next == null || at < next) next = at
        }
        return next
    }

    /** A task is held up, or the task list could not be read: worth a look. */
    val needsAttention: Boolean get() = tasksFailed || tasks.any { it.lastError != null }

    /** There is something to show: a row, or a failed load to retry. */
    val visible: Boolean get() = count > 0 || tasksFailed

    companion object {
        /**
         * Web `isWaitingForAgent` and `isParkedScheduled`: a send whose time has
         * passed waits for the agent like any other message, so it is one of the
         * waiting rows, not one of the scheduled.
         */
        fun of(
            rows: List<QueuedRowUi>,
            now: Long,
            tasks: List<SessionTask> = emptyList(),
            tasksFailed: Boolean = false,
        ): PendingSummary = PendingSummary(
            waiting = rows.filterNot { it.isScheduledLater(now) },
            // Soonest first, as they go out.
            scheduled = rows.filter { it.isScheduledLater(now) }.sortedBy { it.scheduledAt },
            tasks = tasks,
            tasksFailed = tasksFailed,
        )
    }
}

/** How far ahead a moment is, in words (web `formatFutureRelativeTime`). */
internal sealed interface FutureDelay {
    data object Soon : FutureDelay
    data object UnderAMinute : FutureDelay
    data class Minutes(val n: Long) : FutureDelay
    data class Hours(val n: Long) : FutureDelay
    data class Days(val n: Long) : FutureDelay

    /** Further ahead than a week: written as the date and time itself. */
    data object BeyondAWeek : FutureDelay
}

/** Each step rounds up, as the web's does: 61 minutes is "in 2h". */
internal fun futureDelay(at: Long, now: Long): FutureDelay {
    val delta = at - now
    if (delta <= 0) return FutureDelay.Soon
    if (delta < 60_000) return FutureDelay.UnderAMinute
    val minutes = ceil(delta / 60_000.0).toLong()
    if (minutes < 60) return FutureDelay.Minutes(minutes)
    val hours = ceil(minutes / 60.0).toLong()
    if (hours < 24) return FutureDelay.Hours(hours)
    val days = ceil(hours / 24.0).toLong()
    if (days < 7) return FutureDelay.Days(days)
    return FutureDelay.BeyondAWeek
}

/** Which of two moments come first on the calendar day: the days from [now]'s day to [at]'s. */
private fun daysBetween(now: Long, at: Long, zone: ZoneId): Long {
    val from = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    val to = Instant.ofEpochMilli(at).atZone(zone).toLocalDate()
    return ChronoUnit.DAYS.between(from, to)
}

/** Whether the locale writes the hour as it comes (24 for the shipped ru/zh/ja, 12 with AM/PM for en), as `ScheduleSend.formatScheduledTime` reads it. */
private fun uses24HourClock(locale: Locale): Boolean = locale.language !in setOf("en")

/**
 * A moment on the tab, as short as the tab is wide (web `formatPendingTabTime`):
 * the clock time while it is today, the weekday within a week, the date beyond.
 */
internal fun pendingTabTime(at: Long, now: Long, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String {
    val moment = Instant.ofEpochMilli(at).atZone(zone)
    val pattern = when (val days = daysBetween(now, at, zone)) {
        0L -> if (uses24HourClock(locale)) "H:mm" else "h:mm a"
        in 1..6 -> "EEE"
        else -> if (locale.language == "ru") "dd.MM" else "M/d"
    }
    return moment.format(java.time.format.DateTimeFormatter.ofPattern(pattern, locale))
}

/**
 * What is still ahead of the conversation, behind a tab on its right edge
 * (web `PendingPanelHost`): the messages sent while the agent was working,
 * which wait for their turn, the messages scheduled for a time still ahead,
 * and the session's repeat and queue tasks. None of it takes room from the
 * conversation.
 *
 * The tab says how many things wait there and, when one goes out by itself,
 * when. It is not drawn while there is nothing to show. A press opens the
 * panel over the conversation: a sheet with a waiting row per message, each
 * saying where it stands in the line, with the web's ✎ and ✕ on it — and,
 * as the session stands, ⚡ to deliver it into the running turn, or ↑ to
 * send it now where nothing is running to deliver it into. On a phone the
 * sheet stops short of the left edge, so that there is a strip of scrim to
 * press to close it.
 *
 * [composerHeight] is the height of the strip under the thread (the composer
 * with what stands above it): the tab is centred in the thread alone. The
 * sheet covers both.
 *
 * [tasks] is the session's tasks as the chat knows them, and what a task's
 * buttons ask for (web `SessionTaskList`); null ⇒ the panel has no task part.
 *
 * [now] is the clock the tab, the header and the lists are read against;
 * tests pass a fixed one.
 *
 * The panel closes on its scrim, its ✕ and the back key, and when the last
 * row is gone. It starts closed every time a session is opened.
 */
@Composable
internal fun PendingPanelHost(
    rows: List<QueuedRowUi>,
    tasks: SessionTasksUi? = null,
    open: Boolean,
    onOpenChange: (Boolean) -> Unit,
    onSteer: (messageId: String) -> Unit,
    onDeliverNow: (messageId: String) -> Unit,
    onRetry: (messageId: String) -> Unit,
    onEdit: (messageId: String) -> Unit,
    onCancel: (messageId: String) -> Unit,
    composerHeight: Density.() -> Dp,
    modifier: Modifier = Modifier,
    operationPending: Boolean = false,
    now: () -> Long = System::currentTimeMillis,
) {
    // The session's tasks as far as this chat knows them: none where it has no task store.
    val taskState = tasks?.state ?: SessionTasksState()
    // When something goes out by itself the tab and the header read the clock against it.
    val now = minuteClock(ticks = rows.any { it.scheduledAt != null } || taskState.tasks.isNotEmpty() || taskState.error != null, clock = now)
    val summary = remember(rows, taskState.tasks, taskState.error, taskState.unsupported, now) {
        // A hub without the task routes answers 404, which is no failure: there the panel is the waiting and scheduled rows' alone.
        PendingSummary.of(rows, now, taskState.tasks, tasksFailed = taskState.error != null && !taskState.unsupported)
    }

    // Nothing left to show: the panel goes with it — except while a cancel/edit
    // is still in flight (its row was optimistically removed and may return as
    // Indeterminate on a "busy" response).
    LaunchedEffect(open, summary.visible, operationPending) {
        if (open && !summary.visible && !operationPending) onOpenChange(false)
    }
    if (!summary.visible && !(open && operationPending)) return

    val close = { onOpenChange(false) }
    Box(modifier) {
        if (open) {
            BackHandler { close() }
            val nextAt = summary.nextAt(now)
            val title = stringResource(R.string.pending_title)
            val whenText = nextAt?.let { formatScheduledFireLabel(it, now) }
            ThreadSidePanel(
                onClose = close,
                sheetTag = "pending-panel",
                modifier = Modifier.semantics { contentDescription = title },
                header = {
                    Icon(HapiIcons.QueueClock, contentDescription = null, tint = MaterialTheme.hapiTokens.hint, modifier = Modifier.size(16.dp))
                    Column(Modifier.weight(1f)) {
                        Text(title, style = HapiTypography.wholeLines(MaterialTheme.typography.bodyMedium).copy(fontWeight = FontWeight.Medium), color = MaterialTheme.hapiTokens.fg)
                        if (whenText != null) {
                            Text(
                                text = stringResource(R.string.pending_next, whenText),
                                style = lineStyle,
                                color = MaterialTheme.hapiTokens.hint,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    ThreadSidePanelCloseButton(onClose = close)
                },
            ) {
                Column(
                    Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    if (summary.waiting.isNotEmpty()) {
                        PendingSection(stringResource(R.string.pending_section_waiting), summary.waiting.size) {
                            summary.waiting.forEachIndexed { index, row ->
                                key(row.id) {
                                    WaitingRow(
                                        row = row,
                                        position = index + 1,
                                        onSteer = onSteer,
                                        onDeliverNow = onDeliverNow,
                                        onRetry = onRetry,
                                        onEdit = { onEdit(row.id); close() },
                                        onCancel = onCancel,
                                    )
                                }
                            }
                        }
                    }
                    if (summary.scheduled.isNotEmpty()) {
                        PendingSection(stringResource(R.string.pending_section_scheduled), summary.scheduled.size) {
                            summary.scheduled.forEach { row ->
                                key(row.id) {
                                    ScheduledRow(
                                        row = row,
                                        onEdit = { onEdit(row.id); close() },
                                        onCancel = onCancel,
                                    )
                                }
                            }
                        }
                    }
                    // Nothing is drawn before the hub's first answer, nor once the last task is gone (web `SessionTaskList`).
                    if (tasks != null) {
                        SessionTaskList(tasks, now)
                    }
                }
            }
        } else {
            val nextAt = summary.nextAt(now)
            var label = when (nextAt) {
                null -> stringResource(R.string.pending_tab_label, summary.count)
                else -> stringResource(R.string.pending_tab_label_next, summary.count, formatFutureRelativeTime(nextAt, now))
            }
            // The tab carries a mark, and says so, when a task needs a look (web `needsAttention`).
            if (summary.needsAttention) label += ". " + stringResource(R.string.pending_tab_attention)
            PendingTab(
                count = summary.count,
                time = nextAt?.let { pendingTabTime(it, now) },
                label = label,
                attention = summary.needsAttention,
                onClick = { onOpenChange(true) },
                // The thread is the space above the composer: the tab is centred in that.
                modifier = Modifier.align(Alignment.CenterEnd).offset {
                    IntOffset(0, (-composerHeight() / 2).roundToPx())
                },
            )
        }
    }
}

/** The clock the tab reads against, starting again at each minute while [ticks] is set. */
@Composable
private fun minuteClock(ticks: Boolean, clock: () -> Long): Long {
    var now by remember(clock) { mutableLongStateOf(clock()) }
    LaunchedEffect(ticks) {
        if (!ticks) return@LaunchedEffect
        while (true) {
            now = clock()
            delay(60_000 - now % 60_000)
        }
    }
    return now
}

/** "1小时后 · 12月1日 20:18": when something goes out by itself (web `formatScheduledFireLabel`). */
@Composable
internal fun formatScheduledFireLabel(at: Long, now: Long): String {
    val absolute = ScheduleSend.formatScheduledTime(at)
    if (futureDelay(at, now) == FutureDelay.BeyondAWeek) return absolute
    return formatFutureRelativeTime(at, now) + " · " + absolute
}

/** How far ahead a moment is, in words (web `formatFutureRelativeTime`); past a week, the date and time itself. */
@Composable
internal fun formatFutureRelativeTime(at: Long, now: Long): String = when (val delay = futureDelay(at, now)) {
    FutureDelay.Soon -> stringResource(R.string.pending_time_soon)
    FutureDelay.UnderAMinute -> stringResource(R.string.pending_time_under_minute)
    is FutureDelay.Minutes -> stringResource(R.string.pending_in_minutes, delay.n)
    is FutureDelay.Hours -> stringResource(R.string.pending_in_hours, delay.n)
    is FutureDelay.Days -> stringResource(R.string.pending_in_days, delay.n)
    FutureDelay.BeyondAWeek -> ScheduleSend.formatScheduledTime(at)
}

/**
 * The tab on the thread's right edge, halfway down: a clock, how many things
 * wait behind it and, when one goes out by itself, when. As small as it can be
 * read, since it covers that much of the conversation for as long as there is
 * something to show (web `TAB_CLASS`).
 */
@Composable
internal fun PendingTab(
    count: Int,
    time: String?,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    /** A task needs a look: the same 8px amber mark the session list gives a turn that failed, at the tab's top right. */
    attention: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(topStart = 12.dp, bottomStart = 12.dp)
    Box(modifier) {
        Column(
            Modifier
                .shadow(1.dp, shape, clip = false, ambientColor = Color.Black.copy(alpha = CARD_SHADOW), spotColor = Color.Black.copy(alpha = CARD_SHADOW))
                .clip(shape)
                .background(tokens.bg.copy(alpha = 0.9f))
                // The web's border runs along the top, the left and the bottom only
                // (`border-r-0`), and is part of the tab's 25×44.
                .drawBehind { drawTabBorder(tokens.border) }
                .clickable(onClick = onClick, role = Role.Button)
                .testTag("pending-tab")
                .semantics(mergeDescendants = true) { contentDescription = label; role = Role.Button }
                .padding(start = 5.dp, end = 4.dp, top = 7.dp, bottom = 7.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Icon(HapiIcons.QueueClock, contentDescription = null, tint = tokens.fg, modifier = Modifier.size(16.dp))
            Text(
                text = count.toString(),
                style = tabular(fontSize = 12.sp, lineHeight = 12.sp, fontWeight = FontWeight.SemiBold),
                color = tokens.fg,
                maxLines = 1,
            )
            if (time != null) {
                Text(text = time, style = tabular(fontSize = 10.sp, lineHeight = 10.sp), color = tokens.hint, maxLines = 1)
            }
        }
        // Web `absolute right-1 top-1 h-2 w-2 rounded-full bg-amber-500`: 8px, 4 from the
        // tab's right edge and 5 from its top (the 1px border counts), over the clock's corner.
        if (attention) {
            Box(
                Modifier
                    .align(Alignment.TopEnd)
                    .offset(x = (-4).dp, y = 5.dp)
                    .size(8.dp)
                    .testTag("pending-tab-attention")
                    .background(TabAttentionAmber, CircleShape),
            )
        }
    }
}

/** The web's `bg-amber-500`. */
private val TabAttentionAmber = Color(0xFFF59E0B)

/** The web's `text-xs` line, 12px of text in a 16px box: what the panel's small print is written in. */
private val lineStyle: TextStyle = HapiTypography.wholeLines(HapiTypography.caption)

/**
 * Web `FromTaskChip`: `rounded-md bg-[var(--app-bg)] px-2 py-0.5 text-xs` in
 * the hint colour — the mark of a prompt a session task put in the queue.
 */
@Composable
internal fun FromTaskChip(
    modifier: Modifier = Modifier,
    tag: String = "pending-row-from-task",
    bottomPadding: Dp = 4.dp,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier
            .padding(bottom = bottomPadding)
            .clip(RoundedCornerShape(6.dp))
            .background(tokens.bg)
            .padding(horizontal = 8.dp, vertical = 2.dp)
            .testTag(tag),
    ) {
        Text(text = stringResource(R.string.pending_row_from_task), style = lineStyle, color = tokens.hint, maxLines = 1)
    }
}

/** A line of a single height, as wide as its digits are alike: the tab's `leading-none tabular-nums` texts. */
private fun tabular(fontSize: TextUnit, lineHeight: TextUnit, fontWeight: FontWeight? = null) = HapiTypography.wholeLines(
    HapiTypography.caption.copy(fontSize = fontSize, lineHeight = lineHeight),
).copy(fontWeight = fontWeight, fontFeatureSettings = "tnum")

/** A hairline along the top, the rounded left corners and the bottom of a tab that touches the screen's right edge. */
private fun androidx.compose.ui.graphics.drawscope.DrawScope.drawTabBorder(color: Color) {
    val stroke = 1.dp.toPx()
    val half = stroke / 2
    val radius = 12.dp.toPx() - half
    val right = size.width.toFloat()
    val bottom = size.height - half
    val path = Path().apply {
        moveTo(right, half)
        lineTo(radius + half, half)
        arcTo(Rect(half, half, radius * 2 + half, radius * 2 + half), -90f, -90f, false)
        lineTo(half, bottom - radius)
        arcTo(Rect(half, bottom - radius * 2, radius * 2 + half, bottom), 180f, -90f, false)
        lineTo(right, bottom)
    }
    drawPath(path, color, style = Stroke(stroke))
}

/** One part of the panel under its heading, with how many rows it holds (web `PendingSection`). */
@Composable
internal fun PendingSection(title: String, count: Int, icon: ImageVector = HapiIcons.QueueClock, content: @Composable () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    Column(Modifier.fillMaxWidth().testTag("pending-section")) {
        Row(
            Modifier.padding(bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(icon, contentDescription = null, tint = tokens.hint, modifier = Modifier.size(14.dp))
            Text(title, style = lineStyle.copy(fontWeight = FontWeight.Medium), color = tokens.hint)
            if (count > 0) {
                Text("· $count", style = lineStyle.copy(fontFeatureSettings = "tnum"), color = tokens.hint.copy(alpha = 0.7f))
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(6.dp), content = { content() })
    }
}

/**
 * One message scheduled for a time still ahead: it has not been sent, and can
 * be taken back or dropped until its time comes. ✎ takes its text and its
 * schedule back to the composer, ✕ drops it (web `ScheduledSendRow`). While its
 * time has come and its request is on this device's wire, the pair stays
 * usable: the row is stopped here, before the hub has a row a DELETE could
 * find — there is no ✕ that does nothing, and no wait for the echo.
 */
@Composable
internal fun ScheduledRow(
    row: QueuedRowUi,
    onEdit: (String) -> Unit,
    onCancel: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    PendingRow(
        row = row,
        modifier = modifier,
        status = StatusLine.WithClock(stringResource(R.string.chat_queued_scheduled, ScheduleSend.formatScheduledTime(row.scheduledAt ?: 0L))),
        onEdit = onEdit,
        onCancel = onCancel,
    )
}

/**
 * One message waiting for the agent: it has been sent, and cannot go anywhere
 * until the agent is free. It says where it stands in the line — or, parked,
 * that the agent is free and has not taken it. ✎ takes its text back to the
 * composer, ✕ drops it. Before those, as the session stands (web `WaitingRow`):
 * while the agent works a turn that takes steering, ⚡ delivers the message
 * into that turn now; while nothing is being dispatched, ↑ sends it now — in
 * words, "Send", on a parked row, which is how what a stop left behind goes
 * out; a message whose delivery could not be made out offers ↻, and nothing else.
 */
@Composable
internal fun WaitingRow(
    row: QueuedRowUi,
    position: Int,
    onSteer: (String) -> Unit,
    onDeliverNow: (String) -> Unit,
    onRetry: (String) -> Unit,
    onEdit: (String) -> Unit,
    onCancel: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    PendingRow(
        row = row,
        modifier = modifier,
        status = when {
            // Web `WaitingRow`: what is still unsettled about the delivery is
            // said in place of where it stands — the compaction the CLI runs
            // (in the hint colour), the dispatch being confirmed, and only
            // then an outcome the reader must resolve; settled rows take the
            // clock and their place in the line.
            row.waitingForCompaction -> StatusLine.Unsettled(
                stringResource(R.string.pending_row_compaction_pending), warning = false,
            )
            row.deliveryPending -> StatusLine.Unsettled(
                stringResource(R.string.pending_row_delivery_pending), warning = true,
            )
            row.indeterminate -> StatusLine.Plain(stringResource(R.string.pending_row_unknown))
            !row.sending && row.steerPending -> StatusLine.SteerRequesting
            row.parked -> StatusLine.WithClock(stringResource(R.string.pending_row_parked))
            position == 1 -> StatusLine.WithClock(stringResource(R.string.pending_row_waiting))
            else -> StatusLine.WithClock(stringResource(R.string.pending_row_position, position))
        },
        actions = { WaitingRowActions(row, SendLineSurface.Panel, onSteer, onDeliverNow, onRetry, onEdit, onCancel) },
        onEdit = onEdit,
        onCancel = onCancel,
    )
}

/** The line under a row's text: the clock and where it stands, or — when its delivery could not be made out — only that. */
private sealed interface StatusLine {
    data class WithClock(val text: String) : StatusLine
    data class Plain(val text: String) : StatusLine
    data object SteerRequesting : StatusLine
    /** A settled in-flight wording (web: a compaction, in the hint colour the web gives it there). */
    data class Unsettled(val text: String, val warning: Boolean) : StatusLine
}

/**
 * The row the two lists share (web `WaitingRow`, `ScheduledSendRow`): a card
 * with the message, its state and its buttons. A send scheduled for later has
 * ✎ and ✕ only — until its time comes, and while its request is out, when ✕
 * stops it here.
 */
@Composable
private fun PendingRow(
    row: QueuedRowUi,
    status: StatusLine,
    onEdit: (String) -> Unit,
    onCancel: (String) -> Unit,
    modifier: Modifier = Modifier,
    actions: @Composable RowScope.() -> Unit = {
        val ink = sendLineInk(SendLineSurface.Panel)
        // Web `WaitingRow` / `ScheduledSendRow` share the same pair of gates
        // (`canCancel`, `canEdit` in `queuedMessageActions.tsx`): a send still on
        // this device's wire can be stopped before the hub echoes it
        // (`canStopSend`) — until then it has no row of its own for a DELETE to
        // find, and the only way to stop it is here — and the hub's echo is what
        // the others take. ✕ says "Cancel sending" while its request is out.
        val canCancel = row.canAct || row.canStopSend
        val canEdit = canCancel && !row.fromTask && row.attachmentNames.isEmpty()
        SendLineButton(stringResource(R.string.pending_action_edit), canEdit, { onEdit(row.id) }, "pending-row-edit", ink, overhang = false) {
            Icon(HapiIcons.QueueEdit, contentDescription = null, tint = ink, modifier = Modifier.size(14.dp))
        }
        SendLineButton(cancelLabel(row), canCancel, { onCancel(row.id) }, "pending-row-cancel", HapiPalette.red500, overhang = false) {
            Icon(HapiIcons.QueueCross, contentDescription = null, tint = HapiPalette.red500, modifier = Modifier.size(14.dp))
        }
    },
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(8.dp)
    val text = row.text
    Row(
        modifier
            .shadow(1.dp, shape, clip = false, ambientColor = Color.Black.copy(alpha = CARD_SHADOW), spotColor = Color.Black.copy(alpha = CARD_SHADOW))
            .clip(shape)
            .background(tokens.secondaryBg)
            .testTag("pending-row")
            .padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(Modifier.weight(1f)) {
            // Web `FromTaskChip`: above the text, saying a task — not the
            // reader — put this row in the queue.
            if (row.fromTask) {
                FromTaskChip()
            }
            if (text.isNotEmpty()) {
                Text(text = text, style = HapiTypography.wholeLines(MaterialTheme.typography.bodyLarge), color = tokens.fg, maxLines = 3, overflow = TextOverflow.Ellipsis)
            }
            if (row.attachmentNames.isNotEmpty()) {
                Row(
                    Modifier.padding(top = if (text.isEmpty()) 0.dp else 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    row.attachmentNames.forEach { name ->
                        val chip = RoundedCornerShape(6.dp)
                        Row(
                            Modifier.clip(chip).background(tokens.bg).padding(horizontal = 8.dp, vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(text = "📎", style = lineStyle)
                            Text(text = name, style = lineStyle, color = tokens.hint, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
            when (status) {
                StatusLine.SteerRequesting -> Row(
                    Modifier.padding(top = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    SendStatusIcon(SendPhase.SteerRequesting, tokens.hint)
                    Text(stringResource(SendPhase.SteerRequesting.label), style = lineStyle, color = tokens.hint)
                }
                is StatusLine.WithClock -> Row(
                    Modifier.padding(top = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(HapiIcons.QueueClock, contentDescription = null, tint = tokens.hint, modifier = Modifier.size(14.dp))
                    Text(status.text, style = lineStyle, color = tokens.hint)
                }
                // The web colours this with a variable it never defines: it reads in the foreground colour.
                is StatusLine.Plain -> Text(status.text, style = lineStyle, color = tokens.fg, modifier = Modifier.padding(top = 4.dp))
                // Web `WaitingRow`'s unsettled lines: a compaction in the hint
                // colour; the other two where the web's undefined warning
                // colour lands — the foreground, as the line above.
                is StatusLine.Unsettled -> Text(
                    status.text,
                    style = lineStyle,
                    color = if (status.warning) tokens.fg else tokens.hint,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
        }
        // At the top of the row, as on the web (`items-start`): the buttons stand on the message's first line.
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp), content = actions)
    }
}
