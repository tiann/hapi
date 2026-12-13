package app.hapi.companion.feature.chat.tasks

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.CreateSessionTaskRequest
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskLimits
import app.hapi.protocol.wire.UpdateSessionTaskRequest

/*
 * The forms that make a task — the clock panel's Repeat and Queue modes (web
 * `components/AssistantChat/SessionTaskForms.tsx`) — and the task row's editor
 * (`SessionTaskInlineEditor.tsx`), which is the same fields under a row.
 */

/** A way to make a task (web `CreateTaskFromForm`). [composerText] is the composer's text the task was made of, when it was. */
internal fun interface TaskMaker {
    fun make(request: CreateSessionTaskRequest, composerText: String?, onDone: (Throwable?) -> Unit)
}

/** Sends a change to a task; answers once the hub has (web `save`). */
internal fun interface TaskSaver {
    fun save(taskId: String, request: UpdateSessionTaskRequest, onDone: (Throwable?) -> Unit)
}

/** Why a form did not go through: the draft itself, or the hub's answer (web `TaskFailure`). */
internal sealed interface TaskFailure {
    data class Draft(val error: TaskDraftError, val sent: Int = 0) : TaskFailure
    data class Request(val error: Throwable) : TaskFailure
}

/**
 * The web's sentence for the hub's refusal of a task request (`taskRequestErrorMessage`):
 * a hub without the routes, the reasons it words itself, else the hub's own
 * sentence under the web's for what was tried.
 */
@Composable
internal fun taskRefusalText(error: Throwable, fallback: Int): String {
    val refused = error as? ApiError ?: return stringResource(fallback)
    if (refused.status == 404) return stringResource(R.string.tasks_hub_too_old)
    when (refused.code) {
        "too_many_tasks" -> return stringResource(R.string.tasks_too_many_active, SessionTaskLimits.MAX_ACTIVE_PER_SESSION)
        "wrong_task_kind" -> return stringResource(R.string.tasks_wrong_kind)
        "invalid_max_runs" -> return stringResource(R.string.tasks_invalid_max_runs)
        "prompt_pending" -> return stringResource(R.string.tasks_prompt_pending)
    }
    // Any other client error: the hub's own sentence beats a generic one.
    if (refused.status in 400..499) hubErrorSentence(refused.body)?.let { return it }
    return stringResource(fallback)
}

/** The web's sentence for a failure of a form (`taskFailureText`); nothing to say when nothing failed. */
@Composable
internal fun taskFailureText(failure: TaskFailure?, fallback: Int): String? = when (failure) {
    null -> null
    is TaskFailure.Draft -> taskDraftErrorText(failure.error, failure.sent)
    is TaskFailure.Request -> taskRefusalText(failure.error, fallback)
}

/**
 * What the clock panel's task forms need from the chat (web `SessionTaskPickerBridge`):
 * the composer's text, the session's permission mode, a way to make a task, and — where the hub
 * has the route — the runs of the session's tasks for the panel's History.
 */
internal class TaskPickerBridge(
    val composerText: () -> String,
    val permissionMode: () -> String?,
    val modeLabel: () -> String?,
    val make: TaskMaker,
    /** The runs of the session's tasks, for the panel's History; null where the hub has no such route. */
    val history: TaskHistorySource? = null,
    /**
     * The History panel's invalidation word (web: `session-tasks-changed`
     * refetches the runs while the panel is open): this session's task-store
     * generation, which changes whenever its tasks do. The runs are asked
     * for again while the panel shows and it moves.
     */
    val historyInvalidation: Any? = null,
)

/**
 * The drafts of the clock panel's two forms, kept while the chat is open:
 * closing the panel does not lose what was typed (web `tasks.drafts`).
 */
internal class TaskDraftsHolder {
    var repeat by mutableStateOf(EMPTY_REPEAT_DRAFT)
    var queue by mutableStateOf(EMPTY_QUEUE_DRAFT)
}

/** The form's column: `flex flex-col gap-2`. */
@Composable
private fun TaskFormColumn(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp), content = { content() })
}

/**
 * After a prompt's field the web leaves 14 where other fields leave 8 (its
 * field is measured a little taller than its text): the 6 that makes the difference.
 */
@Composable
private fun AfterPromptField() = Spacer(Modifier.height(6.dp))

/**
 * The clock panel's Repeat form: a message, how often, when first, how many
 * times, and the button that makes the task. A mistake is shown inline, under
 * the fields, in the web's sentence; a create that the hub refuses is said the
 * web's way too. While the request is out the form waits.
 *
 * [onCreating] is the panel's `creating` counter (web `ScheduleTimePicker.tsx`
 * `setCreating`): true when a create is out, false once the hub answered — the
 * panel locks its mode switch and History while one is.
 */
@Composable
internal fun RepeatTaskForm(
    draft: RepeatTaskDraft,
    onDraftChange: (RepeatTaskDraft) -> Unit,
    /** The composer's text; it is the message until the person types their own. */
    composerDraft: String,
    make: TaskMaker,
    /** Called once the task exists: true when the composer's text became it. */
    onCreated: (fromComposer: Boolean) -> Unit,
    permissionMode: String?,
    modeLabel: String?,
    now: () -> Long = System::currentTimeMillis,
    onCreating: (Boolean) -> Unit = {},
) {
    var busy by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<TaskFailure?>(null) }
    fun update(next: RepeatTaskDraft) {
        failure = null
        onDraftChange(next)
    }
    fun submit() {
        // A second tap in the same frame lands before the disabled button recomposes:
        // the request in flight is the lock, so the hub is asked once (web: `creating`).
        if (busy) return
        when (val built = buildRepeatRequest(draft, composerDraft, now())) {
            is TaskBuild.Refused -> failure = TaskFailure.Draft(built.error)
            is TaskBuild.Ok -> {
                busy = true
                onCreating(true)
                make.make(built.value.request, if (built.value.fromComposer) composerDraft else null) { error ->
                    busy = false
                    onCreating(false)
                    if (error == null) onCreated(built.value.fromComposer) else failure = TaskFailure.Request(error)
                }
            }
        }
    }
    TaskFormColumn {
        TaskLabeled(stringResource(R.string.tasks_message)) {
            TaskPromptField(
                draft.text, { update(draft.copy(text = it)) }, Modifier.fillMaxWidth(),
                placeholder = composerDraft.trim().ifEmpty { stringResource(R.string.tasks_message_placeholder) },
                lines = 3, enabled = !busy, tag = "repeat-task-message",
            )
            // The 6 is part of the field's unit: the column's 8 after it makes the web's 14.
            AfterPromptField()
        }
        TaskIntervalField(draft.interval, { update(draft.copy(interval = it)) }, stringResource(R.string.tasks_interval), enabled = !busy, tag = "repeat-task-interval")
        TaskHint(stringResource(R.string.tasks_hint_skip))
        TaskFirstRunField(draft.firstRun, { update(draft.copy(firstRun = it)) }, enabled = !busy, tag = "repeat-task-first-run")
        TaskRunLimitField(draft.stopAfterRuns, { update(draft.copy(stopAfterRuns = it)) }, enabled = !busy, tag = "repeat-task-runs")
        TaskPermissionHint(permissionMode, modeLabel)
        TaskFormError(taskFailureText(failure, R.string.tasks_create_failed))
        if (busy) TaskCreatingLine("repeat-task-creating")
        TaskPrimaryButton(stringResource(R.string.tasks_create_repeat), ::submit, Modifier.fillMaxWidth(), enabled = !busy, tag = "repeat-task-create")
    }
}

/** The clock panel's Queue form: the prompts in their order, the gap between them, when first, and the button that starts it. */
@Composable
internal fun QueueTaskForm(
    draft: QueueTaskDraft,
    onDraftChange: (QueueTaskDraft) -> Unit,
    /** The composer's text; it is the first prompt until the person types one. */
    composerDraft: String,
    make: TaskMaker,
    onCreated: (fromComposer: Boolean) -> Unit,
    permissionMode: String?,
    modeLabel: String?,
    now: () -> Long = System::currentTimeMillis,
    /** The panel's `creating` counter, as on [RepeatTaskForm]. */
    onCreating: (Boolean) -> Unit = {},
) {
    var busy by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<TaskFailure?>(null) }
    fun update(next: QueueTaskDraft) {
        failure = null
        onDraftChange(next)
    }
    fun submit() {
        // One request per create: a tap that lands before the button recomposes is dropped.
        if (busy) return
        when (val built = buildQueueRequest(draft, composerDraft, now())) {
            is TaskBuild.Refused -> failure = TaskFailure.Draft(built.error)
            is TaskBuild.Ok -> {
                busy = true
                onCreating(true)
                make.make(built.value.request, if (built.value.fromComposer) composerDraft else null) { error ->
                    busy = false
                    onCreating(false)
                    if (error == null) onCreated(built.value.fromComposer) else failure = TaskFailure.Request(error)
                }
            }
        }
    }
    TaskFormColumn {
        QueueEditor(
            draft.items, { update(draft.copy(items = it)) },
            firstPlaceholder = if (queueUsesComposer(draft, composerDraft)) composerDraft else null,
            firstPromptCount = queueDraftItems(draft, composerDraft).size,
            enabled = !busy, tag = "queue-task-prompt",
        )
        QueueHints(draft.interval)
        TaskIntervalField(draft.interval, { update(draft.copy(interval = it)) }, stringResource(R.string.tasks_gap_label), enabled = !busy, tag = "queue-task-interval")
        TaskFirstRunField(draft.firstRun, { update(draft.copy(firstRun = it)) }, enabled = !busy, tag = "queue-task-first-run")
        TaskHint(stringResource(R.string.tasks_hint_wake))
        TaskPermissionHint(permissionMode, modeLabel)
        TaskFormError(taskFailureText(failure, R.string.tasks_create_failed))
        if (busy) TaskCreatingLine("queue-task-creating")
        TaskPrimaryButton(stringResource(R.string.tasks_create_queue), ::submit, Modifier.fillMaxWidth(), enabled = !busy, tag = "queue-task-start")
    }
}

/**
 * What the form says while its create is out (web: the button is `disabled`;
 * here the wait is also said in words, under the fields): the panel's lock
 * plus a line that the hub has not answered yet.
 */
@Composable
private fun TaskCreatingLine(tag: String) {
    Text(
        text = stringResource(R.string.tasks_creating),
        style = taskLineStyle,
        color = MaterialTheme.hapiTokens.hint,
        modifier = Modifier.testTag(tag),
    )
}

/**
 * The row's task, editable in place (web `SessionTaskInlineEditor`): the same
 * fields as the clock panel's form, under the row instead of in it — a repeat
 * task's message, interval and run limit; a queue's prompts still to send and
 * its gap. Only what changed is sent; with nothing changed the save button
 * waits. A queue's rows are its unsent prompts as they were when the editor
 * opened: if the queue sent one meanwhile, the rows are made what it has left
 * and the person is asked to look again.
 */
@Composable
internal fun SessionTaskInlineEditor(
    task: SessionTask,
    /** A change of this task is out. */
    busy: Boolean,
    save: TaskSaver,
    onCancel: () -> Unit,
) {
    val isRepeat = task.isRepeat
    var repeat by remember(task.id) { mutableStateOf(if (isRepeat) repeatDraftOf(task) else EMPTY_REPEAT_DRAFT) }
    var queue by remember(task.id) { mutableStateOf(if (isRepeat) EMPTY_QUEUE_DRAFT else queueDraftOf(task)) }
    var failure by remember(task.id) { mutableStateOf<TaskFailure?>(null) }
    var runCountAtOpen by remember(task.id) { mutableIntStateOf(task.runCount) }
    val built = remember(task, repeat, queue) {
        if (isRepeat) buildRepeatEditRequest(task, repeat) else buildQueueEditRequest(task, queue)
    }
    val nothingChanged = built is TaskBuild.Ok && built.value.isEmptyChange
    fun submit() {
        if (!isRepeat && task.runCount != runCountAtOpen) {
            // Nothing is sent: the rows become what the queue has left, so the person reviews and saves again.
            runCountAtOpen = task.runCount
            queue = queueDraftOf(task)
            failure = TaskFailure.Draft(TaskDraftError.QueueStale)
            return
        }
        when (val change = built) {
            is TaskBuild.Refused -> failure = TaskFailure.Draft(change.error, task.runCount)
            is TaskBuild.Ok -> if (change.value.isEmptyChange) {
                onCancel()
            } else {
                save.save(task.id, change.value) { error -> if (error == null) onCancel() else failure = TaskFailure.Request(error) }
            }
        }
    }
    val tokens = MaterialTheme.hapiTokens
    Column(Modifier.fillMaxWidth().testTag("task-editor")) {
        // `mt-2 border-t pt-2`: 8, a hairline, 8 — then the form's own 8 between its parts.
        Spacer(Modifier.height(8.dp))
        Spacer(Modifier.fillMaxWidth().height(1.dp).background(tokens.border))
        Column(Modifier.fillMaxWidth().padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (isRepeat) {
                TaskLabeled(stringResource(R.string.tasks_message)) {
                    TaskPromptField(repeat.text, { failure = null; repeat = repeat.copy(text = it) }, Modifier.fillMaxWidth(), lines = 2, enabled = !busy, tag = "task-edit-message")
                    AfterPromptField()
                }
                TaskIntervalField(repeat.interval, { failure = null; repeat = repeat.copy(interval = it) }, stringResource(R.string.tasks_interval), enabled = !busy, tag = "task-edit-interval")
                TaskHint(stringResource(R.string.tasks_hint_skip))
                TaskRunLimitField(repeat.stopAfterRuns, { failure = null; repeat = repeat.copy(stopAfterRuns = it) }, enabled = !busy, tag = "task-edit-runs")
            } else {
                QueueEditor(
                    queue.items, { failure = null; queue = queue.copy(items = it) },
                    firstPlaceholder = null, firstPromptCount = queueItems(queue.items).size,
                    enabled = !busy, tag = "task-edit-queue",
                )
                QueueHints(queue.interval)
                TaskIntervalField(queue.interval, { failure = null; queue = queue.copy(interval = it) }, stringResource(R.string.tasks_gap_label), enabled = !busy, tag = "task-edit-interval")
            }
            TaskHint(stringResource(R.string.tasks_hint_wake))
            TaskFormError(taskFailureText(failure, R.string.tasks_edit_failed))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                // In a row with a bordered button beside it both stand as tall (the web's `flex` stretches them).
                TaskPrimaryButton(stringResource(R.string.tasks_save_changes), ::submit, Modifier.weight(1f).height(38.dp), enabled = !busy && !nothingChanged, tag = "task-save")
                TaskSecondaryButton(stringResource(R.string.tasks_cancel_edit), onCancel, Modifier.weight(1f), enabled = !busy, tag = "task-cancel")
            }
        }
    }
}
