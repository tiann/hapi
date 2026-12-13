package app.hapi.companion.feature.chat.tasks

import app.hapi.companion.feature.chat.composer.ScheduleSend
import app.hapi.protocol.wire.CreateSessionTaskRequest
import app.hapi.protocol.wire.RunLimit
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskItem
import app.hapi.protocol.wire.SessionTaskLimits
import app.hapi.protocol.wire.UpdateSessionTaskRequest
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlin.math.floor

/**
 * What a person types to make a task or change one, and how it is checked and
 * turned into what the hub takes (web `lib/sessionTasks.ts`: the drafts,
 * `buildRepeatRequest`, `buildQueueRequest`, `buildRepeatEditRequest`,
 * `buildQueueEditRequest`, and the queue editor's moves). Apart from the
 * composables so it can be read on its own.
 */
internal enum class TaskUnit(val ms: Long) {
    MINUTE(60_000L),
    HOUR(3_600_000L),
    DAY(86_400_000L),
}

/** The interval as typed (web `IntervalInput`): a number that is not one yet, and its unit. */
internal data class TaskInterval(val value: String = "10", val unit: TaskUnit = TaskUnit.MINUTE)

/**
 * When a task first runs. [At] is a date and a time typed into two fields
 * (the web's one `datetime-local` box, split for touch keyboards as the
 * scheduled send's is); either may still be empty.
 */
internal sealed interface FirstRun {
    data object Now : FirstRun
    data class At(val date: String = "", val time: String = "") : FirstRun
}

/** A repeat task as typed: one prompt, how often, when first, and how many times (web `RepeatTaskDraft`). */
internal data class RepeatTaskDraft(
    val text: String = "",
    val interval: TaskInterval = TaskInterval(),
    val firstRun: FirstRun = FirstRun.Now,
    /** "" repeats until the task is paused or deleted. */
    val stopAfterRuns: String = "",
)

/** A queue as typed: one prompt per row, how long after one is taken the next goes out, when first (web `QueueTaskDraft`). */
internal data class QueueTaskDraft(
    /** One entry per row; the last row is never removed, only blanked. */
    val items: List<String> = listOf(""),
    val interval: TaskInterval = TaskInterval(),
    val firstRun: FirstRun = FirstRun.Now,
)

/** What is the matter with a draft (web `TaskDraftError`); each has the web's sentence. */
internal enum class TaskDraftError {
    Interval,
    IntervalTooLong,
    Message,
    MessageTooLong,
    Queue,
    TooMany,
    FirstRun,
    FirstRunTooFar,
    Runs,
    RunsBelowSent,
    /** The queue sent a prompt while its editor was open; the rows shown are no longer what is left. */
    QueueStale,
}

/** A task to make, and whether the composer's text became it (it is cleared from the composer once the task exists). */
internal data class TaskToMake(val request: CreateSessionTaskRequest, val fromComposer: Boolean)

/** What came of checking a draft: the thing the hub takes, or what is the matter with the draft. */
internal sealed interface TaskBuild<out T> {
    data class Ok<T>(val value: T) : TaskBuild<T>
    data class Refused(val error: TaskDraftError) : TaskBuild<Nothing>
}

internal val EMPTY_REPEAT_DRAFT = RepeatTaskDraft()
internal val EMPTY_QUEUE_DRAFT = QueueTaskDraft()

// ------------------------------------------------------------------ reading the fields --

/** The interval as typed, in ms; null while the field is not a positive number. */
internal fun intervalMs(interval: TaskInterval): Long? {
    val value = interval.value.trim().toDoubleOrNull() ?: return null
    if (value.isNaN() || value.isInfinite() || value <= 0) return null
    return Math.round(value * interval.unit.ms)
}

private fun checkInterval(ms: Long): TaskDraftError? = when {
    ms < SessionTaskLimits.MIN_INTERVAL_MS -> TaskDraftError.Interval
    ms > SessionTaskLimits.MAX_INTERVAL_MS -> TaskDraftError.IntervalTooLong
    else -> null
}

private fun checkMessage(text: String): TaskDraftError? =
    if (text.length > SessionTaskLimits.MAX_TEXT_LENGTH) TaskDraftError.MessageTooLong else null

/**
 * The first run as typed: nothing (now), the moment, or what is wrong with
 * it (web `readFirstRun`: the hub tolerates a minute back, and a year ahead).
 */
private fun firstRun(first: FirstRun, now: Long, zone: ZoneId): TaskBuild<Long?> = when (first) {
    FirstRun.Now -> TaskBuild.Ok(null)
    is FirstRun.At -> {
        // A shape the two fields cannot complete (a February 30th, "9:9") reads as a first run that is not ahead.
        val ms = ScheduleSend.parseSpecificInput(first.date, first.time, zone)
        when {
            ms == null || ms < now - SessionTaskLimits.START_GRACE_MS -> TaskBuild.Refused(TaskDraftError.FirstRun)
            ms > now + SessionTaskLimits.MAX_START_OFFSET_MS -> TaskBuild.Refused(TaskDraftError.FirstRunTooFar)
            else -> TaskBuild.Ok(ms)
        }
    }
}

/** A whole number of runs 1 … [SessionTaskLimits.MAX_RUNS]; nothing for an empty field. */
private fun readRuns(raw: String): TaskBuild<Int?> = when {
    raw.isBlank() -> TaskBuild.Ok(null)
    else -> raw.trim().toIntOrNull()?.takeIf { it in 1..SessionTaskLimits.MAX_RUNS }?.let { TaskBuild.Ok(it) } ?: TaskBuild.Refused(TaskDraftError.Runs)
}

private fun checkQueue(prompts: List<String>): TaskDraftError? = when {
    prompts.isEmpty() -> TaskDraftError.Queue
    prompts.size > SessionTaskLimits.MAX_ITEMS -> TaskDraftError.TooMany
    prompts.any { it.length > SessionTaskLimits.MAX_TEXT_LENGTH } -> TaskDraftError.MessageTooLong
    else -> null
}

/** Where a first run falls short of the web's range, for a form that shows it; null when it is acceptable or not yet whole. */
internal fun firstRunIssue(first: FirstRun, now: Long, zone: ZoneId): TaskDraftError? = (firstRun(first, now, zone) as? TaskBuild.Refused)?.error

/** The first whole minute that is still at least a minute ahead: what "At a set time" starts with (web `minDateTimeLocal`). */
internal fun earliestFirstRun(now: Long, zone: ZoneId = ZoneId.systemDefault()): FirstRun.At {
    val ms = Math.floorDiv(now + SessionTaskLimits.MIN_INTERVAL_MS + 59_999, 60_000L) * 60_000L
    val moment = Instant.ofEpochMilli(ms).atZone(zone)
    return FirstRun.At(
        date = moment.format(DateTimeFormatter.ofPattern("yyyy-MM-dd")),
        time = moment.format(DateTimeFormatter.ofPattern("HH:mm")),
    )
}

/** An interval as the forms show one that already exists (web `describeIntervalMs`: the largest unit it is whole in). */
internal fun intervalOf(ms: Long): TaskInterval = when {
    ms % TaskUnit.DAY.ms == 0L -> TaskInterval((ms / TaskUnit.DAY.ms).toString(), TaskUnit.DAY)
    ms % TaskUnit.HOUR.ms == 0L -> TaskInterval((ms / TaskUnit.HOUR.ms).toString(), TaskUnit.HOUR)
    else -> TaskInterval(plainCount(ms / TaskUnit.MINUTE.ms.toDouble()), TaskUnit.MINUTE)
}

/** A count as the web writes it: `10`, `1.5` — never `10.0`. */
private fun plainCount(value: Double): String = if (value.isFinite() && value == floor(value)) value.toLong().toString() else value.toString()

// ------------------------------------------------------------------ making a task --

/** `message` is what the form shows: its own text, or the composer draft it was prefilled from. */
internal fun repeatDraftMessage(draft: RepeatTaskDraft, composerDraft: String): String = draft.text.ifEmpty { composerDraft }

/** The queue editor offers the composer's text as the first prompt while the first row is blank. */
internal fun queueUsesComposer(draft: QueueTaskDraft, composerDraft: String): Boolean =
    composerDraft.isNotBlank() && draft.items.firstOrNull()?.isBlank() != false

/** The queue editor's prompts without its blank rows. */
internal fun queueItems(items: List<String>): List<String> = items.filter { it.isNotBlank() }

/** The prompts a queue sends: its typed rows, with the composer's text standing in for a blank first row. */
internal fun queueDraftItems(draft: QueueTaskDraft, composerDraft: String): List<String> {
    val items = draft.items.toMutableList()
    if (queueUsesComposer(draft, composerDraft) && items.isNotEmpty()) items[0] = composerDraft
    return queueItems(items)
}

internal fun buildRepeatRequest(draft: RepeatTaskDraft, composerDraft: String, now: Long, zone: ZoneId = ZoneId.systemDefault()): TaskBuild<TaskToMake> {
    val ms = intervalMs(draft.interval) ?: return TaskBuild.Refused(TaskDraftError.Interval)
    checkInterval(ms)?.let { return TaskBuild.Refused(it) }
    val message = repeatDraftMessage(draft, composerDraft)
    if (message.isBlank()) return TaskBuild.Refused(TaskDraftError.Message)
    checkMessage(message)?.let { return TaskBuild.Refused(it) }
    val startAtBuild = firstRun(draft.firstRun, now, zone)
    if (startAtBuild is TaskBuild.Refused) return startAtBuild
    val runsBuild = readRuns(draft.stopAfterRuns)
    if (runsBuild is TaskBuild.Refused) return runsBuild
    val startAt = (startAtBuild as TaskBuild.Ok).value
    val runs = (runsBuild as TaskBuild.Ok).value
    return TaskBuild.Ok(
        TaskToMake(
            request = CreateSessionTaskRequest.repeat(message, ms, startAt = startAt, maxRuns = runs),
            fromComposer = draft.text.isEmpty() && composerDraft.isNotBlank(),
        ),
    )
}

internal fun buildQueueRequest(draft: QueueTaskDraft, composerDraft: String = "", now: Long, zone: ZoneId = ZoneId.systemDefault()): TaskBuild<TaskToMake> {
    val ms = intervalMs(draft.interval) ?: return TaskBuild.Refused(TaskDraftError.Interval)
    checkInterval(ms)?.let { return TaskBuild.Refused(it) }
    val prompts = queueDraftItems(draft, composerDraft)
    checkQueue(prompts)?.let { return TaskBuild.Refused(it) }
    val startAtBuild = firstRun(draft.firstRun, now, zone)
    if (startAtBuild is TaskBuild.Refused) return startAtBuild
    return TaskBuild.Ok(TaskToMake(request = CreateSessionTaskRequest.queue(prompts, ms, startAt = (startAtBuild as TaskBuild.Ok).value), fromComposer = queueUsesComposer(draft, composerDraft)))
}

// ------------------------------------------------------------------ changing one --

/** The prompts a queue has not sent yet: the only ones its editor may change. */
internal fun unsentQueueItems(task: SessionTask): List<String> = task.items.drop(task.runCount).map { it.text }

/** The rows of a queue's editor: its unsent prompts, or one blank row once it has sent them all. */
internal fun queueEditorRows(task: SessionTask): List<String> = unsentQueueItems(task).ifEmpty { listOf("") }

/** The form fields of an existing repeat task, for the editor under its row (web `taskToDraft`). The editor does not offer a first run. */
internal fun repeatDraftOf(task: SessionTask): RepeatTaskDraft = RepeatTaskDraft(
    text = task.items.firstOrNull()?.text.orEmpty(),
    interval = intervalOf(task.intervalMs),
    stopAfterRuns = task.maxRuns?.toString().orEmpty(),
)

internal fun queueDraftOf(task: SessionTask): QueueTaskDraft = QueueTaskDraft(items = queueEditorRows(task), interval = intervalOf(task.intervalMs),
)

/** Changes to a repeat task: only the fields that differ from the task, so an untouched run limit is not cleared. */
internal fun buildRepeatEditRequest(task: SessionTask, draft: RepeatTaskDraft): TaskBuild<UpdateSessionTaskRequest> {
    val ms = intervalMs(draft.interval) ?: return TaskBuild.Refused(TaskDraftError.Interval)
    checkInterval(ms)?.let { return TaskBuild.Refused(it) }
    if (draft.text.isBlank()) return TaskBuild.Refused(TaskDraftError.Message)
    checkMessage(draft.text)?.let { return TaskBuild.Refused(it) }
    val runsBuild = readRuns(draft.stopAfterRuns)
    if (runsBuild is TaskBuild.Refused) return runsBuild
    val runs = (runsBuild as TaskBuild.Ok).value
    if (runs != null && runs < task.runCount) return TaskBuild.Refused(TaskDraftError.RunsBelowSent)
    return TaskBuild.Ok(
        UpdateSessionTaskRequest(
            text = draft.text.takeIf { it != task.items.firstOrNull()?.text },
            intervalMs = ms.takeIf { it != task.intervalMs },
            maxRuns = if (runs == task.maxRuns) null else RunLimit(runs),
        ),
    )
}

/** Changes to a queue: the prompts still to send, and the gap between them. */
internal fun buildQueueEditRequest(task: SessionTask, draft: QueueTaskDraft): TaskBuild<UpdateSessionTaskRequest> {
    val ms = intervalMs(draft.interval) ?: return TaskBuild.Refused(TaskDraftError.Interval)
    checkInterval(ms)?.let { return TaskBuild.Refused(it) }
    val prompts = queueItems(draft.items)
    val current = unsentQueueItems(task)
    // A queue that still has prompts to send keeps at least one; one that sent them all has only its gap left to change.
    if (prompts.isEmpty() && current.isNotEmpty()) return TaskBuild.Refused(TaskDraftError.Queue)
    // Unlike a queue being made, a queue with nothing left to send may keep its empty rows: only its gap changes then.
    if (prompts.size > SessionTaskLimits.MAX_ITEMS) return TaskBuild.Refused(TaskDraftError.TooMany)
    if (prompts.any { it.length > SessionTaskLimits.MAX_TEXT_LENGTH }) return TaskBuild.Refused(TaskDraftError.MessageTooLong)
    return TaskBuild.Ok(
        UpdateSessionTaskRequest(
            items = prompts.takeIf { it.isNotEmpty() && it != current }?.map { SessionTaskItem(it) },
            intervalMs = ms.takeIf { it != task.intervalMs },
        ),
    )
}

/** Whether a built change carries anything (`changed` on the web): an empty one is not sent, the editor just closes. */
internal val UpdateSessionTaskRequest.isEmptyChange: Boolean
    get() = paused == null && text == null && items == null && intervalMs == null && maxRuns == null

/** A row of the queue editor moved (web `moveQueueItem`); out of range or nowhere is no move. */
internal fun moveQueueItem(items: List<String>, from: Int, to: Int): List<String> {
    if (to < 0 || to >= items.size || from == to) return items
    val next = items.toMutableList()
    val moved = next.removeAt(from)
    next.add(to, moved)
    return next
}
