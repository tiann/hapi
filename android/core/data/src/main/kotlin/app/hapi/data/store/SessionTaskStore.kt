package app.hapi.data.store

import app.hapi.data.api.ApiError
import app.hapi.data.api.SessionTasksApi
import app.hapi.protocol.wire.CreateSessionTaskRequest
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskDeleteResponse
import app.hapi.protocol.wire.SessionTaskItem
import app.hapi.protocol.wire.SessionTaskRun
import app.hapi.protocol.wire.UpdateSessionTaskRequest
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import kotlinx.coroutines.launch

/**
 * What is known of one session's repeat and queue tasks (web `useSessionTasks`:
 * `tasks`, `error`, `unsupported`).
 */
data class SessionTasksState(
    val tasks: List<SessionTask> = emptyList(),
    /** The hub has answered for the list at least once (a failed attempt counts). */
    val loaded: Boolean = false,
    /**
     * The list could not be read on a hub that has the routes — the panel says
     * so and offers a retry. It stays while the list is asked again: without
     * that it blinked out on every refetch (web `useFailedWhileAsking`).
     */
    val error: String? = null,
    /** The hub predates session tasks (it answers 404), so nothing of tasks is shown. */
    val unsupported: Boolean = false,
    /** The tasks a change is being asked of the hub for; their rows' buttons wait meanwhile. */
    val busy: Set<String> = emptySet(),
) {
    fun isBusy(taskId: String): Boolean = taskId in busy

    /** The task part of the pending panel has something to show: a row, or a failed read to retry (web `SessionTaskList`). */
    val shown: Boolean get() = !unsupported && (tasks.isNotEmpty() || error != null)

    /** A task is held up, or the list could not be read: worth a look (web `needsAttention`). */
    val needsAttention: Boolean get() = !unsupported && (error != null || tasks.any { it.lastError != null })
}

/**
 * The sessions' repeat and queue tasks, one [SessionTasksState] per session,
 * for every chat of this hub (web `useSessionTasks` + `useSessionTaskMutations`).
 *
 * A change — pause, resume, run now, delete — is written to the list first, so
 * the row shows it at once, and put back when the hub refuses it; except that a
 * 404 for one task means it is gone: the row then stays removed instead of
 * coming back with buttons that cannot work. After every change the list is
 * read again, as on the web. The hub also says on the SSE stream when the tasks
 * changed (`session-tasks-changed`, [onTasksChanged]).
 */
class SessionTaskStore(
    private val api: SessionTasksApi,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val states = ConcurrentHashMap<String, MutableStateFlow<SessionTasksState>>()
    /** The sessions whose list is being read. */
    private val reading = ConcurrentHashMap.newKeySet<String>()
    /** Sessions asked for again while their list was being read: one more read follows that one. */
    private val again = ConcurrentHashMap.newKeySet<String>()

    fun state(sessionId: String): StateFlow<SessionTasksState> = flowOf(sessionId)

    fun current(sessionId: String): SessionTasksState = flowOf(sessionId).value

    private fun flowOf(sessionId: String): MutableStateFlow<SessionTasksState> =
        states.getOrPut(sessionId) { MutableStateFlow(SessionTasksState()) }

    /**
     * Reads the list again in [scope]. Both SSE pipes name the same change, so
     * a read that is already out is not started twice — the request is kept,
     * and one read follows the one that is out.
     */
    fun refresh(sessionId: String) {
        if (!reading.add(sessionId)) {
            again.add(sessionId)
            return
        }
        scope.launch {
            try {
                do {
                    again.remove(sessionId)
                    read(sessionId)
                } while (again.remove(sessionId))
            } finally {
                reading.remove(sessionId)
            }
        }
    }

    /** Reads the list again and returns when it is answered. */
    suspend fun refreshNow(sessionId: String) = read(sessionId)

    suspend fun refreshAfterGap(sessionId: String) {
        invalidateHistory(sessionId)
        read(sessionId)
    }

    /** `session-tasks-changed`: refresh once per replayable event, across both SSE pipes. */
    fun onTasksChanged(sessionId: String, eventId: String? = null) {
        synchronized(historyLock) {
            // Older hubs can omit the id. Identical session-only payloads
            // do not prove duplication, so accept both in that case.
            if (!eventId.isNullOrEmpty()) {
                if (!seenTaskEvents.add(sessionId to eventId)) return
                if (seenTaskEvents.size > TASK_EVENT_DEDUP_LIMIT) seenTaskEvents.remove(seenTaskEvents.first())
            }
            invalidateHistoryLocked(sessionId)
        }
        refresh(sessionId)
    }

    /** Session ids whose tasks have been tracked in this store (for gap resync). */
    fun knownSessionIds(): Set<String> = states.keys.toSet()

    /** Everything that is known of is read again (a `gap` handshake: the web's full refetch). */
    fun refreshAll() {
        states.keys.forEach(::refresh)
    }

    /** The session is gone: nothing of it is kept. */
    fun remove(sessionId: String) {
        states.remove(sessionId)
        synchronized(historyLock) {
            history.remove(sessionId)
            mutableHistoryStale.value = mutableHistoryStale.value - sessionId
            _historyUnsupported.value = _historyUnsupported.value - sessionId
        }
    }

    private suspend fun read(sessionId: String) {
        val state = flowOf(sessionId)
        try {
            val answer = api.listSessionTasks(sessionId)
            state.update { current ->
                // A task a change is out for keeps what was shown of it until that change settles: a read that lands
                // meanwhile still holds what the hub had before it.
                val shown = current.tasks.filter { it.id in current.busy }.associateBy { it.id }
                SessionTasksState(tasks = answer.tasks.map { shown[it.id] ?: it }, loaded = true, busy = current.busy)
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (e: Exception) {
            state.update { old ->
                if (isGone(e)) {
                    // A 404 stays known while a request is out after it (web `useUnsupportedOnceSeen`).
                    SessionTasksState(loaded = true, unsupported = true, busy = old.busy)
                } else {
                    // The rows it had stay, as the web's query keeps its last data.
                    old.copy(loaded = true, error = e.message ?: e::class.simpleName)
                }
            }
        }
    }

    /**
     * Makes a task. It joins the list when the hub answers with it (nothing is
     * shown before: there is no task yet to show).
     */
    suspend fun create(sessionId: String, request: CreateSessionTaskRequest): Result<SessionTask> {
        val outcome = asked { api.createSessionTask(sessionId, request).task }
        outcome.getOrNull()?.let { task -> flowOf(sessionId).update { it.copy(tasks = upsertSessionTask(it.tasks, task)) } }
        refresh(sessionId)
        return outcome
    }

    /** Pauses or resumes a task. The answer is the task as the hub has it. */
    suspend fun setPaused(sessionId: String, taskId: String, paused: Boolean): Result<SessionTask> =
        update(sessionId, taskId, UpdateSessionTaskRequest(paused = paused))

    /**
     * Any change to a task (web `updateTask`): whether it is paused, what it
     * sends, how often, its limit. The row shows the change as the hub will
     * apply it ([applySessionTaskEdit]) and is put back if the hub refuses it.
     */
    suspend fun update(sessionId: String, taskId: String, request: UpdateSessionTaskRequest): Result<SessionTask> = change(
        sessionId, taskId,
        show = { tasks -> tasks.map { if (it.id == taskId) applySessionTaskEdit(it, request, now()) else it } },
        ask = { api.updateSessionTask(sessionId, taskId, request).task },
    )

    /** The newest runs of the session's tasks; asked for while the history is open, as on the web. */
    suspend fun runs(sessionId: String, limit: Int = 50): Result<List<SessionTaskRun>> =
        asked { api.listSessionTaskRuns(sessionId, limit).runs }

    private suspend fun <T> asked(ask: suspend () -> T): Result<T> = try {
        Result.success(ask())
    } catch (cancellation: CancellationException) {
        throw cancellation
    } catch (e: Exception) {
        Result.failure<T>(e)
    }

    /** The sessions whose hub answered the history route with 404: there the clock panel's History stays hidden. */
    private val _historyUnsupported = MutableStateFlow<Set<String>>(emptySet())
    val historyUnsupported: StateFlow<Set<String>> = _historyUnsupported

    private class HistorySlot(var generation: Long = 0, var answer: HistoryAnswer? = null)
    private data class HistoryAnswer(val limit: Int, val at: Long, val runs: List<SessionTaskRun>)
    private val historyLock = Any()
    private val history = mutableMapOf<String, HistorySlot>()
    private val seenTaskEvents = LinkedHashSet<Pair<String, String>>()
    private val mutableHistoryStale = MutableStateFlow<Map<String, Long>>(emptyMap())

    /** The generation of each session's last history invalidation; observers re-ask when it moves. */
    val historyStale: StateFlow<Map<String, Long>> = mutableHistoryStale.asStateFlow()

    /** Drops the session's cached history answer (web query invalidation; see [historyStale]). */
    fun invalidateHistory(sessionId: String) {
        synchronized(historyLock) { invalidateHistoryLocked(sessionId) }
    }

    private fun invalidateHistoryLocked(sessionId: String) {
        val slot = history.getOrPut(sessionId) { HistorySlot() }
        slot.answer = null
        slot.generation += 1L
        mutableHistoryStale.value = mutableHistoryStale.value + (sessionId to slot.generation)
    }

    /**
     * The newest runs of a session's tasks, for the clock panel's History (web
     * `useSessionTaskHistory`): the last [limit] of them. A hub that fails is asked
     * twice more, a second and then two seconds later, before its failure is said; one
     * that answers 404 has no history route, which is remembered for the session and
     * told as [TaskHistory.Unsupported].
     */
    suspend fun history(sessionId: String, limit: Int = 50): TaskHistory {
        val (slot, generation) = synchronized(historyLock) {
            val current = this.history.getOrPut(sessionId) { HistorySlot() }
            current.answer?.let { answer ->
                if (answer.limit == limit && now() - answer.at < HISTORY_FRESH_MS) return TaskHistory.Runs(answer.runs)
            }
            current to current.generation
        }
        var failure: Throwable? = null
        repeat(HISTORY_ASKS) { attempt ->
            // Off the caller's thread: the panel asks from the composition's, and a main thread may not read a body of this size.
            val result = withContext(Dispatchers.IO) { runs(sessionId, limit) }
            result.getOrNull()?.let { runs ->
                // Check and publish together. A removed/reopened session also
                // has a different slot even if its generation starts at zero.
                synchronized(historyLock) {
                    if (this.history[sessionId] === slot && slot.generation == generation) {
                        slot.answer = HistoryAnswer(limit, now(), runs)
                    }
                }
                return TaskHistory.Runs(runs)
            }
            val cause = checkNotNull(result.exceptionOrNull())
            if (isGone(cause)) {
                synchronized(historyLock) {
                    if (this.history[sessionId] === slot && slot.generation == generation) {
                        _historyUnsupported.value = _historyUnsupported.value + sessionId
                    }
                }
                return TaskHistory.Unsupported
            }
            failure = cause
            if (attempt < HISTORY_ASKS - 1) delay(HISTORY_RETRY_MS[attempt])
        }
        return TaskHistory.Failed(checkNotNull(failure))
    }

    /** Sends the task's next prompt now; the row is active and due at once until the hub answers. */
    suspend fun runNow(sessionId: String, taskId: String): Result<SessionTask> = change(
        sessionId, taskId,
        show = { tasks -> applySessionTaskRunNow(tasks, taskId, now()) },
        ask = { api.runSessionTaskNow(sessionId, taskId).task },
    )

    /** Deletes a task; the row leaves at once and comes back if the hub refuses. */
    suspend fun delete(sessionId: String, taskId: String): Result<SessionTaskDeleteResponse> = change(
        sessionId, taskId,
        show = { tasks -> removeSessionTask(tasks, taskId) },
        ask = { api.deleteSessionTask(sessionId, taskId) },
    )

    private suspend fun <T> change(
        sessionId: String,
        taskId: String,
        show: (List<SessionTask>) -> List<SessionTask>,
        ask: suspend () -> T,
    ): Result<T> {
        val state = flowOf(sessionId)
        // Only this task's row is put back: a change to another task may have been shown or settled meanwhile.
        val before = state.value.tasks.firstOrNull { it.id == taskId }
        state.update { it.copy(tasks = show(it.tasks), busy = it.busy + taskId) }
        val outcome = try {
            Result.success(ask())
        } catch (cancellation: CancellationException) {
            state.update { current -> current.copy(tasks = current.tasks.map { if (it.id == taskId) before ?: it else it }, busy = current.busy - taskId) }
            throw cancellation
        } catch (e: Exception) {
            Result.failure<T>(e)
        }
        state.update { current ->
            when {
                outcome.isSuccess -> current.copy(
                    tasks = (outcome.getOrNull() as? SessionTask)?.let { task -> upsertSessionTask(current.tasks, task) } ?: current.tasks,
                    busy = current.busy - taskId,
                )
                // The task is gone: the row stays as the change left it — not there.
                isGone(outcome.exceptionOrNull()) -> current.copy(tasks = removeSessionTask(current.tasks, taskId), busy = current.busy - taskId)
                // Refused: the row goes back to what it was; the rest stays as it is.
                else -> current.copy(tasks = current.tasks.map { if (it.id == taskId) before ?: it else it }, busy = current.busy - taskId)
            }
        }
        refresh(sessionId)
        return outcome
    }

    private fun isGone(e: Throwable?): Boolean = (e as? ApiError)?.status == 404
}

/** The history is asked at most this many times before a failure is said (web `shouldRetrySessionTasksQuery`). */
private const val HISTORY_ASKS = 3
private val HISTORY_RETRY_MS = longArrayOf(1_000L, 2_000L)
/** An answer this young is given again without asking (web `staleTime`). */
private const val HISTORY_FRESH_MS = 15_000L
/** Bounded event identities; the hub's SSE replay window is also bounded. */
private const val TASK_EVENT_DEDUP_LIMIT = 4_096

/**
 * Applies a change to the task as the hub will (web `applySessionTaskEdit`),
 * so the row updates before the answer arrives.
 */
internal fun applySessionTaskEdit(task: SessionTask, request: UpdateSessionTaskRequest, now: Long): SessionTask {
    var next = task
    val paused = request.paused
    if (paused != null) {
        // The hub has no next run to show while the task is paused; a resumed one reports it.
        next = next.copy(
            state = if (paused) SessionTask.STATE_PAUSED else SessionTask.STATE_ACTIVE,
            nextRunAt = if (paused) null else next.nextRunAt,
            lastError = if (paused) next.lastError else null,
        )
    }
    val text = request.text
    if (text != null && next.isRepeat) next = next.copy(items = listOf(SessionTaskItem(text)))
    val items = request.items
    if (items != null && next.isQueue) next = next.copy(items = next.items.take(next.runCount) + items)
    val interval = request.intervalMs
    if (interval != null) {
        // A new interval re-anchors an active task with nothing pending to now + interval.
        next = next.copy(
            intervalMs = interval,
            nextRunAt = if (next.state == SessionTask.STATE_ACTIVE && !next.pending && next.runCount > 0) now + interval else next.nextRunAt,
        )
    }
    request.maxRuns?.let { next = next.copy(maxRuns = it.value) }
    return next
}

// ---- the list edits, apart from the store so they can be read on their own (web `applySessionTaskPaused`, …) ----

/** The hub has no next run to show while the task is paused, and a resumed one's last error does not survive the resume. */
internal fun applySessionTaskPaused(tasks: List<SessionTask>, taskId: String, paused: Boolean): List<SessionTask> {
    val state = if (paused) SessionTask.STATE_PAUSED else SessionTask.STATE_ACTIVE
    var changed = false
    val next = tasks.map { task ->
        if (task.id != taskId || task.state == state) {
            task
        } else {
            changed = true
            task.copy(
                state = state,
                nextRunAt = if (paused) null else task.nextRunAt,
                lastError = if (paused) task.lastError else null,
            )
        }
    }
    return if (changed) next else tasks
}

/** "Run now" makes the task active and due at once, with its error cleared; the hub answers with the real task. */
internal fun applySessionTaskRunNow(tasks: List<SessionTask>, taskId: String, now: Long): List<SessionTask> {
    var changed = false
    val next = tasks.map { task ->
        if (task.id != taskId) {
            task
        } else if (task.state == SessionTask.STATE_ACTIVE && task.lastError == null && task.nextRunAt == now) {
            task
        } else {
            changed = true
            task.copy(state = SessionTask.STATE_ACTIVE, lastError = null, nextRunAt = now)
        }
    }
    return if (changed) next else tasks
}

internal fun removeSessionTask(tasks: List<SessionTask>, taskId: String): List<SessionTask> =
    if (tasks.any { it.id == taskId }) tasks.filterNot { it.id == taskId } else tasks

internal fun upsertSessionTask(tasks: List<SessionTask>, task: SessionTask): List<SessionTask> =
    if (tasks.any { it.id == task.id }) tasks.map { if (it.id == task.id) task else it } else tasks + task
