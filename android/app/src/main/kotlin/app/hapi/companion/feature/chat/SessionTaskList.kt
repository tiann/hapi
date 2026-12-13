package app.hapi.companion.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.text
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.settings.CARD_SHADOW
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.shape
import app.hapi.companion.ui.components.spec
import app.hapi.companion.ui.components.webIcon
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.store.SessionTasksState
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskError
import kotlin.math.floor
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.saveable.rememberSaveable
import app.hapi.companion.feature.chat.tasks.SessionTaskInlineEditor
import app.hapi.companion.feature.chat.tasks.TaskSaver

/** What the task part of the pending panel has, and what a row can ask for (web `SessionTaskList` with `useSessionTaskMutations`). */
internal class SessionTasksUi(
    val state: SessionTasksState,
    val onSetPaused: (taskId: String, paused: Boolean) -> Unit,
    val onRunNow: (taskId: String) -> Unit,
    val onDelete: (taskId: String) -> Unit,
    val onRetry: () -> Unit,
    /** Sends a change to a task and answers once the hub has (web `updateTask`); null ⇒ the row has no edit button. */
    val onSave: TaskSaver? = null,
)

/**
 * The session's repeat and queue tasks: the task part of the pending panel
 * (web `SessionTaskList`), under a heading of their own — what runs next,
 * and pause / resume, run now and delete per task.
 *
 * Nothing is drawn before the hub's first answer, on a hub without the task
 * routes, and once the session has no task: the runs of finished or deleted
 * tasks are the clock panel's history, so nothing of the tasks stays here. A
 * failed load says so and offers a retry. (The row's editor comes with the
 * forms that make a task: the two share their fields.)
 *
 * [now] is the clock the "next run" lines are read against; it counts down.
 */
@Composable
internal fun SessionTaskList(ui: SessionTasksUi, now: Long, modifier: Modifier = Modifier) {
    val state = ui.state
    if (!state.shown) return
    val tokens = MaterialTheme.hapiTokens
    val tasks = state.tasks
    val hasRepeat = tasks.any { it.isRepeat }
    // Only one editor is open at a time (web `editingTaskId`).
    var editingId by rememberSaveable { mutableStateOf<String?>(null) }
    // The task being edited can leave the list without its row's buttons (an edit that ended it, a delete on another
    // device, a finish): the editor goes with its row, as on Cancel.
    LaunchedEffect(tasks) { if (editingId != null && tasks.none { it.id == editingId }) editingId = null }
    Column(modifier.fillMaxWidth().testTag("session-tasks")) {
        // One child, laid out here: the web's margins between the error line, the list and the two rules are its own.
        PendingSection(stringResource(R.string.tasks_title), tasks.size, icon = HapiIcons.Schedule) {
            Column(Modifier.fillMaxWidth()) {
                if (state.error != null) {
                    Row(
                        Modifier.fillMaxWidth().testTag("tasks-load-failed"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        // As wide as its words, as the web's line: the button follows them 8 after, whatever is left of the row stays empty.
                        Text(stringResource(R.string.tasks_load_failed), style = taskLineStyle, color = tokens.fg)
                        TaskTextButton(stringResource(R.string.tasks_retry), Color.Transparent, tokens.link, onClick = ui.onRetry, tag = "tasks-retry")
                        Spacer(Modifier.weight(1f))
                    }
                    Spacer(Modifier.height(6.dp))
                }
                // The list is not capped: the panel's body scrolls, and an editor opens inside the list under its row.
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    tasks.forEach { task ->
                        key(task.id) {
                            SessionTaskRow(
                                task, state.isBusy(task.id), ui, now,
                                editing = editingId == task.id,
                                onEditingChange = { editingId = if (it) task.id else null },
                            )
                        }
                    }
                }
                // The open editor carries these rules for the task being edited; the list's own lines would say them twice.
                if (editingId == null && hasRepeat) {
                    Spacer(Modifier.height(4.dp))
                    Text(stringResource(R.string.tasks_hint_skip), style = taskLineStyle, color = tokens.hint)
                }
                if (editingId == null && tasks.isNotEmpty()) {
                    Spacer(Modifier.height(2.dp))
                    Text(stringResource(R.string.tasks_hint_wake), style = taskLineStyle, color = tokens.hint)
                }
            }
        }
    }
}

/** The web's `text-xs` line, 12px of text in a 16px box: what the panel's small print is written in. */
private val taskLineStyle: TextStyle = HapiTypography.wholeLines(HapiTypography.caption)

/** While a prompt is out, that one; otherwise the one the task sends next (web `displayedSessionTaskPrompt`). */
internal fun displayedSessionTaskPrompt(task: SessionTask): String {
    val index = if (task.pending) task.runCount - 1 else task.runCount
    return task.items.getOrNull(index.coerceIn(0, task.items.lastIndex.coerceAtLeast(0)))?.text.orEmpty()
}

/** The states the line under a task can be in, in the order the web reads them (`taskStatus`). */
internal enum class TaskStatusKind { PAUSED, HELD_UP, WAITING, STARTING, DUE_NOW, NEXT_RUN }

internal fun taskStatusKind(task: SessionTask, now: Long): TaskStatusKind {
    val next = task.nextRunAt
    return when {
        task.isPaused -> TaskStatusKind.PAUSED
        task.lastError != null -> TaskStatusKind.HELD_UP
        task.pending -> TaskStatusKind.WAITING
        next == null -> TaskStatusKind.STARTING
        next <= now -> TaskStatusKind.DUE_NOW
        else -> TaskStatusKind.NEXT_RUN
    }
}

/** A sentence for every reason the hub records on a task (web `taskErrorText`); one it does not know reads as a failed send. */
@Composable
internal fun taskErrorText(code: String): String = when (code) {
    SessionTaskError.MACHINE_OFFLINE -> stringResource(R.string.tasks_error_machine_offline)
    SessionTaskError.SESSION_UNAVAILABLE -> stringResource(R.string.tasks_error_session_unavailable)
    SessionTaskError.SESSION_ARCHIVED -> stringResource(R.string.tasks_error_session_archived)
    SessionTaskError.PROMPT_INDETERMINATE -> stringResource(R.string.tasks_error_prompt_indeterminate)
    SessionTaskError.PROMPT_NOT_TAKEN -> stringResource(R.string.tasks_error_prompt_not_taken)
    else -> stringResource(R.string.tasks_error_send_failed)
}

/** The units an interval is read in; each has the word alone and the counted form (web `UNIT_PHRASE_KEY`). */
internal enum class TaskIntervalUnit(val alone: Int, val counted: Int) {
    MINUTE(R.string.tasks_unit_minute, R.string.tasks_unit_minutes),
    HOUR(R.string.tasks_unit_hour, R.string.tasks_unit_hours),
    DAY(R.string.tasks_unit_day, R.string.tasks_unit_days),
}

/** The interval as a count and its unit: the largest unit in which it is a whole number (web `describeIntervalMs`). */
internal fun describeIntervalMs(ms: Long): Pair<Double, TaskIntervalUnit> = when {
    ms % 86_400_000L == 0L -> (ms / 86_400_000.0) to TaskIntervalUnit.DAY
    ms % 3_600_000L == 0L -> (ms / 3_600_000.0) to TaskIntervalUnit.HOUR
    else -> (ms / 60_000.0) to TaskIntervalUnit.MINUTE
}

/** A count as JavaScript writes it: `10`, `1.5` — never `10.0`. */
internal fun countText(value: Double): String =
    if (value.isFinite() && value == floor(value)) value.toLong().toString() else value.toString()

/**
 * `每10分钟` for a repeat task; `间隔 10分钟` for a queue, whose clock starts
 * when the agent takes a prompt. A queue keeps the count of a one-unit gap
 * (`间隔 1分钟`): "every minute" reads well, "gap minute" does not
 * (web `taskCadenceLabel`).
 */
@Composable
internal fun taskCadenceLabel(task: SessionTask): String {
    val (value, unit) = describeIntervalMs(task.intervalMs)
    val phrase = if (value == 1.0) stringResource(unit.alone) else stringResource(unit.counted, countText(value))
    val interval = if (task.isQueue && value == 1.0) stringResource(R.string.tasks_count_one, phrase) else phrase
    return stringResource(if (task.isQueue) R.string.tasks_gap else R.string.tasks_every, interval)
}

/**
 * One task (web `SessionTaskRow`): the card the waiting rows use, with what
 * kind of task it is, how many of its prompts went out and how often it runs;
 * the prompt — the one it just sent while that waits, else the next one — and
 * under it when it runs next or what is holding it up; and, at the top of the
 * row, pause / resume, run now and delete. Delete asks first, in the row: the
 * line under the prompt becomes the question, and the buttons become Keep task
 * and Delete. While one of its requests is out the row's buttons wait.
 */
@Composable
private fun SessionTaskRow(
    task: SessionTask,
    busy: Boolean,
    ui: SessionTasksUi,
    now: Long,
    /** The row's editor is open under it; [onEditingChange] says which way the ✎ was pressed. */
    editing: Boolean,
    onEditingChange: (Boolean) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    var confirming by remember(task.id) { mutableStateOf(false) }
    val question = stringResource(R.string.tasks_confirm_delete)
    val shape = RoundedCornerShape(8.dp)
    // The web's `li`: the card, holding the row and — while the task is edited — the editor under it (`flex flex-col gap-1`).
    Column(
        Modifier
            .fillMaxWidth()
            .shadow(1.dp, shape, clip = false, ambientColor = Color.Black.copy(alpha = CARD_SHADOW), spotColor = Color.Black.copy(alpha = CARD_SHADOW))
            .clip(shape)
            .background(tokens.secondaryBg)
            .testTag("task-row")
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Column(Modifier.weight(1f)) {
                TaskMetaLine(task)
                Text(
                    text = displayedSessionTaskPrompt(task),
                    style = HapiTypography.wholeLines(MaterialTheme.typography.bodyLarge),
                    color = tokens.fg,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("task-prompt"),
                )
                if (confirming) {
                    // The group's label carries the question for screen readers.
                    Text(question, style = taskLineStyle, color = tokens.fg, modifier = Modifier.padding(top = 4.dp).testTag("task-question"))
                } else {
                    // The visible line counts down every minute.
                    val kind = taskStatusKind(task, now)
                    val text = when (kind) {
                        TaskStatusKind.PAUSED -> stringResource(R.string.tasks_paused)
                        TaskStatusKind.HELD_UP -> taskErrorText(task.lastError.orEmpty())
                        TaskStatusKind.WAITING -> stringResource(R.string.tasks_sent_waiting)
                        TaskStatusKind.STARTING -> stringResource(R.string.tasks_starting)
                        TaskStatusKind.DUE_NOW -> stringResource(R.string.tasks_due_now)
                        TaskStatusKind.NEXT_RUN -> stringResource(R.string.tasks_next_run, formatFutureRelativeTime(task.nextRunAt ?: now, now))
                    }
                    // The line is a live region, so a state that changes is
                    // said once (P6f). "Next run" is the one that also tells the
                    // time: the drawn line keeps its countdown for the eye, but
                    // the sentence a screen reader holds is the state alone — a
                    // node whose text changed every minute would read the clock
                    // aloud every minute.
                    val countingDown = kind == TaskStatusKind.NEXT_RUN
                    val spoken = if (countingDown) stringResource(R.string.tasks_status_next_run_live) else text
                    Column(
                        Modifier
                            .padding(top = 4.dp)
                            .testTag("task-status")
                            .semantics(mergeDescendants = !countingDown) {
                                liveRegion = LiveRegionMode.Polite
                                if (countingDown) this.text = AnnotatedString(spoken)
                            },
                    ) {
                        Text(
                            text = text,
                            style = taskLineStyle,
                            // A held-up line is the web's warning colour, a variable it never defines: it reads in the foreground colour.
                            color = if (kind == TaskStatusKind.HELD_UP) tokens.fg else tokens.hint,
                            // The clock's number is drawn, not read.
                            modifier = if (countingDown) Modifier.semantics { hideFromAccessibility() } else Modifier,
                        )
                    }
                }
            }
            if (confirming) {
                Row(
                    Modifier.testTag("task-confirm").semantics { contentDescription = question },
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    TaskTextButton(stringResource(R.string.tasks_keep_task), tokens.bg, tokens.fg, enabled = !busy, onClick = { confirming = false }, tag = "task-keep")
                    TaskTextButton(stringResource(R.string.tasks_confirm_delete_button), DeleteRed, Color.White, enabled = !busy, onClick = { ui.onDelete(task.id) }, tag = "task-confirm-delete")
                }
            } else {
                // At the top of the row, as on the web (`items-start`): the buttons stand on the task's first line.
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    val paused = task.isPaused
                    TaskIconButton(
                        label = stringResource(if (paused) R.string.tasks_resume else R.string.tasks_pause),
                        enabled = !busy,
                        onClick = { ui.onSetPaused(task.id, !paused) },
                        tag = "task-toggle",
                        icon = if (paused) TaskPlayIcon else TaskPauseIcon,
                    )
                    // A task with a prompt still waiting cannot run again: the hub keeps one prompt per task.
                    TaskIconButton(
                        label = stringResource(if (task.pending) R.string.tasks_prompt_pending else R.string.tasks_run_now),
                        enabled = !busy && !task.pending,
                        onClick = { ui.onRunNow(task.id) },
                        tag = "task-run-now",
                        icon = TaskRunNowIcon,
                    )
                    TaskIconButton(
                        stringResource(R.string.tasks_edit), enabled = !busy,
                        onClick = { onEditingChange(!editing) }, tag = "task-edit", icon = HapiIcons.QueueEdit,
                    )
                    TaskIconButton(
                        stringResource(R.string.tasks_delete), enabled = !busy,
                        onClick = {
                            onEditingChange(false)
                            confirming = true
                        }, tag = "task-delete", icon = HapiIcons.Close,
                    )
                }
            }
        }
        if (editing) {
            ui.onSave?.let { save -> SessionTaskInlineEditor(task, busy = busy, save = save, onCancel = { onEditingChange(false) }) }
        }
    }
}

/** `循环 已发送 1/3 间隔 10分钟`: what kind of task it is, its progress when it ends on its own, and how often it runs. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TaskMetaLine(task: SessionTask) {
    val tokens = MaterialTheme.hapiTokens
    FlowRow(
        Modifier.testTag("task-meta"),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(stringResource(if (task.isQueue) R.string.tasks_kind_queue else R.string.tasks_kind_repeat), style = taskLineStyle, color = tokens.hint)
        val total = task.totalRuns
        if (total != null) {
            Text(stringResource(R.string.tasks_progress, task.runCount, total), style = taskLineStyle, color = tokens.hint)
        }
        Text(taskCadenceLabel(task), style = taskLineStyle, color = tokens.hint)
    }
}

/**
 * One of the row's icon buttons (web `ICON_BUTTON_CLASS` on a coarse pointer):
 * 32px square, 4px corners, the 14px glyph in the hint colour. Disabled, it
 * is 40% opaque.
 */
@Composable
internal fun TaskIconButton(label: String, enabled: Boolean, onClick: () -> Unit, tag: String, icon: ImageVector) {
    Box(
        Modifier
            // The web's `disabled:opacity-40`: a layer that is always there, so the button is drawn on a device either way.
            .taskAlpha(enabled)
            .size(32.dp)
            .clip(RoundedCornerShape(4.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag(tag)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription = null, tint = MaterialTheme.hapiTokens.hint, modifier = Modifier.size(14.dp))
    }
}

/**
 * One of the row's text buttons (web `TEXT_BUTTON_CLASS`: `rounded-md px-2 py-1
 * text-xs font-medium`): 24px tall, in the colours it is given.
 */
@Composable
internal fun TaskTextButton(text: String, background: Color, foreground: Color, enabled: Boolean = true, onClick: () -> Unit, tag: String) {
    Box(
        Modifier
            .taskAlpha(enabled)
            .clip(RoundedCornerShape(6.dp))
            .background(background)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag(tag)
            .semantics(mergeDescendants = true) {}
            .padding(horizontal = 8.dp, vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text = text, style = taskLineStyle.copy(fontWeight = FontWeight.Medium), color = foreground, maxLines = 1)
    }
}

/** Full colour while enabled, 40% while not — always in the chain, at its very outside. */
private fun Modifier.taskAlpha(enabled: Boolean): Modifier = graphicsLayer { this.alpha = if (enabled) 1f else 0.4f }

/** The web's `bg-red-500`, the delete answer of the question in a row. */
private val DeleteRed = Color(0xFFEF4444)

// The three glyphs the web draws inline in `components/AssistantChat/SessionTaskList.tsx`; they are not in the
// generated set (`shared/icons/hapi-icons.json`), so they are specified here as the generator would. The row's ✎ and ✕ are
// the queued rows' own (`HapiIcons.QueueEdit`, `HapiIcons.Close`: the same paths), and so is its repeat mark.

/** `PauseIcon`. */
private val TaskPauseIcon: ImageVector by lazy {
    webIcon(spec("TaskPause", viewport = 16f, shapes = arrayOf(shape("M5.5 3.5v9M10.5 3.5v9", stroke = true, strokeWidth = 1.6f, cap = StrokeCap.Round))))
}

/** `PlayIcon`. */
private val TaskPlayIcon: ImageVector by lazy {
    webIcon(spec("TaskPlay", viewport = 16f, shapes = arrayOf(shape("M5 3.2v9.6l7-4.8-7-4.8Z", stroke = true, strokeWidth = 1.4f, join = StrokeJoin.Round))))
}

/** `RunNowIcon`. */
private val TaskRunNowIcon: ImageVector by lazy {
    webIcon(
        spec(
            "TaskRunNow", viewport = 16f,
            shapes = arrayOf(shape("M2.5 8h9M8 4.5L11.5 8 8 11.5M13 3.5v9", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round)),
        ),
    )
}
