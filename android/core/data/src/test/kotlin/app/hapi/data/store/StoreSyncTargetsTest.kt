package app.hapi.data.store

import app.hapi.data.api.MessagesApi
import app.hapi.data.api.MessagesQuery
import app.hapi.data.sse.EngineEvent
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.sse.SyncEventRouter
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.SyncEvents
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

class FakeSessionListStore : SessionListStore {
    override val sessions: StateFlow<List<SessionSummary>> = MutableStateFlow(emptyList())
    val calls = mutableListOf<String>()

    override suspend fun refresh() {
        calls += "refresh"
    }

    override fun scheduleRefresh() {
        calls += "scheduleRefresh"
    }

    override suspend fun fullResync() {
        calls += "fullResync"
    }

    override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) {
        calls += "session:${event::class.simpleName}"
    }

    override suspend fun setPinMode(sessionId: String, mode: String) {
        calls += "pin:$sessionId:$mode"
    }

    override suspend fun archiveSession(sessionId: String) {
        calls += "archive:$sessionId"
    }

    override suspend fun renameSession(sessionId: String, name: String) {
        calls += "rename:$sessionId:$name"
    }

    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {
        calls += "delete:$sessionId" + if (clearAttachedJobs) ":clear" else ""
    }

    override suspend fun reopenSession(sessionId: String): app.hapi.protocol.wire.ReopenSessionResponse {
        calls += "reopen:$sessionId"
        return app.hapi.protocol.wire.ReopenSessionResponse(sessionId = sessionId, resumed = true)
    }

    override suspend fun updateSessionSummary(sessionId: String, text: String) {
        calls += "summary:$sessionId:$text"
    }

    override suspend fun suggestSessionTitle(sessionId: String): String = "Suggested title"

    override suspend fun titleSuggestionAvailable(): Boolean = true
}

class FakeMachineListStore : MachineListStore {
    override val machines: StateFlow<List<Machine>> = MutableStateFlow(emptyList())
    val calls = mutableListOf<String>()

    override suspend fun refresh() {
        calls += "refresh"
    }

    override fun scheduleRefresh() {
        calls += "scheduleRefresh"
    }

    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {
        calls += "machine:${event.machineId}"
    }
}

/** Routing rules of the M2b `SyncTargets` implementation, with fake stores. */
class StoreSyncTargetsTest {

    private val global = SseSubscriptionKey.Global
    private val sessionScope = SseSubscriptionKey.Session("s1")

    private fun sync(json: String, eventId: String? = null): EngineEvent.Sync = EngineEvent.Sync(SyncEvents.parse(json), eventId)

    @Test
    fun `session lifecycle events reach the session store`() = runTest {
        val sessions = FakeSessionListStore()
        val router = SyncEventRouter(StoreSyncTargets(sessions, FakeMachineListStore(), backgroundScope))
        router.route(global, sync("""{"type":"session-updated","sessionId":"s1","data":{"active":true}}"""))
        router.route(global, sync("""{"type":"session-removed","sessionId":"s1"}"""))
        router.route(global, sync("""{"type":"session-ended","sessionId":"s1","reason":"completed"}"""))
        assertEquals(
            listOf("session:SessionUpdated", "session:SessionRemoved", "session:SessionEnded"),
            sessions.calls,
        )
    }

    @Test
    fun `machine-updated reaches the machine store`() = runTest {
        val machines = FakeMachineListStore()
        val router = SyncEventRouter(StoreSyncTargets(FakeSessionListStore(), machines, backgroundScope))
        router.route(global, sync("""{"type":"machine-updated","machineId":"m1","data":null}"""))
        assertEquals(listOf("machine:m1"), machines.calls)
    }

    @Test
    fun `global message-stream events refresh the session list`() = runTest {
        val sessions = FakeSessionListStore()
        val router = SyncEventRouter(StoreSyncTargets(sessions, FakeMachineListStore(), backgroundScope))
        router.route(global, sync("""{"type":"messages-invalidated","sessionId":"s1"}"""))
        router.route(global, sync("""{"type":"messages-consumed","sessionId":"s1","localIds":["l1"],"invokedAt":1}"""))
        router.route(global, sync("""{"type":"message-cancelled","sessionId":"s1","messageId":"m1"}"""))
        router.route(global, sync("""{"type":"scheduled-matured","sessionId":"s1"}"""))
        assertEquals(List(4) { "scheduleRefresh" }, sessions.calls)
    }

    @Test
    fun `message-received refreshes the list only when scheduled`() = runTest {
        val sessions = FakeSessionListStore()
        val router = SyncEventRouter(StoreSyncTargets(sessions, FakeMachineListStore(), backgroundScope))
        router.route(
            global,
            sync("""{"type":"message-received","sessionId":"s1","message":{"id":"m1","createdAt":1}}"""),
        )
        assertEquals(emptyList(), sessions.calls)
        router.route(
            global,
            sync("""{"type":"message-received","sessionId":"s1","message":{"id":"m2","createdAt":1,"scheduledAt":99}}"""),
        )
        assertEquals(listOf("scheduleRefresh"), sessions.calls)
    }

    @Test
    fun `session-scoped message events do not touch the list (window territory)`() = runTest {
        val sessions = FakeSessionListStore()
        val router = SyncEventRouter(StoreSyncTargets(sessions, FakeMachineListStore(), backgroundScope))
        router.route(sessionScope, sync("""{"type":"messages-invalidated","sessionId":"s1"}"""))
        assertEquals(emptyList(), sessions.calls)
    }

    @Test
    fun `gap handshake triggers the full resync`() = runTest {
        val sessions = FakeSessionListStore()
        val machines = FakeMachineListStore()
        // The launched resync must run on a foreground test scope —
        // advanceUntilIdle does not execute background-scope-only tasks.
        val router = SyncEventRouter(StoreSyncTargets(sessions, machines, this))
        router.route(global, EngineEvent.Handshake(subscriptionId = "sub-1", resume = EngineEvent.Resume.Gap))
        advanceUntilIdle()
        assertEquals(listOf("refresh"), sessions.calls)
        assertEquals(listOf("refresh"), machines.calls)
    }

    @Test
    fun `dual SSE gap simultaneously deduplicates sessions-list and machines and prioritizes open session messages`() = runTest {
        val events = mutableListOf<String>()
        val sessionsGate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val machinesGate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val detailGate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val messagesGate = kotlinx.coroutines.CompletableDeferred<Unit>()

        val sessions = object : SessionDetailStore, SessionListStore by FakeSessionListStore() {
            override suspend fun refresh() {
                events += "sessions.refresh"
                sessionsGate.await()
            }
            override fun sessionDetail(sessionId: String) = MutableStateFlow<app.hapi.protocol.wire.Session?>(null)
            override fun currentDetail(sessionId: String): app.hapi.protocol.wire.Session? = null
            override suspend fun loadSessionDetail(sessionId: String): app.hapi.protocol.wire.Session {
                events += "detail:$sessionId"
                detailGate.await()
                throw RuntimeException("done")
            }
            override fun releaseDetail(sessionId: String) = Unit
            override fun updateDetailLocal(sessionId: String, transform: (app.hapi.protocol.wire.Session) -> app.hapi.protocol.wire.Session) = Unit
        }
        val machines = object : MachineListStore by FakeMachineListStore() {
            override suspend fun refresh() {
                events += "machines.refresh"
                machinesGate.await()
            }
        }
        val msgApi = object : MessagesApi {
            override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
                events += "messages:$sessionId"
                messagesGate.await()
                return MessagesResponse(
                    messages = emptyList(),
                    page = MessagesPage(direction = "latest", limit = 200, epoch = 1, reset = false, hasMore = false),
                )
            }
            override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse {
                events += "queued:$sessionId"
                return QueuedStateResponse(emptyList(), emptyList())
            }
            override suspend fun getMessageContext(sessionId: String, messageId: String) = null
        }
        val windows = MessageWindowStores(api = msgApi, scope = backgroundScope)
        windows.open("s1")

        val targets = StoreSyncTargets(sessions, machines, backgroundScope, windows)
        val router = SyncEventRouter(targets)

        // Both Session and Global SSE report a gap simultaneously.
        router.route(sessionScope, EngineEvent.Handshake(subscriptionId = "sub-s", resume = EngineEvent.Resume.Gap))
        router.route(global, EngineEvent.Handshake(subscriptionId = "sub-g", resume = EngineEvent.Resume.Gap))
        runCurrent()

        // Concurrency is capped at 3, and open-session messages + detail claim the first slots.
        assertEquals(3, targets.resyncQueue.stats().inFlight)
        kotlin.test.assertTrue("messages:s1" in events)
        kotlin.test.assertTrue("detail:s1" in events)

        messagesGate.complete(Unit)
        detailGate.complete(Unit)
        sessionsGate.complete(Unit)
        machinesGate.complete(Unit)
        // Drive backgroundScope tasks until the queue drains completely.
        repeat(10) { runCurrent() }
        assertEquals(GapResyncStats(inFlight = 0, queued = 0), targets.resyncQueue.stats())

        // Dual SSE gap must only invoke sessions.refresh and machines.refresh ONCE each (deduplicated).
        assertEquals(1, events.count { it == "sessions.refresh" })
        assertEquals(1, events.count { it == "machines.refresh" })
        assertEquals(1, events.count { it == "detail:s1" })
    }

    @Test
    fun `ok handshake skips the resync`() = runTest {
        val sessions = FakeSessionListStore()
        val machines = FakeMachineListStore()
        val router = SyncEventRouter(StoreSyncTargets(sessions, machines, this))
        router.route(global, EngineEvent.Handshake(subscriptionId = "sub-1", resume = EngineEvent.Resume.Ok))
        advanceUntilIdle()
        assertEquals(emptyList(), sessions.calls)
        assertEquals(emptyList(), machines.calls)
    }

    // ---------------------------------------- window forwarding (M2c half) --

    /** Latest-page-scripted api + an opened window for "s1". */
    private suspend fun openWindow(scope: kotlinx.coroutines.CoroutineScope): Pair<MessageWindowStores, MessageWindowStore> {
        val api = object : MessagesApi {
            override suspend fun getMessages(sessionId: String, query: MessagesQuery) =
                MessagesResponse(
                    messages = emptyList(),
                    page = MessagesPage(
                        direction = "latest", limit = 200, epoch = 1, reset = false, hasMore = false,
                    ),
                )

            override suspend fun getQueuedState(sessionId: String, localIds: List<String>) =
                QueuedStateResponse(emptyList(), emptyList())

            override suspend fun getMessageContext(sessionId: String, messageId: String) = null
        }
        val windows = MessageWindowStores(api = api, scope = scope)
        return windows to windows.open("s1")
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `session-pipe message-received ingests into the open window, global does not`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        val router = SyncEventRouter(
            StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows),
        )

        val message = sync(
            """{"type":"message-received","sessionId":"s1","message":{"id":"m1","seq":1,"createdAt":1,"invokedAt":1}}""",
            "epoch:1:ns",
        )
        router.route(global, message)
        runCurrent()
        assertEquals(emptyList(), store.state.value.messages.map { it.id })

        router.route(sessionScope, message)
        store.state.first { it.messages.map { row -> row.id } == listOf("m1") }
    }

    @Test
    fun `global messages-consumed stamps queued rows in the open window`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        store.appendOptimistic(localId = "l1", text = "queued text", createdAt = 5)
        store.updateStatus("l1", app.hapi.protocol.window.MessageStatus.Queued)
        val router = SyncEventRouter(
            StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows),
        )

        router.route(
            global,
            sync("""{"type":"messages-consumed","sessionId":"s1","localIds":["l1"],"invokedAt":42}"""),
        )
        store.state.first { it.messages.singleOrNull()?.invokedAtOrNull == 42L }
    }

    @Test
    fun `global messages-consumed forwards the steered flag`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        store.appendOptimistic(localId = "l1", text = "steered text", createdAt = 5)
        store.updateStatus("l1", app.hapi.protocol.window.MessageStatus.Queued)
        val router = SyncEventRouter(
            StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows),
        )

        router.route(
            global,
            sync("""{"type":"messages-consumed","sessionId":"s1","localIds":["l1"],"invokedAt":42,"steered":true}"""),
        )
        val row = store.state.first { it.messages.singleOrNull()?.steered == true }.messages.single()
        assertEquals(42L, row.invokedAtOrNull)
        assertEquals(app.hapi.protocol.window.MessageStatus.Sent, row.status)
    }

    @Test
    fun `global messages-indeterminate holds rows dispatching or unknown by its marker`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        store.appendOptimistic(localId = "l1", text = "dispatching", createdAt = 5)
        store.updateStatus("l1", app.hapi.protocol.window.MessageStatus.Queued)
        store.appendOptimistic(localId = "l2", text = "unknown", createdAt = 5)
        store.updateStatus("l2", app.hapi.protocol.window.MessageStatus.Queued)
        val router = SyncEventRouter(
            StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows),
        )

        router.route(
            global,
            sync("""{"type":"messages-indeterminate","sessionId":"s1","localIds":["l1"],"dispatching":true}"""),
        )
        val dispatching = store.state.first { rowStatus(store, "l1") == app.hapi.protocol.window.MessageStatus.Indeterminate }
            .messages.single { it.localId == "l1" }
        assertEquals(true, dispatching.wire.deliveryPending)

        router.route(
            global,
            sync("""{"type":"messages-indeterminate","sessionId":"s1","localIds":["l2"]}"""),
        )
        val unknown = store.state.first { rowStatus(store, "l2") == app.hapi.protocol.window.MessageStatus.Indeterminate }
            .messages.single { it.localId == "l2" }
        assertEquals(null, unknown.wire.deliveryPending)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `a delayed global dispatch duplicate cannot hide an outcome the session pipe marked unknown`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        store.appendOptimistic(localId = "l1", text = "prompt", createdAt = 5)
        val sessions = FakeSessionListStore()
        val router = SyncEventRouter(StoreSyncTargets(sessions, FakeMachineListStore(), backgroundScope, windows))
        val dispatch = sync(
            """{"type":"messages-indeterminate","sessionId":"s1","localIds":["l1"],"dispatching":true}""",
            "epoch:1:ns",
        )
        val unknown = sync("""{"type":"messages-indeterminate","sessionId":"s1","localIds":["l1"]}""", "epoch:2:ns")

        router.route(sessionScope, dispatch)
        runCurrent()
        assertEquals(true, store.state.value.messages.single().wire.deliveryPending)
        router.route(sessionScope, unknown)
        runCurrent()
        val unknownRow = store.state.value.messages.single()
        assertEquals(null, unknownRow.wire.deliveryPending)
        assertEquals("indeterminate", unknownRow.wire.deliveryState)

        router.route(global, dispatch)
        runCurrent()
        kotlin.test.assertSame(unknownRow, store.state.value.messages.single())
        assertEquals(listOf("scheduleRefresh"), sessions.calls, "global list bookkeeping still runs")
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `an early global batch leaves missing rows for the ordered session copy`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        store.appendOptimistic(localId = "l1", text = "already present", createdAt = 5)
        val router = SyncEventRouter(StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows))
        val dispatch = sync(
            """{"type":"messages-indeterminate","sessionId":"s1","localIds":["l1","l2"],"dispatching":true}""",
            "epoch:2:ns",
        )
        router.route(global, dispatch)
        runCurrent()
        assertEquals(true, store.state.value.messages.single().wire.deliveryPending)
        router.route(global, sync("""{"type":"messages-indeterminate","sessionId":"s1","localIds":["l1"]}""", "epoch:3:ns"))
        router.route(
            sessionScope,
            sync("""{"type":"message-received","sessionId":"s1","message":{"id":"m2","localId":"l2","createdAt":7,"invokedAt":null}}""", "epoch:1:ns"),
        )
        router.route(sessionScope, dispatch)
        runCurrent()

        val rows = store.state.value.messages.associateBy { it.localId }
        assertEquals("indeterminate", rows.getValue("l1").wire.deliveryState)
        assertEquals(null, rows.getValue("l1").wire.deliveryPending, "do not reapply a stale batch member")
        assertEquals(true, rows.getValue("l2").wire.deliveryPending, "the newly ingested row still needs its verdict")
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `early global consume and cancel still apply when the session pipe first sees their rows`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        val router = SyncEventRouter(StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows))
        val consumed = sync(
            """{"type":"messages-consumed","sessionId":"s1","localIds":["l1"],"invokedAt":42,"steered":true}""",
            "epoch:3:ns",
        )
        val cancelled = sync("""{"type":"message-cancelled","sessionId":"s1","messageId":"m2","localId":"l2"}""", "epoch:4:ns")
        router.route(global, consumed)
        router.route(global, cancelled)
        runCurrent()
        assertEquals(emptyList(), store.state.value.messages)

        for (i in 1..2) {
            router.route(
                sessionScope,
                sync(
                    """{"type":"message-received","sessionId":"s1","message":{"id":"m$i","localId":"l$i","createdAt":$i,"invokedAt":null}}""",
                    "epoch:$i:ns",
                ),
            )
        }
        router.route(sessionScope, consumed)
        router.route(sessionScope, cancelled)
        runCurrent()
        val row = store.state.value.messages.single()
        assertEquals("l1", row.localId)
        assertEquals(42L, row.invokedAtOrNull)
        assertEquals(true, row.steered)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `older message echoes do not wipe an applied dispatch or resurrect a cancelled row`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        store.appendOptimistic(localId = "l1", text = "optimistic", createdAt = 5)
        val router = SyncEventRouter(StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows))
        val optimisticEcho = sync(
            """{"type":"message-received","sessionId":"s1","message":{"id":"m1","localId":"l1","createdAt":5,"invokedAt":null}}""",
            "epoch:1:ns",
        )
        val cancelledEcho = sync(
            """{"type":"message-received","sessionId":"s1","message":{"id":"m2","localId":"l2","createdAt":6,"invokedAt":null}}""",
            "epoch:2:ns",
        )
        router.route(sessionScope, cancelledEcho)
        runCurrent()
        val dispatch = sync(
            """{"type":"messages-indeterminate","sessionId":"s1","localIds":["l1"],"dispatching":true}""",
            "epoch:3:ns",
        )
        val cancelled = sync("""{"type":"message-cancelled","sessionId":"s1","messageId":"m2","localId":"l2"}""", "epoch:4:ns")
        router.route(global, dispatch)
        router.route(global, cancelled)
        runCurrent()
        assertEquals("l1", store.state.value.messages.single().id)

        router.route(sessionScope, optimisticEcho)
        router.route(sessionScope, cancelledEcho)
        runCurrent()
        val afterEchoes = store.state.value.messages.single()
        assertEquals("m1", afterEchoes.id, "the stored echo should still replace the optimistic id")
        assertEquals(true, afterEchoes.wire.deliveryPending)
        router.route(sessionScope, dispatch)
        router.route(sessionScope, cancelled)
        runCurrent()
        kotlin.test.assertSame(afterEchoes, store.state.value.messages.single())
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `global cancellation uses localId before an optimistic row gets its server id`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        store.appendOptimistic(localId = "local-1", text = "cancel me", createdAt = 5)
        store.appendOptimistic(localId = "local-2", text = "another prompt", createdAt = 6)
        val router = SyncEventRouter(StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows))
        val echo = sync(
            """{"type":"message-received","sessionId":"s1","message":{"id":"server-1","localId":"local-1","createdAt":5,"invokedAt":null}}""",
            "epoch:1:ns",
        )
        val cancel = sync(
            """{"type":"message-cancelled","sessionId":"s1","messageId":"server-1","localId":"local-1"}""",
            "epoch:2:ns",
        )
        router.route(global, cancel)
        runCurrent()
        assertEquals(listOf("local-2"), store.state.value.messages.map { it.id }, "cancel applies before the session echo")
        router.route(sessionScope, echo)
        runCurrent()
        assertEquals(listOf("local-2"), store.state.value.messages.map { it.id }, "the stale echo must stay cancelled")

        // Some hub-origin prompts reuse a local id after being cancelled.
        router.route(sessionScope, sync(
            """{"type":"message-received","sessionId":"s1","message":{"id":"server-requeued","localId":"local-1","createdAt":7,"invokedAt":null}}""",
            "epoch:3:ns",
        ))
        router.route(global, cancel)
        runCurrent()
        assertEquals(setOf("local-2", "server-requeued"), store.state.value.messages.map { it.id }.toSet())
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `a delayed consume still settles a row after a newer unknown frame`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        val router = SyncEventRouter(StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows))
        val consumed = sync(
            """{"type":"messages-consumed","sessionId":"s1","localIds":["l1"],"invokedAt":42,"steered":true}""",
            "epoch:2:ns",
        )
        router.route(global, consumed)
        runCurrent()
        assertEquals(emptyList(), store.state.value.messages)
        router.route(sessionScope, sync(
            """{"type":"message-received","sessionId":"s1","message":{"id":"m1","localId":"l1","createdAt":5,"invokedAt":null}}""",
            "epoch:1:ns",
        ))
        val unknown = sync("""{"type":"messages-indeterminate","sessionId":"s1","localIds":["l1"]}""", "epoch:3:ns")
        router.route(global, unknown)
        runCurrent()
        assertEquals("indeterminate", store.state.value.messages.single().wire.deliveryState)

        router.route(sessionScope, consumed)
        runCurrent()
        val sent = store.state.value.messages.single()
        assertEquals(42L, sent.invokedAtOrNull)
        assertEquals(true, sent.steered)
        assertEquals(null, sent.wire.deliveryState)
        router.route(sessionScope, unknown)
        runCurrent()
        kotlin.test.assertSame(sent, store.state.value.messages.single())
    }

    private fun rowStatus(store: MessageWindowStore, localId: String): app.hapi.protocol.window.MessageStatus? =
        store.state.value.messages.firstOrNull { it.localId == localId }?.status

    @Test
    fun `session-removed clears the open window`() = runTest {
        val (windows, store) = openWindow(backgroundScope)
        store.appendOptimistic(localId = "l1", text = "row", createdAt = 5)
        assertEquals(1, store.state.value.messages.size)
        val router = SyncEventRouter(
            StoreSyncTargets(FakeSessionListStore(), FakeMachineListStore(), backgroundScope, windows),
        )

        router.route(global, sync("""{"type":"session-removed","sessionId":"s1"}"""))
        store.state.first { it.messages.isEmpty() }
    }

    @Test
    fun `toast events reach the callback`() = runTest {
        val toasts = mutableListOf<SyncEvent.Toast>()
        val router = SyncEventRouter(
            StoreSyncTargets(
                FakeSessionListStore(),
                FakeMachineListStore(),
                backgroundScope,
                onToastEvent = { toasts += it },
            )
        )
        router.route(
            global,
            sync("""{"type":"toast","data":{"title":"t","body":"b","sessionId":"s1","url":"/sessions/s1"}}"""),
        )
        assertEquals(1, toasts.size)
        assertEquals("t", toasts.single().data.title)
    }
}
