package app.hapi.companion.feature.chat

import app.hapi.companion.testing.JvmClock
import app.hapi.data.sse.SseEngine
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.SessionDetailStore
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * The stopped session's fifth notice (web `session.inactive.checking`,
 * `SessionChat.tsx:911` + `sessionResume.ts:77-83`): while the session's detail
 * is being read again the banner says the connection is being checked, and it
 * goes back to the archived/disconnected copy the moment that read settles.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelInactiveCheckingTest {

    private companion object {
        const val SID = "sess-1"
    }

    /** A detail store whose reads can be parked, so the "checking" window is observable. */
    private class ParkableStore(val backing: FakeSessionStore = FakeSessionStore()) : SessionDetailStore by backing {
        /** Set to hold the next read open. */
        var gate: CompletableDeferred<Unit>? = null
        override suspend fun loadSessionDetail(sessionId: String): Session {
            gate?.await()
            return backing.loadSessionDetail(sessionId)
        }
    }

    private class Harness(testScope: TestScope, val api: FakeMessagesApi = FakeMessagesApi()) {
        val scope = testScope.backgroundScope
        val backing = FakeSessionStore()
        val store = ParkableStore(backing)
        val messageWindows = MessageWindowStores(api = api, scope = scope)
        val engine = SseEngine(
            baseUrl = "http://hub.test",
            transport = ScriptedTransport(listOf("ok")),
            tokenProvider = { "credential" },
            scope = scope, nowMs = JvmClock.monotonicMs,
        )
        val viewModel = ChatViewModel(
            sessionId = SID,
            api = api,
            sessionStore = store,
            machineStore = FakeMachineStore(),
            lastSeenStore = LastSeenStore(scope),
            messageWindows = messageWindows,
            sseEngine = engine,
            syncTargets = StoreSyncTargets(store, FakeMachineStore(), scope, messageWindows),
            scope = scope,
            pipelineDispatcher = StandardTestDispatcher(testScope.testScheduler),
            uiDispatcher = StandardTestDispatcher(testScope.testScheduler),
            wireDispatcher = StandardTestDispatcher(testScope.testScheduler),
        )
    }

    private fun stopped(archived: Boolean = false): Session = detailSession().copy(
        id = SID,
        active = false,
        agentState = AgentState(),
        metadata = SessionMetadata(
            path = "/repo/app",
            host = "devbox",
            flavor = "claude",
            machineId = "m1",
            lifecycleState = if (archived) "archived" else "active",
        ),
    )

    @Test
    fun `a stopped session says it is checking while its detail is read again, then goes back`() = runTest {
        val harness = Harness(this)
        harness.backing.detailToLoad = stopped()
        harness.viewModel.start()
        harness.backing.calls.first { "loadDetail:$SID" in it }
        runCurrent()
        // Nothing is in flight for the detail: the stopped session's own copy stands.
        assertFalse(harness.viewModel.inactiveChecking.value)

        harness.store.gate = CompletableDeferred()
        harness.viewModel.retry()
        runCurrent()
        // A read is out over a session last seen stopped: the banner asks for a moment.
        assertTrue(harness.viewModel.inactiveChecking.value)

        harness.store.gate?.complete(Unit)
        harness.viewModel.inactiveChecking.first { !it }
        assertFalse(harness.viewModel.inactiveChecking.value)
    }

    @Test
    fun `a read that fails still ends the checking window`() = runTest {
        val harness = Harness(this)
        harness.backing.detailToLoad = stopped()
        harness.viewModel.start()
        harness.backing.calls.first { "loadDetail:$SID" in it }
        runCurrent()

        harness.backing.failDetailLoad = true
        harness.store.gate = CompletableDeferred()
        harness.viewModel.retry()
        runCurrent()
        assertTrue(harness.viewModel.inactiveChecking.value)

        harness.store.gate?.complete(Unit)
        harness.viewModel.inactiveChecking.first { !it }
        // The answer that never came says nothing about the session: the copy is back,
        // and the failure is the page's own (its retry), not a stuck banner.
        assertFalse(harness.viewModel.inactiveChecking.value)
        assertEquals(2, harness.backing.calls.value.count { it == "loadDetail:$SID" })
    }
}
