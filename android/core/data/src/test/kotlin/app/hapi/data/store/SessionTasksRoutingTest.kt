package app.hapi.data.store

import app.hapi.data.api.ApiError
import app.hapi.data.api.SessionTasksApi
import app.hapi.data.sse.EngineEvent
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.sse.SyncEventRouter
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskDeleteResponse
import app.hapi.protocol.wire.SessionTaskItem
import app.hapi.protocol.wire.SessionTaskListResponse
import app.hapi.protocol.wire.SessionTaskResponse
import app.hapi.protocol.wire.SyncEvents
import app.hapi.protocol.wire.UpdateSessionTaskRequest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.test.runTest

/**
 * The session tasks behind the sync stream: `session-tasks-changed` reads that
 * session's list again, a `gap` handshake reads everything again, and a
 * session that is removed is forgotten (web `useSSE.ts`).
 */
class SessionTasksRoutingTest {
    private fun TestScope.eagerScope(): CoroutineScope = CoroutineScope(UnconfinedTestDispatcher(testScheduler) + Job())

    private class CountingApi : SessionTasksApi {
        val lists = mutableListOf<String>()
        override suspend fun listSessionTasks(sessionId: String): SessionTaskListResponse {
            lists += sessionId
            return SessionTaskListResponse(
                listOf(
                    SessionTask(
                        id = "t-$sessionId", sessionId = sessionId, kind = SessionTask.KIND_REPEAT, state = SessionTask.STATE_ACTIVE,
                        items = listOf(SessionTaskItem("look")), intervalMs = 60_000, startAt = 1, createdAt = 1, updatedAt = 1,
                    ),
                ),
            )
        }

        override suspend fun updateSessionTask(sessionId: String, taskId: String, request: UpdateSessionTaskRequest) = SessionTaskResponse(listSessionTasks(sessionId).tasks.first())

        override suspend fun runSessionTaskNow(sessionId: String, taskId: String) = SessionTaskResponse(listSessionTasks(sessionId).tasks.first())

        override suspend fun deleteSessionTask(sessionId: String, taskId: String) = SessionTaskDeleteResponse()

        override suspend fun createSessionTask(sessionId: String, request: app.hapi.protocol.wire.CreateSessionTaskRequest) =
            error("not asked in this test")

        override suspend fun listSessionTaskRuns(sessionId: String, limit: Int?) = app.hapi.protocol.wire.SessionTaskRunListResponse()
    }

    private fun sync(json: String) = EngineEvent.Sync(SyncEvents.parse(json))

    @Test
    fun `session-tasks-changed reads that session's tasks again`() = runTest {
        val api = CountingApi()
        val store = SessionTaskStore(api, eagerScope())
        val router = SyncEventRouter(StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), eagerScope(), tasks = store))
        router.route(SseSubscriptionKey.Global, sync("""{"type":"session-tasks-changed","sessionId":"s1"}"""))
        advanceUntilIdle()
        assertEquals(listOf("s1"), api.lists)
        assertEquals(listOf("t-s1"), store.current("s1").tasks.map { it.id })
        // Another session's list is not read for it.
        assertFalse(store.current("s2").loaded)
    }

    @Test
    fun `a gap reads every list the app knows again`() = runTest {
        val api = CountingApi()
        val store = SessionTaskStore(api, eagerScope())
        val targets = StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), eagerScope(), tasks = store)
        store.refreshNow("s1")
        store.refreshNow("s2")
        assertEquals(2, api.lists.size)
        SyncEventRouter(targets).route(SseSubscriptionKey.Global, EngineEvent.Handshake(subscriptionId = "sub", resume = EngineEvent.Resume.Gap))
        advanceUntilIdle()
        assertEquals(4, api.lists.size)
        assertEquals(setOf("s1", "s2"), api.lists.takeLast(2).toSet())
    }

    @Test
    fun `a removed session is forgotten and a hub without routes hides its tasks`() = runTest {
        val api = CountingApi()
        val store = SessionTaskStore(api, eagerScope())
        val router = SyncEventRouter(StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), eagerScope(), tasks = store))
        store.refreshNow("s1")
        assertTrue(store.current("s1").loaded)
        router.route(SseSubscriptionKey.Global, sync("""{"type":"session-removed","sessionId":"s1"}"""))
        advanceUntilIdle()
        assertFalse(store.current("s1").loaded)

        val old = SessionTaskStore(
            object : SessionTasksApi {
                override suspend fun listSessionTasks(sessionId: String): SessionTaskListResponse = throw ApiError(status = 404)
                override suspend fun updateSessionTask(sessionId: String, taskId: String, request: UpdateSessionTaskRequest): SessionTaskResponse = error("not asked")
                override suspend fun runSessionTaskNow(sessionId: String, taskId: String): SessionTaskResponse = error("not asked")
                override suspend fun deleteSessionTask(sessionId: String, taskId: String): SessionTaskDeleteResponse = error("not asked")
                override suspend fun createSessionTask(sessionId: String, request: app.hapi.protocol.wire.CreateSessionTaskRequest): SessionTaskResponse = error("not asked")
                override suspend fun listSessionTaskRuns(sessionId: String, limit: Int?): app.hapi.protocol.wire.SessionTaskRunListResponse = error("not asked")
            },
            eagerScope(),
        )
        old.refreshNow("s9")
        assertTrue(old.current("s9").unsupported)
        assertFalse(old.current("s9").shown)
    }
}
