package app.hapi.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The limits the hub keeps (`SESSION_TASK_*` in `shared/src/sessionTasks.ts`). */
object SessionTaskLimits {
    const val MIN_INTERVAL_MS: Long = 60_000L
    const val MAX_INTERVAL_MS: Long = 30L * 24 * 60 * 60 * 1000
    const val MAX_ITEMS: Int = 50
    const val MAX_TEXT_LENGTH: Int = 20_000
    const val MAX_RUNS: Int = 10_000
    /** How far ahead a task's first run may be. */
    const val MAX_START_OFFSET_MS: Long = 366L * 24 * 60 * 60 * 1000
    /** Tolerance for a first-run time that is already in the past (clock skew, a slow request). */
    const val START_GRACE_MS: Long = 60_000L
    /** A session may not hold more active tasks than this; the hub answers `too_many_tasks`. */
    const val MAX_ACTIVE_PER_SESSION: Int = 20
}

@Serializable
data class SessionTaskItem(
    val text: String,
)

/**
 * One task of a session (`SessionTaskSchema`). Every key is always on the
 * wire, the nullable ones as `null`.
 */
@Serializable
data class SessionTask(
    val id: String,
    val sessionId: String,
    /** [KIND_REPEAT] or [KIND_QUEUE]. */
    val kind: String,
    /** [STATE_ACTIVE] or [STATE_PAUSED]. */
    val state: String,
    /** `repeat`: one entry. `queue`: the prompts in sending order. */
    val items: List<SessionTaskItem> = emptyList(),
    val intervalMs: Long = 0L,
    /** `repeat`: stop after this many sends. `queue`: null (the item list bounds it). */
    val maxRuns: Int? = null,
    /** Prompts sent so far. */
    val runCount: Int = 0,
    /** Total sends when the task ends on its own, else null. */
    val totalRuns: Int? = null,
    /**
     * When the next prompt goes out: null while paused, and also while a
     * `queue` task waits for the agent to take the prompt it just sent.
     */
    val nextRunAt: Long? = null,
    /** A prompt this task sent has not been taken by the agent yet. */
    val pending: Boolean = false,
    /** When the task was meant to run first (epoch ms). */
    val startAt: Long = 0L,
    val lastRunAt: Long? = null,
    /** A [SessionTaskError]: why the last run did not go out. Clears on the next successful run. */
    val lastError: String? = null,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
) {
    val isRepeat: Boolean get() = kind == KIND_REPEAT
    val isQueue: Boolean get() = kind == KIND_QUEUE
    val isPaused: Boolean get() = state == STATE_PAUSED

    companion object {
        const val KIND_REPEAT = "repeat"
        const val KIND_QUEUE = "queue"
        const val STATE_ACTIVE = "active"
        const val STATE_PAUSED = "paused"
    }
}

/**
 * Why the last run did not go out (`SessionTaskErrorCodeSchema`). None of
 * them pauses the task by itself: the hub keeps a due task due and shows the
 * reason, so it goes on by itself once the cause is gone.
 */
object SessionTaskError {
    /** The session's machine has no runner. */
    const val MACHINE_OFFLINE = "machine_offline"
    /** The session cannot be resumed right now. */
    const val SESSION_UNAVAILABLE = "session_unavailable"
    /** The session is archived; nothing wakes an archived session. */
    const val SESSION_ARCHIVED = "session_archived"
    /** The prompt was sent, but whether the agent took it is unknown. */
    const val PROMPT_INDETERMINATE = "prompt_indeterminate"
    /** The prompt was sent and the session was woken repeatedly, but the agent never took it. */
    const val PROMPT_NOT_TAKEN = "prompt_not_taken"
    /** Anything else that stopped a run. */
    const val SEND_FAILED = "send_failed"
}

/**
 * `POST /api/sessions/:id/tasks` — a task to make (`CreateSessionTaskRequestSchema`):
 * [SessionTask.KIND_REPEAT] with its one prompt in [text], or
 * [SessionTask.KIND_QUEUE] with its prompts in [items]. The app's JSON leaves
 * null properties out, which is what the hub reads as "not given".
 */
@Serializable
data class CreateSessionTaskRequest(
    val kind: String,
    val intervalMs: Long,
    val text: String? = null,
    val items: List<SessionTaskItem>? = null,
    /** First run. Defaults to now. */
    val startAt: Long? = null,
    /** `repeat`: stop after this many sends. */
    val maxRuns: Int? = null,
) {
    companion object {
        fun repeat(text: String, intervalMs: Long, startAt: Long? = null, maxRuns: Int? = null) =
            CreateSessionTaskRequest(kind = SessionTask.KIND_REPEAT, intervalMs = intervalMs, text = text, startAt = startAt, maxRuns = maxRuns)

        fun queue(items: List<String>, intervalMs: Long, startAt: Long? = null) =
            CreateSessionTaskRequest(kind = SessionTask.KIND_QUEUE, intervalMs = intervalMs, items = items.map { SessionTaskItem(it) }, startAt = startAt)
    }
}

/**
 * A run limit as a change to a task sets it (`maxRuns: z.number().nullable().optional()`):
 * a number, or [NONE] — `null` on purpose, which removes the limit. It is
 * written even as `null`, where the app's JSON would leave a null out; a
 * change that does not touch the limit has no [RunLimit] at all.
 */
data class RunLimit(val value: Int?) {
    companion object {
        val NONE = RunLimit(null)
    }
}

/** The change as the hub takes it: what is null is left out — except a [RunLimit] that removes the limit, which is `null` on purpose. */
fun UpdateSessionTaskRequest.toJson(): JsonObject = buildJsonObject {
    paused?.let { put("paused", it) }
    text?.let { put("text", it) }
    items?.let { prompts -> put("items", JsonArray(prompts.map { item -> buildJsonObject { put("text", item.text) } })) }
    intervalMs?.let { put("intervalMs", it) }
    maxRuns?.let { put("maxRuns", it.value?.let(::JsonPrimitive) ?: JsonNull) }
}

/**
 * `PATCH /api/sessions/:id/tasks/:taskId` — a change to one task. The body
 * carries only what changes; which fields apply depends on the task's kind
 * (the hub answers `wrong_task_kind` otherwise): [text] and [maxRuns] are for
 * a `repeat` task, [items] are the prompts a `queue` task has not sent yet.
 * At least one field is always sent; it goes on the wire through [toJson].
 */
data class UpdateSessionTaskRequest(
    val paused: Boolean? = null,
    /** `repeat`: its one prompt. */
    val text: String? = null,
    /** `queue`: the prompts it has not sent yet. */
    val items: List<SessionTaskItem>? = null,
    val intervalMs: Long? = null,
    /** The limit as this change sets it; null leaves it as it is. On the wire through [toJson]. */
    val maxRuns: RunLimit? = null,
)

/** One line of what a task did (`SessionTaskRunSchema`): a prompt it sent, a slot it skipped, or a run that could not go out. */
@Serializable
data class SessionTaskRun(
    val id: String,
    val sessionId: String,
    /** The task's id. The task itself is deleted once it finishes; its runs stay. */
    val taskId: String,
    val taskKind: String = "",
    /** 1-based number of the prompt, or null when no prompt was sent. */
    val runNumber: Int? = null,
    /** `sent`, `skipped`, `failed` or `cancelled`. */
    val outcome: String,
    /** When this run was due. */
    val scheduledFor: Long? = null,
    val recordedAt: Long = 0L,
    /** For `sent`: when the agent took the prompt, or null while it is still waiting. */
    val takenAt: Long? = null,
    /** For `skipped` and `failed`: the reason; `cancel_unconfirmed` on a row whose cancel no CLI confirmed. */
    val detail: String? = null,
    /** Start of the prompt's text, so a finished task's runs stay readable. */
    val preview: String? = null,
)

/** `GET /api/sessions/:id/tasks/history?limit=` — the newest runs first. */
@Serializable
data class SessionTaskRunListResponse(
    val runs: List<SessionTaskRun> = emptyList(),
)

/** The answer to reading a task, making one and changing one. */
@Serializable
data class SessionTaskResponse(
    val task: SessionTask,
)

/** `GET /api/sessions/:id/tasks`. */
@Serializable
data class SessionTaskListResponse(
    val tasks: List<SessionTask> = emptyList(),
)

/**
 * `DELETE /api/sessions/:id/tasks/:taskId`: what became of a prompt the task
 * had sent and the agent had not taken yet.
 */
@Serializable
data class SessionTaskDeleteResponse(
    val ok: Boolean = true,
    /** [PROMPT_NONE] (there was no such prompt), [PROMPT_CANCELLED], [PROMPT_TAKEN] (the agent got it first), or [PROMPT_UNCONFIRMED]. */
    val prompt: String = PROMPT_NONE,
) {
    companion object {
        const val PROMPT_NONE = "none"
        const val PROMPT_CANCELLED = "cancelled"
        const val PROMPT_TAKEN = "taken"
        const val PROMPT_UNCONFIRMED = "unconfirmed"
    }
}

/**
 * localId prefix of the messages a session task inserts
 * (`SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX`, `shared/src/sessionTasks.ts`):
 * `hapi-task:<taskId>:<runNumber>`. A row with such a localId is the task's
 * to manage, not the user's: it offers Skip (an ordinary cancel), never
 * Edit, Steer, or a manual "send now" (web `queuedMessageActions.tsx`
 * `fromTask`).
 */
const val SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX = "hapi-task:"

/** Whether [localId] names a message a session task inserted (web `isSessionTaskMessageLocalId`). */
fun isSessionTaskMessageLocalId(localId: String?): Boolean =
    localId != null && localId.startsWith(SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX)
