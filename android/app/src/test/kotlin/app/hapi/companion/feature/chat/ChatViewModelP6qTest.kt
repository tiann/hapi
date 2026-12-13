package app.hapi.companion.feature.chat

import app.hapi.data.api.ApiError
import app.hapi.data.sse.SseEngine
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.wire.SessionRestartOutcomes
import app.hapi.protocol.wire.SessionRestartResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunStates
import app.hapi.companion.testing.JvmClock
import app.hapi.companion.feature.settings.SingleRestartStage
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6q A and B — "Restart session" from the conversation: the row's gate, the
 * question, the ask, and what came of it.
 *
 * The web's hook is `useSessionRestart`; its state is the machine the ViewModel
 * holds, so these tests read exactly what the ⋮ menu reads: a run of every
 * session going here stands the ask down (and the menu says why), a restart
 * that happened asks for the session's row and the list again, and a `429
 * restart_too_soon` is the dialog's sentence — never a toast, never a notice.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelP6qTest {

    private class RestartHarness(
        testScope: TestScope,
        val run: SessionRestartRun? = null,
        val refusal: ApiError? = null,
        val answer: SessionRestartResponse = SessionRestartResponse(
            ok = true,
            outcome = SessionRestartOutcomes.RESTARTED,
            ms = 1_020,
            beforeHostPid = 26_863,
            afterHostPid = 15_362,
        ),
    ) {
        val scope = testScope.backgroundScope
        val backing = FakeSessionStore()
        val api = FakeMessagesApi()
        val messageWindows = MessageWindowStores(api = api, scope = scope)
        val restarted = mutableListOf<String>()
        val notices = mutableListOf<Any>()

        val viewModel: ChatViewModel

        init {
            val engine = SseEngine(
                baseUrl = "http://hub.test",
                transport = ScriptedTransport(listOf("ok")),
                tokenProvider = { "credential" },
                scope = scope, nowMs = JvmClock.monotonicMs,
            )
            viewModel = ChatViewModel(
                sessionId = SESSION_ID,
                api = api,
                sessionStore = backing,
                machineStore = FakeMachineStore(),
                lastSeenStore = LastSeenStore(scope),
                messageWindows = messageWindows,
                sseEngine = engine,
                syncTargets = StoreSyncTargets(backing, FakeMachineStore(), scope, messageWindows),
                scope = scope,
                pipelineDispatcher = StandardTestDispatcher(testScope.testScheduler),
                uiDispatcher = StandardTestDispatcher(testScope.testScheduler),
                wireDispatcher = StandardTestDispatcher(testScope.testScheduler),
                restartSession = { sessionId ->
                    restarted += sessionId
                    refusal?.let { throw it }
                    answer
                },
                currentRestartRun = { run },
            )
        }

        suspend fun drainEvents() {
            scope.launch { viewModel.events.toList(notices) }
        }
    }

    private fun runningRun(): SessionRestartRun = SessionRestartRun(
        runId = "run-1",
        state = SessionRestartRunStates.RUNNING,
        total = 4,
        done = 1,
    )

    @Test
    fun `the menu says why the row stands down while a run of every session is going`() = runTest {
        val harness = RestartHarness(this, run = runningRun())
        runCurrent()

        harness.viewModel.probeRestartRun()
        runCurrent()

        assertTrue(harness.viewModel.restart.value.busy)
        assertTrue(harness.viewModel.restart.value.gateAnswered)
        // The row's reason is the web's `dialog.sessionRestart.busy` sentence (the menu renders it under the row).
        assertNotNull(
            harness.viewModel.restart.value.takeIf { it.busy },
            "the menu reads busy for its reason",
        )

        // A tap that got through anyway sends nothing: the hub would refuse it, and the run is already ending this
        // session's process.
        harness.viewModel.askRestart()
        harness.viewModel.startRestart()
        runCurrent()

        assertTrue(harness.restarted.isEmpty())
        assertEquals(SingleRestartStage.CONFIRM, harness.viewModel.restart.value.stage)
    }

    @Test
    fun `the question opens, the restart lands, and the row and the list are asked for again`() = runTest {
        val harness = RestartHarness(this)
        harness.backing.detailToLoad = detailSession()
        runCurrent()

        assertTrue(harness.viewModel.restartAvailable)
        assertEquals(SingleRestartStage.IDLE, harness.viewModel.restart.value.stage)

        harness.viewModel.askRestart()
        runCurrent()
        assertEquals(SingleRestartStage.CONFIRM, harness.viewModel.restart.value.stage)
        assertEquals(SESSION_ID, harness.viewModel.restart.value.sessionId)

        harness.viewModel.startRestart()
        runCurrent()

        assertEquals(listOf(SESSION_ID), harness.restarted)
        assertEquals(SingleRestartStage.SETTLED, harness.viewModel.restart.value.stage)
        assertEquals(SessionRestartOutcomes.RESTARTED, harness.viewModel.restart.value.outcome?.outcome)
        assertEquals(15_362L, harness.viewModel.restart.value.outcome?.afterHostPid)
        // Web `invalidateQueries(session(sessionId))` + `invalidateQueries(sessions)`: the process under this
        // conversation is a different one, so the page asks rather than waits for the next poll.
        assertTrue("loadDetail:$SESSION_ID" in harness.backing.calls.value, "the session's row is read again")
        assertTrue("refresh" in harness.backing.calls.value, "the list is read again")

        harness.viewModel.dismissRestart()
        assertEquals(SingleRestartStage.IDLE, harness.viewModel.restart.value.stage)
    }

    @Test
    fun `a restart refused too soon is the dialog's sentence, not a toast and not a notice`() = runTest {
        val harness = RestartHarness(
            this,
            refusal = ApiError(status = 429, code = "restart_too_soon", body = """{"error":"session was restarted 1200 ms ago","code":"restart_too_soon"}"""),
        )
        runCurrent()
        harness.drainEvents()

        harness.viewModel.askRestart()
        runCurrent()
        harness.viewModel.startRestart()
        runCurrent()

        val state = harness.viewModel.restart.value
        assertEquals(SingleRestartStage.CONFIRM, state.stage)
        assertEquals("restart_too_soon", state.error?.code)
        assertEquals(429, state.error?.status)
        assertNull(state.outcome)
        // Nothing was said anywhere else: the question is still open and carries the sentence itself.
        assertTrue(harness.notices.isEmpty(), "a refusal the question can carry is not a toast or a notice")
        // And nothing of the row or the list is asked for: nothing happened.
        assertTrue(harness.backing.calls.value.none { it == "refresh" })
    }

    @Test
    fun `a session the hub left alone is settled with its gate, and nothing is read again`() = runTest {
        val harness = RestartHarness(
            this,
            answer = SessionRestartResponse(ok = false, outcome = SessionRestartOutcomes.SKIPPED, code = "busy_turn", reason = "A turn is in flight in it"),
        )
        runCurrent()
        harness.viewModel.askRestart()
        runCurrent()

        harness.viewModel.startRestart()
        runCurrent()

        assertEquals(SingleRestartStage.SETTLED, harness.viewModel.restart.value.stage)
        assertEquals("busy_turn", harness.viewModel.restart.value.outcome?.code)
        assertNull(harness.viewModel.restart.value.error)
        // Nothing was restarted, so nothing is stale: a page that refreshed anyway would say the row changed when it did not.
        assertTrue(harness.backing.calls.value.none { it == "refresh" })
    }

    @Test
    fun `a page without the hub's restart routes offers no row and asks nothing`() = runTest {
        val harness = RestartHarness(this)
        val bare = ChatViewModel(
            sessionId = SESSION_ID,
            api = harness.api,
            sessionStore = harness.backing,
            machineStore = FakeMachineStore(),
            lastSeenStore = LastSeenStore(harness.scope),
            messageWindows = harness.messageWindows,
            sseEngine = SseEngine(
                baseUrl = "http://hub.test",
                transport = ScriptedTransport(listOf("ok")),
                tokenProvider = { "credential" },
                scope = harness.scope, nowMs = JvmClock.monotonicMs,
            ),
            syncTargets = StoreSyncTargets(harness.backing, FakeMachineStore(), harness.scope, harness.messageWindows),
            scope = harness.scope,
            pipelineDispatcher = StandardTestDispatcher(testScheduler),
            uiDispatcher = StandardTestDispatcher(testScheduler),
            wireDispatcher = StandardTestDispatcher(testScheduler),
        )

        assertTrue(!bare.restartAvailable)
        bare.askRestart()
        bare.startRestart()
        bare.probeRestartRun()
        bare.dismissRestart()
        runCurrent()

        assertEquals(SingleRestartStage.IDLE, bare.restart.value.stage)
        assertTrue(harness.backing.calls.value.isEmpty())
    }
}
