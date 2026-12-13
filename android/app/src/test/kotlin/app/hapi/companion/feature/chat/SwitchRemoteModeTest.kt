package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.sessions.DialogRefusal
import app.hapi.companion.testing.JvmClock
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ApiError
import app.hapi.data.sse.SseEngine
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.SessionDetailStore
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionCapabilities
import app.hapi.protocol.wire.SessionMetadata
import kotlin.coroutines.ContinuationInterceptor
import kotlin.coroutines.coroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The terminal→remote hand-over (web `composer.switchRemote` /
 * `useSessionActions.switchSession`): what the ViewModel does with a tap, and
 * what the session's settings sheet shows of it. The gate is the web's own
 * (SessionChat.tsx:1311 — `controlledByUser && !concurrentClients`, the twin
 * of [ChatViewModel.terminalControlled]); the hub enforces the rest (409
 * `control_mode_not_applicable`, `requireActive`). The latch follows the web's
 * `isSwitching` too: a 200 only acks the CLI's local exit, so it holds until
 * the detail is observed no longer terminal-controlled — the CLI's Switch
 * handler ignores the request's direction, so a second POST in that window
 * would switch the session back. A landing that never comes settles as
 * unconfirmed: said so, and nothing re-arms on the stale word.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class SwitchRemoteModeTest {

    /** Scripted switch endpoint: records each call, can park or fail one, and says which dispatcher it ran on. */
    private class SwitchScriptApi : FakeMessagesApi() {
        val switchCalls = MutableStateFlow<List<String>>(emptyList())

        /** The dispatcher each call ran on — the request must ride the wire's, not the screen's. */
        val switchDispatchers = mutableListOf<ContinuationInterceptor?>()

        /** When set, a switch parks here until it is completed. */
        var switchGate: CompletableDeferred<Unit>? = null

        /** When set, `switchSession` throws it. */
        var switchFailure: Exception? = null

        override suspend fun switchSession(sessionId: String) {
            switchCalls.value = switchCalls.value + sessionId
            switchDispatchers += coroutineContext[ContinuationInterceptor]
            switchGate?.await()
            switchFailure?.let { throw it }
        }
    }

    /** The hub's detail answers parked at [loadGate] — a weak line whose GETs read slowly. */
    private class GatedDetailStore(private val backing: FakeSessionStore) : SessionDetailStore by backing {
        /** When set, each detail load parks here until it is completed. */
        var loadGate: CompletableDeferred<Unit>? = null

        override suspend fun loadSessionDetail(sessionId: String): Session {
            loadGate?.await()
            return backing.loadSessionDetail(sessionId)
        }
    }

    /** The ViewModel over the scripted switch api, on dispatchers a test can tell apart. */
    private class SwitchHarness(
        testScope: TestScope,
        val api: SwitchScriptApi,
        wireDispatcher: CoroutineDispatcher = StandardTestDispatcher(testScope.testScheduler),
        /** Wrap the detail store so its reads can park (a weak line's slow GETs). */
        slowDetail: Boolean = false,
    ) {
        val scope = testScope.backgroundScope
        val sessionStore = FakeSessionStore()

        /** The ViewModel's store when [slowDetail] was asked: its GETs park at [GatedDetailStore.loadGate]. */
        val slowDetailReads: GatedDetailStore? = if (slowDetail) GatedDetailStore(sessionStore) else null

        val messageWindows = MessageWindowStores(api = api, scope = scope)
        val engine = SseEngine(
            baseUrl = "http://hub.test",
            transport = ScriptedTransport(listOf("ok")),
            tokenProvider = { "jwt" },
            scope = scope, nowMs = JvmClock.monotonicMs,
        )
        val viewModel = ChatViewModel(
            sessionId = SESSION_ID,
            api = api,
            sessionStore = slowDetailReads ?: sessionStore,
            machineStore = FakeMachineStore(),
            lastSeenStore = LastSeenStore(scope),
            messageWindows = messageWindows,
            sseEngine = engine,
            syncTargets = StoreSyncTargets(sessionStore, FakeMachineStore(), scope, messageWindows),
            scope = scope,
            pipelineDispatcher = StandardTestDispatcher(testScope.testScheduler),
            uiDispatcher = StandardTestDispatcher(testScope.testScheduler),
            wireDispatcher = wireDispatcher,
        )
    }

    /** A session driven from a local terminal (web `controlledByUser`). */
    private fun terminalSession(
        active: Boolean = true,
        sharedBySeveralClients: Boolean = false,
    ): Session = detailSession().copy(
        active = active,
        agentState = AgentState(controlledByUser = true),
        metadata = SessionMetadata(
            path = "/repo/app",
            host = "devbox",
            flavor = "claude",
            capabilities = if (sharedBySeveralClients) SessionCapabilities(concurrentClients = true) else null,
        ),
    )

    /** The remote-controlled session the loop publishes once the hand-over lands. */
    private fun remoteSession(): Session = terminalSession().copy(agentState = AgentState(controlledByUser = false))

    /** Opened with [detail] as the hub's word on it, its detail loaded. */
    private suspend fun SwitchHarness.openWith(detail: Session) {
        sessionStore.detailToLoad = detail
        viewModel.start()
        sessionStore.calls.first { "loadDetail:$SESSION_ID" in it }
    }

    @Test
    fun `the latch holds through a stale reload and lets go with the hub's published word`() = runTest {
        val harness = SwitchHarness(this, SwitchScriptApi())
        harness.openWith(terminalSession())

        harness.viewModel.switchToRemoteMode()
        assertEquals(listOf(SESSION_ID), harness.api.switchCalls.first { it.isNotEmpty() })
        // The 200 acked the CLI's local exit; the reload right after it still
        // answers the old owner — the record keeps it until the loop publishes
        // the new one.
        harness.sessionStore.calls.first { it.count { it == "loadDetail:$SESSION_ID" } >= 2 }
        harness.viewModel.config.first { it.switchRemotePending }
        assertTrue(harness.viewModel.config.value.controlledByUser, "the first GET answered the old owner")
        // So the button stays held: the CLI would read a second request here as
        // the opposite switch.
        harness.viewModel.switchToRemoteMode()
        testScheduler.runCurrent()
        assertEquals(listOf(SESSION_ID), harness.api.switchCalls.value)

        // The loop publishes the new owner (the SSE word): the latch, the note
        // and the button all let go with it, and the list is asked to refetch.
        harness.sessionStore.setDetail(remoteSession())
        harness.viewModel.config.first { !it.switchRemotePending }
        assertTrue("scheduleRefresh" in harness.sessionStore.calls.value)
        harness.viewModel.config.first { !it.controlledByUser }
        assertNull(harness.viewModel.config.value.switchRemoteRefusal)
    }

    @Test
    fun `a second tap while the hand-over is running or its landing is awaited makes no second request`() = runTest {
        val harness = SwitchHarness(this, SwitchScriptApi())
        harness.openWith(terminalSession())

        harness.api.switchGate = CompletableDeferred()
        harness.viewModel.switchToRemoteMode()
        harness.api.switchCalls.first { it.isNotEmpty() }
        harness.viewModel.switchToRemoteMode() // its request is still on the wire
        testScheduler.runCurrent()
        assertEquals(listOf(SESSION_ID), harness.api.switchCalls.value)

        // Acked, but not landed: the reload answers the old owner and the latch
        // holds (web `isSwitching` clears only on the observed flag).
        harness.api.switchGate!!.complete(Unit)
        harness.sessionStore.calls.first { it.count { it == "loadDetail:$SESSION_ID" } >= 2 }
        harness.viewModel.config.first { it.switchRemotePending }
        harness.viewModel.switchToRemoteMode()
        testScheduler.runCurrent()
        assertEquals(listOf(SESSION_ID), harness.api.switchCalls.value)

        // Landed: the hub's word has the session back under remote control, and
        // a later tap is nothing to ask again (the flag, not the latch, says no).
        harness.sessionStore.setDetail(remoteSession())
        harness.viewModel.config.first { !it.switchRemotePending }
        harness.viewModel.switchToRemoteMode()
        testScheduler.runCurrent()
        assertEquals(listOf(SESSION_ID), harness.api.switchCalls.value)
    }

    @Test
    fun `an ordinary session, a shared-clients one, and no loaded detail make no request`() = runTest {
        val harness = SwitchHarness(this, SwitchScriptApi())
        harness.openWith(detailSession()) // ordinary: agentState carries no controlledByUser
        harness.viewModel.switchToRemoteMode()
        advanceUntilIdle()
        assertTrue(harness.api.switchCalls.value.isEmpty(), "an ordinary session is not one to switch")

        // Several clients may drive it at once: the flag is reported but the hub
        // refuses the switch (409 control_mode_not_applicable) — the web's own
        // gate excludes it (SessionChat.tsx:1311), so no request leaves the phone.
        harness.sessionStore.setDetail(terminalSession(sharedBySeveralClients = true))
        harness.viewModel.switchToRemoteMode()
        advanceUntilIdle()
        assertTrue(harness.api.switchCalls.value.isEmpty(), "a shared-clients session is not one to switch")

        // Nothing loaded of it: there is no word to go by, and nothing to switch.
        harness.sessionStore.releaseDetail(SESSION_ID)
        harness.viewModel.switchToRemoteMode()
        advanceUntilIdle()
        assertTrue(harness.api.switchCalls.value.isEmpty(), "no session in hand, no request")
    }

    @Test
    fun `an inactive terminal-controlled session still asks, as the web's composer does`() = runTest {
        val harness = SwitchHarness(this, SwitchScriptApi())
        harness.openWith(terminalSession(active = false))

        harness.viewModel.switchToRemoteMode()
        // The hub is the one to say an inactive session cannot be switched (its
        // `requireActive`); the client does not pre-empt it. Nothing flips it
        // here, so the budget settles it as unconfirmed.
        harness.api.switchCalls.first { it.isNotEmpty() }
        testScheduler.advanceTimeBy(60_001)
        harness.viewModel.config.first { it.switchRemoteUnconfirmed }
    }

    @Test
    fun `a landing that never comes is said as unconfirmed, and nothing re-arms on the stale word`() = runTest {
        val harness = SwitchHarness(this, SwitchScriptApi())
        harness.openWith(terminalSession())

        harness.viewModel.switchToRemoteMode()
        harness.api.switchCalls.first { it.isNotEmpty() }
        harness.sessionStore.calls.first { it.count { it == "loadDetail:$SESSION_ID" } >= 2 }
        harness.viewModel.config.first { it.switchRemotePending }

        // No word of the hub's ever flips it: the budget passes, one more ask is
        // made, and the still-local word settles the attempt as unconfirmed —
        // not as a failure, and not as a success.
        testScheduler.advanceTimeBy(60_001)
        harness.sessionStore.calls.first { it.count { it == "loadDetail:$SESSION_ID" } >= 3 }
        harness.viewModel.config.first { it.switchRemoteUnconfirmed && !it.switchRemotePending }
        assertNull(harness.viewModel.config.value.switchRemoteRefusal)
        // The stale word is not one to POST on again.
        harness.viewModel.switchToRemoteMode()
        testScheduler.runCurrent()
        assertEquals(listOf(SESSION_ID), harness.api.switchCalls.value)

        // The SSE word that it landed is what clears it, note and button with it.
        harness.sessionStore.setDetail(remoteSession())
        harness.viewModel.config.first { !it.switchRemoteUnconfirmed }
        harness.viewModel.config.first { !it.controlledByUser }
    }

    @Test
    fun `a switch the hub refused is said at once, kept in the sheet, and can be asked for again`() = runTest {
        val harness = SwitchHarness(this, SwitchScriptApi())
        harness.openWith(terminalSession())

        harness.api.switchFailure = ApiError(409, code = "control_mode_not_applicable")
        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }
        harness.viewModel.switchToRemoteMode()
        collector.join()

        // Said once through the app's change-not-confirmed path, with the hub's
        // code (nothing else of the hub's to read in the refusal).
        val said = assertIs<ChatNotice.ChangeNotConfirmed>(notice)
        assertEquals(DialogRefusal.Said("control_mode_not_applicable"), said.refusal)
        // The latch is off at once and the refusal stays under the sheet's
        // button; the record was rolled forward to server truth — that read
        // runs as its own coroutine, so its word is waited for, not assumed.
        harness.viewModel.config.first { it.switchRemoteRefusal == said.refusal && !it.switchRemotePending }
        harness.sessionStore.calls.first { it.count { it == "loadDetail:$SESSION_ID" } >= 2 }

        // Asking again makes the same change once more, and landing clears what was said.
        harness.api.switchFailure = null
        said.retry()
        assertEquals(2, harness.api.switchCalls.first { it.size == 2 }.size)
        harness.sessionStore.setDetail(remoteSession())
        harness.viewModel.config.first { it.switchRemoteRefusal == null && !it.switchRemotePending }
    }

    @Test
    fun `a failure hands the gate back at once, so a retry runs while the record still rolls forward`() = runTest {
        val harness = SwitchHarness(this, SwitchScriptApi(), slowDetail = true)
        harness.openWith(terminalSession())

        // The hub refuses the switch, and every detail read after it parks — a
        // weak line whose GETs answer slowly.
        harness.api.switchFailure = ApiError(409, code = "control_mode_not_applicable")
        harness.slowDetailReads!!.loadGate = CompletableDeferred()
        harness.viewModel.switchToRemoteMode()
        harness.api.switchCalls.first { it.isNotEmpty() }
        harness.viewModel.config.first { it.switchRemoteRefusal != null && !it.switchRemotePending }

        // The retry is live: its POST leaves while the first attempt's
        // roll-forward read is still parked.
        harness.viewModel.switchToRemoteMode()
        assertEquals(2, harness.api.switchCalls.first { it.size == 2 }.size)

        // The parked read settles without disturbing anything.
        harness.slowDetailReads!!.loadGate!!.complete(Unit)
        testScheduler.runCurrent()
        harness.viewModel.config.first { !it.switchRemotePending }
    }

    @Test
    fun `the hand-over request rides the wire dispatcher, not the screen's`() = runTest {
        val wire = StandardTestDispatcher(testScheduler)
        val harness = SwitchHarness(this, SwitchScriptApi(), wireDispatcher = wire)
        harness.openWith(terminalSession())

        harness.viewModel.switchToRemoteMode()
        harness.api.switchCalls.first { it.isNotEmpty() }
        assertEquals(wire, harness.api.switchDispatchers.single())
    }
}

/** What the session's settings sheet shows of the hand-over, and what a finger does to it. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SwitchRemoteModeSheetTest {
    @get:Rule val compose = createComposeRule()

    private fun sheetConfig(
        controlledByUser: Boolean,
        pending: Boolean = false,
        unconfirmed: Boolean = false,
        refusal: DialogRefusal? = null,
    ) = SessionConfigUi(
        flavor = "claude",
        active = true,
        controlledByUser = controlledByUser,
        permissionMode = "default",
        permissionModes = emptyList(),
        model = null,
        modelOptions = null,
        modelOptionsLoading = false,
        effort = null,
        effortOptions = null,
        switchRemotePending = pending,
        switchRemoteUnconfirmed = unconfirmed,
        switchRemoteRefusal = refusal,
    )

    private fun show(
        controlledByUser: Boolean,
        pending: Boolean = false,
        unconfirmed: Boolean = false,
        onSwitch: (() -> Unit)? = null,
        refusal: DialogRefusal? = null,
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    SessionConfigSheetContent(
                        config = sheetConfig(controlledByUser, pending, unconfirmed, refusal),
                        onSetPermissionMode = {},
                        onSetModel = {},
                        onSetEffort = {},
                        onSwitchToRemote = onSwitch,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `a terminal-controlled session offers the web's switch to remote mode`() {
        var switched = 0
        show(controlledByUser = true, onSwitch = { switched++ })
        compose.onNodeWithText("Switch to remote mode").assertIsDisplayed()
        compose.onNodeWithTag("chat-config-switch-remote").performClick()
        compose.waitForIdle()
        assertEquals(1, switched)
    }

    @Test
    fun `an ordinary session offers no switch`() {
        show(controlledByUser = false, onSwitch = {})
        compose.onNodeWithTag("chat-config-switch-remote").assertDoesNotExist()
    }

    @Test
    fun `without the callback the sheet stays informational`() {
        show(controlledByUser = true, onSwitch = null)
        compose.onNodeWithTag("chat-config-switch-remote").assertDoesNotExist()
    }

    @Test
    fun `the button waits while its request is out or its landing is awaited`() {
        show(controlledByUser = true, pending = true, onSwitch = {})
        compose.onNodeWithTag("chat-config-switch-remote").assertIsNotEnabled()
    }

    @Test
    fun `a landing that stayed unconfirmed is said and the button stays inert`() {
        show(controlledByUser = true, unconfirmed = true, onSwitch = {})
        compose.onNodeWithText("Switch not confirmed yet — wait a moment or reopen this chat, then try again.")
            .assertIsDisplayed()
        compose.onNodeWithTag("chat-config-switch-remote").assertIsNotEnabled()
    }

    @Test
    fun `a refused hand-over is said under the button, which is back`() {
        show(controlledByUser = true, onSwitch = {}, refusal = DialogRefusal.Said("control_mode_not_applicable"))
        compose.onNodeWithText("control_mode_not_applicable").assertIsDisplayed()
        compose.onNodeWithTag("chat-config-switch-remote").assertIsEnabled()
    }
}
