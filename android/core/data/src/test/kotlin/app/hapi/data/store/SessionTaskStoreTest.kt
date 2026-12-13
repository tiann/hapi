package app.hapi.data.store

import app.hapi.data.api.ApiError
import app.hapi.data.api.SessionTasksApi
import app.hapi.protocol.wire.CreateSessionTaskRequest
import app.hapi.protocol.wire.RunLimit
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskDeleteResponse
import app.hapi.protocol.wire.SessionTaskError
import app.hapi.protocol.wire.SessionTaskItem
import app.hapi.protocol.wire.SessionTaskListResponse
import app.hapi.protocol.wire.SessionTaskResponse
import app.hapi.protocol.wire.UpdateSessionTaskRequest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest

/**
 * The store's scope on the test's scheduler, but eager: a read asked for is
 * out at once and its answer lands the moment it comes (`backgroundScope` is
 * only advanced by a suspension of the test itself).
 */
private fun TestScope.eagerScope(): CoroutineScope = CoroutineScope(UnconfinedTestDispatcher(testScheduler) + Job())

/** A repeat task as the hub writes one, with only its id set it apart. */
private fun plain(id: String, now: Long = 1_797_000_000_000L) = SessionTask(
    id = id, sessionId = "s1", kind = SessionTask.KIND_REPEAT, state = SessionTask.STATE_ACTIVE,
    items = listOf(SessionTaskItem("prompt $id")), intervalMs = 600_000, nextRunAt = now + 60_000, startAt = now, createdAt = now, updatedAt = now,
)

/**
 * The hub as far as these tests see it: the tasks it holds, which its answers
 * change as the hub's would, and a hook per route to hold or refuse an answer.
 */
private class FakeHub(initial: List<SessionTask> = emptyList()) : SessionTasksApi {
    val held = initial.toMutableList()
    val calls = mutableListOf<String>()
    var onList: suspend () -> SessionTaskListResponse = { SessionTaskListResponse(held.toList()) }
    var onUpdate: suspend (String, UpdateSessionTaskRequest) -> SessionTaskResponse = { id, request -> updateLikeTheHub(id, request) }
    var onRun: suspend (String) -> SessionTaskResponse = { id -> runLikeTheHub(id) }
    var onDelete: suspend (String) -> SessionTaskDeleteResponse = { id -> deleteLikeTheHub(id) }
    var onCreate: suspend (CreateSessionTaskRequest) -> SessionTaskResponse = { request -> makeLikeTheHub(request) }

    override suspend fun listSessionTasks(sessionId: String): SessionTaskListResponse {
        calls += "list"
        return onList()
    }

    override suspend fun updateSessionTask(sessionId: String, taskId: String, request: UpdateSessionTaskRequest): SessionTaskResponse {
        calls += "update:$taskId:${request.paused}"
        return onUpdate(taskId, request)
    }

    override suspend fun runSessionTaskNow(sessionId: String, taskId: String): SessionTaskResponse {
        calls += "run:$taskId"
        return onRun(taskId)
    }

    override suspend fun deleteSessionTask(sessionId: String, taskId: String): SessionTaskDeleteResponse {
        calls += "delete:$taskId"
        return onDelete(taskId)
    }

    override suspend fun createSessionTask(sessionId: String, request: CreateSessionTaskRequest): SessionTaskResponse {
        calls += "create:${request.kind}"
        return onCreate(request)
    }

    var onRuns: suspend (String, Int?) -> app.hapi.protocol.wire.SessionTaskRunListResponse = { _, _ -> app.hapi.protocol.wire.SessionTaskRunListResponse() }

    override suspend fun listSessionTaskRuns(sessionId: String, limit: Int?): app.hapi.protocol.wire.SessionTaskRunListResponse {
        calls += "runs:$limit"
        return onRuns(sessionId, limit)
    }

    suspend fun updateLikeTheHub(id: String, request: UpdateSessionTaskRequest): SessionTaskResponse {
        val paused = request.paused == true
        replace(id) { it.copy(state = if (paused) SessionTask.STATE_PAUSED else SessionTask.STATE_ACTIVE, nextRunAt = if (paused) null else it.nextRunAt, lastError = if (paused) it.lastError else null) }
        return SessionTaskResponse(held.first { it.id == id })
    }

    suspend fun runLikeTheHub(id: String): SessionTaskResponse {
        replace(id) { it.copy(state = SessionTask.STATE_ACTIVE, lastError = null, nextRunAt = 0L) }
        return SessionTaskResponse(held.first { it.id == id })
    }

    /** As the hub makes one: the task with a new id, its first run at `startAt` or now. */
    suspend fun makeLikeTheHub(request: CreateSessionTaskRequest, now: Long = 1_797_000_000_000L): SessionTaskResponse {
        val made = SessionTask(
            id = "n${held.size + 1}", sessionId = "s1", kind = request.kind, state = SessionTask.STATE_ACTIVE,
            items = (if (request.kind == SessionTask.KIND_REPEAT) listOfNotNull(request.text) else request.items.orEmpty().map { it.text }).map { SessionTaskItem(it) },
            intervalMs = request.intervalMs, maxRuns = request.maxRuns, nextRunAt = request.startAt ?: now, startAt = request.startAt ?: now, createdAt = now, updatedAt = now,
        )
        held += made
        return SessionTaskResponse(made)
    }

    /** As the hub changes one: everything a change may carry. */
    suspend fun changeLikeTheHub(id: String, request: UpdateSessionTaskRequest): SessionTaskResponse {
        replace(id) { it.copy(items = request.items?.let { new -> it.items.take(it.runCount) + new } ?: request.text?.let { text -> listOf(SessionTaskItem(text)) } ?: it.items, intervalMs = request.intervalMs ?: it.intervalMs, maxRuns = request.maxRuns?.value ?: it.maxRuns) }
        return SessionTaskResponse(held.first { it.id == id })
    }

    suspend fun deleteLikeTheHub(id: String): SessionTaskDeleteResponse {
        held.removeAll { it.id == id }
        return SessionTaskDeleteResponse()
    }

    private fun replace(id: String, change: (SessionTask) -> SessionTask) {
        for (i in held.indices) if (held[i].id == id) held[i] = change(held[i])
    }

    val reads: Int get() = calls.count { it == "list" }
}

/**
 * The session tasks as the app keeps them (web `useSessionTasks` +
 * `useSessionTaskMutations`): read, read again when the hub says so, and the
 * changes shown first and put back when the hub refuses them.
 */
class SessionTaskStoreTest {
    private val now = 1_797_000_000_000L

    private fun task(
        id: String,
        state: String = SessionTask.STATE_ACTIVE,
        nextRunAt: Long? = now + 60_000,
        pending: Boolean = false,
        lastError: String? = null,
        kind: String = SessionTask.KIND_REPEAT,
        items: List<String> = listOf("prompt $id"),
        runCount: Int = 0,
    ) = plain(id).copy(state = state, nextRunAt = nextRunAt, pending = pending, lastError = lastError, kind = kind, items = items.map { SessionTaskItem(it) }, runCount = runCount)

    private fun two() = listOf(task("a"), task("b"))

    // ---------------------------------------------------------------- reading --

    @Test
    fun `the list is read for whoever asks`() = runTest {
        val hub = FakeHub(two())
        val store = SessionTaskStore(hub, eagerScope())
        assertFalse(store.current("s1").loaded)
        store.refreshNow("s1")
        assertEquals(listOf("a", "b"), store.current("s1").tasks.map { it.id })
        assertTrue(store.current("s1").loaded)
        assertNull(store.current("s1").error)
        assertTrue(store.current("s1").shown)
    }

    @Test
    fun `a hub without the routes is known and nothing of tasks is shown`() = runTest {
        val hub = FakeHub().apply { onList = { throw ApiError(status = 404, body = """{"error":"Not found"}""") } }
        val store = SessionTaskStore(hub, eagerScope())
        store.refreshNow("s1")
        val state = store.current("s1")
        assertTrue(state.loaded)
        assertTrue(state.unsupported)
        assertFalse(state.shown)
        assertFalse(state.needsAttention)
        assertNull(state.error)
    }

    @Test
    fun `a failed read is shown with its retry and stays failed while the list is asked again`() = runTest {
        var fail = true
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub(two()).apply {
            onList = {
                if (fail) throw ApiError(status = 500, body = """{"error":"EIO"}""") else {
                    gate.await()
                    SessionTaskListResponse(held.toList())
                }
            }
        }
        val store = SessionTaskStore(hub, eagerScope())
        store.refreshNow("s1")
        assertNotNull(store.current("s1").error)
        assertTrue(store.current("s1").shown)
        assertTrue(store.current("s1").needsAttention)

        fail = false
        store.refresh("s1")
        // The read is out and the failure is still what is shown.
        assertNotNull(store.current("s1").error, "the failure blinked out while the list was asked again")
        gate.complete(Unit)
        assertNull(store.current("s1").error)
        assertEquals(listOf("a", "b"), store.current("s1").tasks.map { it.id })
    }

    @Test
    fun `asks for the list that come while one is out are one read after it`() = runTest {
        var reads = 0
        val held = mutableListOf<CompletableDeferred<Unit>>()
        val hub = FakeHub().apply {
            onList = {
                reads += 1
                CompletableDeferred<Unit>().also { held += it }.await()
                SessionTaskListResponse()
            }
        }
        val store = SessionTaskStore(hub, eagerScope())
        // Both SSE pipes name the same change: one read, and one more for the second ask.
        store.refresh("s1")
        store.refresh("s1")
        assertEquals(1, reads)
        held[0].complete(Unit)
        assertEquals(2, reads)
        held[1].complete(Unit)
        assertEquals(2, reads)

        store.refresh("s1")
        store.refresh("s1")
        store.refresh("s1")
        held[2].complete(Unit)
        assertEquals(4, reads)
        held[3].complete(Unit)
        assertEquals(4, reads)
    }

    @Test
    fun `a session that is gone is forgotten`() = runTest {
        val store = SessionTaskStore(FakeHub(two()), eagerScope())
        store.refreshNow("s1")
        assertTrue(store.current("s1").loaded)
        store.remove("s1")
        assertFalse(store.current("s1").loaded)
        assertEquals(0, store.state("s1").value.tasks.size)
    }

    // ----------------------------------------------------------------- the history --

    private fun aRun(id: String, outcome: String) = app.hapi.protocol.wire.SessionTaskRun(id = id, sessionId = "s1", taskId = "t1", outcome = outcome)

    @Test
    fun `the history is the hub's runs, and an answer younger than a quarter of a minute is given again without asking`() = runTest {
        val newest = aRun("b", "sent")
        val older = aRun("a", "failed")
        val hub = FakeHub().apply { onRuns = { _, _ -> app.hapi.protocol.wire.SessionTaskRunListResponse(listOf(newest, older)) } }
        var clock = 1_000L
        val store = SessionTaskStore(hub, eagerScope(), now = { clock })
        assertEquals(TaskHistory.Runs(listOf(newest, older)), store.history("s1"))
        assertEquals(listOf("runs:50"), hub.calls)
        clock += 14_999
        assertEquals(TaskHistory.Runs(listOf(newest, older)), store.history("s1"))
        assertEquals(1, hub.calls.size)
        clock += 1
        store.history("s1")
        assertEquals(2, hub.calls.size)
    }

    @Test
    fun `a hub that fails the history is asked twice more, a second and then two seconds later, before it is said`() = runTest {
        val hub = FakeHub().apply { onRuns = { _, _ -> throw ApiError(status = 500, body = """{"error":"EIO"}""") } }
        val store = SessionTaskStore(hub, eagerScope())
        val answer = store.history("s1")
        assertTrue(answer is TaskHistory.Failed)
        assertEquals(listOf("runs:50", "runs:50", "runs:50"), hub.calls)
        assertEquals(3_000, testScheduler.currentTime)
        // Nothing is kept of a failure: the next time it is opened, the hub is asked again — three times too.
        assertTrue(store.history("s1") is TaskHistory.Failed)
        assertEquals(List(2) { List(3) { "runs:50" } }.flatten(), hub.calls)
        assertEquals(6_000, testScheduler.currentTime)
    }

    @Test
    fun `a hub without the history route is remembered for the session and no run is asked for again`() = runTest {
        val hub = FakeHub().apply { onRuns = { _, _ -> throw ApiError(status = 404, body = """{"error":"Not found"}""") } }
        val store = SessionTaskStore(hub, eagerScope())
        assertEquals(TaskHistory.Unsupported, store.history("s1"))
        assertEquals(setOf("s1"), store.historyUnsupported.value)
        assertEquals(listOf("runs:50"), hub.calls)
        assertFalse("s2" in store.historyUnsupported.value)
        // Another session asks too: the hub is asked for it before it is known.
        store.history("s2")
        assertEquals(setOf("s1", "s2"), store.historyUnsupported.value)
    }

    @Test
    fun `a session taken away takes its kept runs with it`() = runTest {
        val hub = FakeHub().apply { onRuns = { _, _ -> app.hapi.protocol.wire.SessionTaskRunListResponse(listOf(aRun("a", "sent"))) } }
        val store = SessionTaskStore(hub, eagerScope())
        store.history("s1")
        store.history("s1")
        assertEquals(1, hub.calls.size)
        store.remove("s1")
        store.history("s1")
        assertEquals(2, hub.calls.size)
    }

    @Test
    fun `a task change invalidates the history's cache - a fresh answer is asked for while the panel is open`() = runTest {
        val first = app.hapi.protocol.wire.SessionTaskRunListResponse(listOf(aRun("a", "sent")))
        val refreshed = app.hapi.protocol.wire.SessionTaskRunListResponse(
            listOf(aRun("b", "sent"), aRun("a", "cancelled")),
        )
        val hub = FakeHub()
        var clock = 1_000L
        val store = SessionTaskStore(hub, eagerScope(), now = { clock })
        hub.onRuns = { _, _ -> first }
        assertEquals(TaskHistory.Runs(first.runs), store.history("s1"))
        clock += 1_000
        // Still inside the 15 s window: the cached answer serves, no ask.
        assertEquals(TaskHistory.Runs(first.runs), store.history("s1"))
        assertEquals(1, hub.calls.count { it.startsWith("runs") })

        // `session-tasks-changed` (both SSE pipes name it; one read follows
        // the one that is out): the history's cache is dropped with the list's.
        hub.onRuns = { _, _ -> refreshed }
        store.onTasksChanged("s1")
        assertEquals(1L, historyStaleGeneration(store, "s1"))
        assertEquals(TaskHistory.Runs(refreshed.runs), store.history("s1"))
        assertEquals(2, hub.calls.count { it.startsWith("runs") })
    }

    @Test
    fun `an invalidation moves even while nothing asks - observers re-ask on the generation`() = runTest {
        val hub = FakeHub().apply { onRuns = { _, _ -> app.hapi.protocol.wire.SessionTaskRunListResponse(listOf(aRun("a", "sent"))) } }
        val store = SessionTaskStore(hub, eagerScope())
        assertEquals(0L, historyStaleGeneration(store, "s1") ?: 0L)
        store.onTasksChanged("s1")
        store.onTasksChanged("s1")
        assertEquals(2L, historyStaleGeneration(store, "s1"))
        // The stale map is per session; another session's stays untouched.
        assertEquals(null, historyStaleGeneration(store, "s2"))
        // And a session taken away is gone from it too.
        store.remove("s1")
        assertEquals(null, historyStaleGeneration(store, "s1"))
    }

    @Test
    fun `a history request in flight when the invalidation lands does not write its older answer back`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val before = app.hapi.protocol.wire.SessionTaskRunListResponse(listOf(aRun("a", "sent")))
        val after = app.hapi.protocol.wire.SessionTaskRunListResponse(listOf(aRun("b", "sent")))
        val hub = FakeHub()
        var answered = 0
        hub.onRuns = { _, _ ->
            gate.await()
            answered += 1
            if (answered == 1) before else after
        }
        val store = SessionTaskStore(hub, eagerScope())
        val own = eagerScope()
        val first = own.async { store.history("s1") }
        // The request has reached the hub (a real IO hop under the store's
        // `withContext`), so its generation was captured before the change.
        awaitReal { hub.calls.any { it.startsWith("runs") } }
        store.invalidateHistory("s1")
        gate.complete(Unit)
        assertEquals(TaskHistory.Runs(before.runs), first.await(), "the panel still shows the answer it got")
        // Nothing of it was cached: the next ask is the hub's again, not the older word.
        assertEquals(TaskHistory.Runs(after.runs), store.history("s1"))
        assertEquals(2, hub.calls.count { it.startsWith("runs") })
    }

    /** Waits for [check] on a real clock (the store reads bodies off the caller's thread). */
    private fun awaitReal(timeoutMs: Long = 2_000, check: () -> Boolean) {
        val end = System.currentTimeMillis() + timeoutMs
        while (!check() && System.currentTimeMillis() < end) {
            Thread.sleep(5)
        }
        check(check()) { "condition not reached on the real clock" }
    }

    private fun historyStaleGeneration(store: SessionTaskStore, sessionId: String): Long? =
        store.historyStale.value[sessionId]

    // ---------------------------------------------------------------- changes --

    @Test
    fun `pausing shows at once and the hub's answer replaces the row`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub(two()).apply { onUpdate = { id, request -> gate.await(); updateLikeTheHub(id, request) } }
        val store = SessionTaskStore(hub, eagerScope())
        store.refreshNow("s1")
        val change = async { store.setPaused("s1", "a", paused = true) }
        runCurrent()
        // Shown before the hub answers: paused, nothing to run next; its buttons wait, its neighbour's do not.
        val shown = store.current("s1").tasks.first { it.id == "a" }
        assertTrue(shown.isPaused)
        assertNull(shown.nextRunAt)
        assertTrue(store.current("s1").isBusy("a"))
        assertFalse(store.current("s1").isBusy("b"))
        assertFalse(store.current("s1").tasks.first { it.id == "b" }.isPaused)

        gate.complete(Unit)
        assertTrue(change.await().getOrThrow().isPaused)
        assertFalse(store.current("s1").isBusy("a"))
        assertTrue(store.current("s1").tasks.first { it.id == "a" }.isPaused)
        // The list is read again after every change.
        assertEquals(2, hub.reads)
        assertEquals(listOf("update:a:true"), hub.calls.filter { it.startsWith("update") })
    }

    @Test
    fun `a change the hub refuses puts the row back`() = runTest {
        val hub = FakeHub(two()).apply {
            onUpdate = { _, _ -> throw ApiError(status = 500, body = """{"error":"boom"}""") }
            onRun = { throw ApiError(status = 409, code = "prompt_pending", body = """{"error":"waiting","code":"prompt_pending"}""") }
        }
        val store = SessionTaskStore(hub, eagerScope(), now = { now })
        store.refreshNow("s1")
        assertTrue(store.setPaused("s1", "a", paused = true).isFailure)
        assertEquals(two(), store.current("s1").tasks)
        assertFalse(store.current("s1").isBusy("a"))
        // "Run now" of a task with a prompt still waiting: the hub keeps one prompt per task, and the row stays as it was.
        val refused = store.runNow("s1", "a").exceptionOrNull() as ApiError
        assertEquals("prompt_pending", refused.code)
        assertEquals(two(), store.current("s1").tasks)
    }

    @Test
    fun `a task the hub no longer has stays gone whatever was asked of it`() = runTest {
        val hub = FakeHub(two()).apply {
            // A hub that answers 404 for a task no longer lists it either.
            onUpdate = { id, _ -> held.removeAll { it.id == id }; throw ApiError(status = 404, body = """{"error":"Task not found"}""") }
            onRun = { id -> held.removeAll { it.id == id }; throw ApiError(status = 404) }
        }
        val store = SessionTaskStore(hub, eagerScope())
        store.refreshNow("s1")
        assertTrue(store.setPaused("s1", "a", paused = true).isFailure)
        assertEquals(listOf("b"), store.current("s1").tasks.map { it.id })
        assertTrue(store.runNow("s1", "b").isFailure)
        assertEquals(0, store.current("s1").tasks.size)
        // Nothing is left to show, and that is not a hub without the routes.
        assertFalse(store.current("s1").shown)
        assertFalse(store.current("s1").unsupported)
    }

    @Test
    fun `run now makes the task active and due at once with its error cleared`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub(
            listOf(
                task("a", nextRunAt = now - 5 * 60_000, lastError = SessionTaskError.MACHINE_OFFLINE),
                task("b", state = SessionTask.STATE_PAUSED, nextRunAt = null),
            ),
        ).apply { onRun = { id -> gate.await(); runLikeTheHub(id) } }
        val store = SessionTaskStore(hub, eagerScope(), now = { now })
        store.refreshNow("s1")
        assertTrue(store.current("s1").needsAttention)

        val first = async { store.runNow("s1", "a") }
        val second = async { store.runNow("s1", "b") }
        runCurrent()
        val (a, b) = store.current("s1").tasks
        assertFalse(a.isPaused)
        assertNull(a.lastError)
        assertEquals(now, a.nextRunAt)
        assertFalse(b.isPaused)
        assertEquals(now, b.nextRunAt)
        assertTrue(store.current("s1").isBusy("a") && store.current("s1").isBusy("b"))

        gate.complete(Unit)
        first.await().getOrThrow()
        second.await().getOrThrow()
        assertFalse(store.current("s1").needsAttention)
        assertFalse(store.current("s1").busy.isNotEmpty())
    }

    @Test
    fun `deleting removes the row and says what became of a prompt the task had out`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub(two()).apply { onDelete = { id -> gate.await(); deleteLikeTheHub(id).copy(prompt = SessionTaskDeleteResponse.PROMPT_CANCELLED) } }
        val store = SessionTaskStore(hub, eagerScope())
        store.refreshNow("s1")
        val change = async { store.delete("s1", "a") }
        runCurrent()
        assertEquals(listOf("b"), store.current("s1").tasks.map { it.id })
        assertTrue(store.current("s1").isBusy("a"))

        gate.complete(Unit)
        assertEquals(SessionTaskDeleteResponse.PROMPT_CANCELLED, change.await().getOrThrow().prompt)
        assertEquals(listOf("b"), store.current("s1").tasks.map { it.id })
        assertFalse(store.current("s1").isBusy("a"))
        assertEquals(2, hub.reads)
    }

    @Test
    fun `a delete the hub refuses brings the row back and one for a task that is gone leaves it out`() = runTest {
        var status = 500
        val hub = FakeHub(two()).apply {
            onDelete = { id ->
                if (status == 404) held.removeAll { it.id == id }
                throw ApiError(status = status, body = """{"error":"no"}""")
            }
        }
        val store = SessionTaskStore(hub, eagerScope())
        store.refreshNow("s1")
        assertTrue(store.delete("s1", "a").isFailure)
        assertEquals(listOf("a", "b"), store.current("s1").tasks.map { it.id })

        status = 404
        assertTrue(store.delete("s1", "a").isFailure)
        assertEquals(listOf("b"), store.current("s1").tasks.map { it.id })
    }

    // -------------------------------------------------------------- making one --

    @Test
    fun `a made task joins the list when the hub answers with it`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub(two()).apply { onCreate = { request -> gate.await(); makeLikeTheHub(request) } }
        val store = SessionTaskStore(hub, eagerScope())
        store.refreshNow("s1")
        val making = async { store.create("s1", CreateSessionTaskRequest.repeat("look", 600_000L, maxRuns = 5)) }
        runCurrent()
        // Nothing is shown before there is a task to show.
        assertEquals(listOf("a", "b"), store.current("s1").tasks.map { it.id })

        gate.complete(Unit)
        val made = making.await().getOrThrow()
        assertEquals("n3", made.id)
        assertEquals(5, made.maxRuns)
        assertEquals(listOf("a", "b", "n3"), store.current("s1").tasks.map { it.id })
        assertEquals(listOf("create:repeat"), hub.calls.filter { it.startsWith("create") })
        assertEquals(2, hub.reads)
    }

    @Test
    fun `a task the hub would not make is not shown`() = runTest {
        val hub = FakeHub(two()).apply { onCreate = { throw ApiError(status = 400, code = "too_many_tasks", body = """{"error":"too many","code":"too_many_tasks"}""") } }
        val store = SessionTaskStore(hub, eagerScope())
        store.refreshNow("s1")
        val refused = store.create("s1", CreateSessionTaskRequest.queue(listOf("x"), 600_000L)).exceptionOrNull() as ApiError
        assertEquals("too_many_tasks", refused.code)
        assertEquals(listOf("a", "b"), store.current("s1").tasks.map { it.id })
    }

    // ---------------------------------------------------------------- editing one --

    @Test
    fun `a change shows as the hub will apply it and stays when the hub takes it`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub(two()).apply { onUpdate = { id, request -> gate.await(); changeLikeTheHub(id, request) } }
        val store = SessionTaskStore(hub, eagerScope(), now = { now })
        store.refreshNow("s1")
        // "a" has run once, so its new interval re-anchors it.
        hub.held[0] = hub.held[0].copy(runCount = 1)
        store.refreshNow("s1")
        val saving = async { store.update("s1", "a", UpdateSessionTaskRequest(text = "new words", intervalMs = 3_600_000L, maxRuns = RunLimit.NONE)) }
        runCurrent()
        val shown = store.current("s1").tasks.first { it.id == "a" }
        assertEquals(listOf("new words"), shown.items.map { it.text })
        assertEquals(3_600_000L, shown.intervalMs)
        assertEquals(now + 3_600_000L, shown.nextRunAt, "a new interval re-anchors a task that has run")
        assertTrue(store.current("s1").isBusy("a"))

        gate.complete(Unit)
        val saved = saving.await().getOrThrow()
        assertEquals(listOf("new words"), saved.items.map { it.text })
        assertEquals(3_600_000L, saved.intervalMs)
        assertEquals(3, hub.reads)
    }

    @Test
    fun `a change the hub refuses puts its own row back and leaves the others`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val hub = FakeHub(two()).apply {
            onUpdate = { id, request ->
                if (id != "a") throw ApiError(status = 400, code = "wrong_task_kind", body = """{"error":"no","code":"wrong_task_kind"}""")
                gate.await()
                changeLikeTheHub(id, request)
            }
        }
        val store = SessionTaskStore(hub, eagerScope(), now = { now })
        store.refreshNow("s1")
        val toKeep = async { store.update("s1", "a", UpdateSessionTaskRequest(intervalMs = 3_600_000L)) }
        runCurrent()
        assertEquals(3_600_000L, store.current("s1").tasks[0].intervalMs, "shown at once, while its answer is out")
        // "b" is refused meanwhile: its row goes back; "a", still out, stays as it was shown.
        assertTrue(store.update("s1", "b", UpdateSessionTaskRequest(intervalMs = 3_600_000L)).isFailure)
        assertEquals(600_000L, store.current("s1").tasks[1].intervalMs)
        assertEquals(3_600_000L, store.current("s1").tasks[0].intervalMs)

        gate.complete(Unit)
        toKeep.await().getOrThrow()
        assertEquals(3_600_000L, store.current("s1").tasks[0].intervalMs)
    }

    @Test
    fun `the list edits as the hub makes them`() {
        val queue = task("q", kind = SessionTask.KIND_QUEUE, runCount = 1, items = listOf("sent", "left one", "left two"))

        // A repeat task's change: its one prompt; the limit set, or removed with a null on purpose; a paused task keeps its next time.
        val repeat = task("r", nextRunAt = now + 60_000, runCount = 1)
        val edited = applySessionTaskEdit(repeat, UpdateSessionTaskRequest(text = "new", maxRuns = RunLimit(4)), now)
        assertEquals(listOf("new"), edited.items.map { it.text })
        assertEquals(4, edited.maxRuns)
        assertNull(applySessionTaskEdit(repeat, UpdateSessionTaskRequest(maxRuns = RunLimit.NONE), now).maxRuns)
        assertEquals(repeat, applySessionTaskEdit(repeat, UpdateSessionTaskRequest(), now), "a change with nothing in it changes nothing")
        // A queue's change replaces what it has not sent; what it sent stays.
        assertEquals(listOf("sent", "x", "y"), applySessionTaskEdit(queue, UpdateSessionTaskRequest(items = listOf(SessionTaskItem("x"), SessionTaskItem("y"))), now).items.map { it.text })
        // A new interval re-anchors an active task with nothing pending that has run; not one that never ran, nor a paused one.
        assertEquals(now + 7_200_000L, applySessionTaskEdit(repeat, UpdateSessionTaskRequest(intervalMs = 7_200_000L), now).nextRunAt)
        assertEquals(now + 60_000L, applySessionTaskEdit(repeat.copy(runCount = 0), UpdateSessionTaskRequest(intervalMs = 7_200_000L), now).nextRunAt)
        assertEquals(now + 60_000L, applySessionTaskEdit(repeat.copy(state = SessionTask.STATE_PAUSED, nextRunAt = now + 60_000L), UpdateSessionTaskRequest(intervalMs = 7_200_000L), now).nextRunAt)
    }

    // ------------------------------------------------------------ the list edits --

    @Test
    fun `the list edits as the web makes them`() {
        val a = task("a")
        val b = task("b", state = SessionTask.STATE_PAUSED, nextRunAt = null, lastError = SessionTaskError.SEND_FAILED)
        val tasks = listOf(a, b)

        // Pausing: nothing to run next, the row's error stays; a task already in that state is left as it is.
        val paused = applySessionTaskPaused(tasks, "a", paused = true)
        assertTrue(paused[0].isPaused)
        assertNull(paused[0].nextRunAt)
        assertEquals(paused[1], b)
        assertEquals(paused, applySessionTaskPaused(paused, "a", paused = true))
        // Resuming: the error does not survive. The hub has no next run to show while the task is paused and a
        // resumed one reports it: until it answers, the row keeps what it had.
        assertEquals(a.copy(nextRunAt = null), applySessionTaskPaused(paused, "a", paused = false)[0])
        val back = applySessionTaskPaused(tasks, "b", paused = false)
        assertFalse(back[1].isPaused)
        assertNull(back[1].lastError)
        assertEquals(tasks, applySessionTaskPaused(tasks, "zz", paused = true))

        // Run now: active, due at once, the error cleared.
        val run = applySessionTaskRunNow(listOf(task("a", state = SessionTask.STATE_PAUSED, nextRunAt = null, lastError = SessionTaskError.SEND_FAILED)), "a", now)
        assertEquals(listOf(task("a", nextRunAt = now)), run)
        assertEquals(run, applySessionTaskRunNow(run, "a", now))

        assertEquals(listOf(a), removeSessionTask(tasks, "b"))
        assertEquals(tasks, removeSessionTask(tasks, "zz"))
        val replacement = a.copy(intervalMs = 1)
        assertEquals(listOf(replacement, b), upsertSessionTask(tasks, replacement))
        val added = replacement.copy(id = "c")
        assertEquals(listOf(a, b, added), upsertSessionTask(tasks, added))
    }
}
