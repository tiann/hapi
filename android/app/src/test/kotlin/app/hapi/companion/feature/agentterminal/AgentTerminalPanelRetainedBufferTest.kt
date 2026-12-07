package app.hapi.companion.feature.agentterminal

import android.os.Looper
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import app.hapi.companion.feature.terminal.TerminalStatus
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.store.SessionDetailStore
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionCapabilities
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SyncEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.fail
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The agent panel's typing field keeps the line the PTY holds across the two
 * events that used to wipe it (independent review of PR #2188):
 *
 * - Hide → show. The panel is one branch of ChatScreen's `when`; leaving the
 *   branch discarded the `rememberSaveable` field state. The hub had the CLI
 *   repaint, so the grid still showed the typed line while the field was empty
 *   — and the soft keyboard's Backspace (a `deleteSurroundingText` edit on an
 *   empty field) then produced nothing, so the user could not delete what they
 *   saw in front of the cursor.
 * - A viewer-socket drop. `enabled` went false → `TerminalTypeField` reset the
 *   buffer. But the agent PTY is the session's one long-lived TUI: the viewer's
 *   websocket going away does not touch its input line, so the retained text
 *   is still what the PTY holds and must survive the reconnect.
 *
 * Real Compose tree + real [AgentTerminalPanel] + fake store/gateway; the host
 * mimics ChatScreen's `when` with `if (visible) AgentTerminalPanel(...)`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class AgentTerminalPanelRetainedBufferTest {

    @get:Rule val compose = createComposeRule()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var gateway: FakeAgentPanelGateway
    private lateinit var store: FakeAgentPanelSessionStore
    private var vm: AgentTerminalViewModel? = null

    @Before
    fun setUp() {
        store = FakeAgentPanelSessionStore()
    }

    @After
    fun tearDown() {
        scope.cancel()
    }

    private fun newViewModel(): AgentTerminalViewModel = AgentTerminalViewModel(
        sessionId = SESSION_ID,
        sessionStore = store,
        gatewayFactory = { listener ->
            FakeAgentPanelGateway(listener).also { gateway = it }
        },
        scope = scope,
    ).also { vm = it }

    @Test
    fun typedLineSurvivesHideAndShow() {
        val vm = newViewModel().also { store.setDetail(ptySession()) }
        var visible by mutableStateOf(true)
        compose.setContent {
            HapiTheme {
                // ChatScreen: the visible panel is one branch of a `when`.
                if (visible) {
                    AgentTerminalPanel(viewModel = vm, onHide = { visible = false }, modifier = Modifier.fillMaxSize())
                } else {
                    Box(Modifier.fillMaxSize())
                }
            }
        }
        awaitGateway { gateway?.subscribes == 1 }
        // Let the panel recompose to Connected (quick keys + field enabled).
        compose.waitForIdle()
        val field = compose.onNode(hasSetTextAction())
        field.assertIsEnabled()
        field.performClick()
        field.performTextInput("abc")
        awaitInputs("abc")
        compose.onNodeWithText("abc").assertExists()

        // Hide → the strip's Hide button; show again → the host flips the branch.
        compose.onNodeWithText(HIDE).performClick()
        compose.waitForIdle()
        awaitGateway { gateway.unsubscribes == 1 }
        compose.runOnUiThread { visible = true }
        awaitGateway { gateway.subscribes == 2 }

        // The PTY's line is still "abc": the field must still hold it so the
        // soft keyboard's Backspace has something to delete.
        awaitTypeField()
        val shown = typeFieldText()
        assertTrue(
            shown == "abc",
            "TYPED LINE LOST: field shows '${shown}' after hide→show; the PTY still holds 'abc'",
        )

        // And the soft keyboard's Backspace still deletes it: an IME edit that
        // removes the last char becomes DEL on the wire.
        compose.onNode(hasSetTextAction()).performTextReplacement("ab")
        awaitInputs("abc", "\u007f")
    }

    @Test
    fun typedLineSurvivesAViewerSocketDrop() {
        val vm = newViewModel().also { store.setDetail(ptySession()) }
        compose.setContent {
            HapiTheme {
                AgentTerminalPanel(viewModel = vm, onHide = {}, modifier = Modifier.fillMaxSize())
            }
        }
        awaitGateway { gateway?.subscribes == 1 }
        compose.waitForIdle()
        val field = compose.onNode(hasSetTextAction())
        field.assertIsEnabled()
        field.performClick()
        field.performTextInput("abc")
        awaitInputs("abc")

        // The viewer's transport drops (the client auto-reconnects). The panel
        // shows the error + Retry; the field is disabled while reconnecting.
        gateway.connected = false
        gateway.fireDisconnected("ping timeout")
        awaitGateway { vm.uiState.value.status is TerminalStatus.Error }
        compose.waitForIdle()

        // Back on the air (auto-reconnect). The PTY never noticed: its input
        // line is still "abc", so the field must be too.
        gateway.simulateAutoReconnect()
        awaitGateway { gateway.subscribes == 2 }
        awaitTypeField()
        val shown = typeFieldText()
        assertTrue(
            shown == "abc",
            "TYPED LINE LOST: field shows '${shown}' after a viewer reconnect; the PTY still holds 'abc'",
        )

        // Soft Backspace after the drop: still one DEL for the last char.
        compose.onNode(hasSetTextAction()).performTextReplacement("ab")
        awaitInputs("abc", "\u007f")
    }

    @Test
    fun typedLineIsForgottenWhenTheSessionGoesInactive() {
        // The gate dropping below OK is the one case where the PTY's line IS
        // gone (archived/finished session): the retained text must go with it,
        // or a later Backspace would send DEL for a line that no longer exists.
        val vm = newViewModel().also { store.setDetail(ptySession()) }
        compose.setContent {
            HapiTheme {
                AgentTerminalPanel(viewModel = vm, onHide = {}, modifier = Modifier.fillMaxSize())
            }
        }
        awaitGateway { gateway?.subscribes == 1 }
        compose.waitForIdle()
        val field = compose.onNode(hasSetTextAction())
        field.assertIsEnabled()
        field.performClick()
        field.performTextInput("abc")
        awaitInputs("abc")

        store.setDetail(ptySession(active = false))
        awaitGateway { vm.uiState.value.gate == AgentTerminalGate.INACTIVE }
        compose.waitForIdle()
        assertEquals("", vm.typeField.value.text, "stopForGate must have reset the retained line")

        // Revive: the gate is OK again, the panel re-renders its input area.
        store.setDetail(ptySession(active = true))
        awaitGateway { gateway.subscribes == 2 }
        awaitTypeField()
        compose.waitForIdle()
        val shown = typeFieldText()
        assertEquals("", shown, "the PTY was torn down with the session; the field must start empty")
    }

    // ------------------------------------------------------------ helpers --

    /** The panel's input area only composes on gate OK + after the strip settles. */
    private fun awaitTypeField() {
        compose.waitUntil(TIMEOUT_MS) { typeFieldNodes().isNotEmpty() }
    }

    /**
     * The VM drains its event channel on Dispatchers.Main; `compose.waitUntil`
     * does not run the main looper for a condition that reads no Compose
     * state, so idle it here before each poll.
     */
    private fun awaitGateway(condition: () -> Boolean) {
        compose.waitUntil(TIMEOUT_MS) {
            shadowOf(Looper.getMainLooper()).idle()
            condition()
        }
    }

    /** Waits for the gateway to have received exactly [expected] so far, with diagnostics. */
    private fun awaitInputs(vararg expected: String) {
        try {
            awaitGateway { gateway.inputs == expected.toList() }
        } catch (e: androidx.compose.ui.test.ComposeTimeoutException) {
            fail(
                "inputs ${codes(gateway.inputs)} != ${codes(expected.toList())}; " +
                    "status=${vm?.uiState?.value?.status} gate=${vm?.uiState?.value?.gate} subscribed=${vm?.uiState?.value?.subscribed}",
            )
        }
    }

    private fun codes(bytes: List<String>): List<String> = bytes.map { it.replace("\u007f", "<DEL>").replace("\r", "<CR>") }

    /** The panel's one text field (the typing target), whatever its placeholder says. */
    private fun typeField() = compose.onNode(hasSetTextAction())

    private fun typeFieldNodes() = compose.onAllNodes(hasSetTextAction()).fetchSemanticsNodes()

    private fun typeFieldText(): String {
        val nodes = typeFieldNodes()
        if (nodes.isEmpty()) fail("typing field not composed")
        return nodes.first().config.getOrNull(SemanticsProperties.EditableText)?.text
            ?: fail("typing field carries no EditableText")
    }

    private fun ptySession(active: Boolean = true): Session = Session(
        id = SESSION_ID,
        namespace = "default",
        seq = 1,
        createdAt = 1,
        updatedAt = 1,
        active = active,
        metadata = SessionMetadata(
            path = "/repo",
            host = "mac",
            capabilities = SessionCapabilities(terminal = true),
            startingMode = "pty",
        ),
        metadataVersion = 1,
        agentStateVersion = 1,
        thinking = false,
        thinkingAt = 0,
    )

    private companion object {
        const val SESSION_ID = "sess-panel"
        const val TIMEOUT_MS = 10_000L
        // values/strings.xml (the test runs under en).
        const val HIDE = "Hide"
    }
}

/** Same scripted gateway as the ViewModel tests: connect() delivers NamespaceConnected at once. */
private class FakeAgentPanelGateway(
    private val listener: AgentTerminalEventListener,
) : AgentTerminalGateway {
    var subscribes = 0
        private set
    var unsubscribes = 0
        private set
    val inputs = mutableListOf<String>()
    var connected = false

    override fun connect() {
        connected = true
        listener.onEvent(AgentTerminalGatewayEvent.NamespaceConnected)
    }

    override fun disconnect() {
        connected = false
    }

    override val isConnected: Boolean
        get() = connected

    override fun subscribe() {
        subscribes += 1
    }

    override fun unsubscribe() {
        unsubscribes += 1
    }

    override fun resize(cols: Int, rows: Int) = Unit

    override fun sendInput(data: String) {
        inputs += data
    }

    fun fireDisconnected(reason: String) {
        listener.onEvent(AgentTerminalGatewayEvent.Disconnected(reason))
    }

    /** What the real client does on its own after a transport drop. */
    fun simulateAutoReconnect() {
        connected = true
        listener.onEvent(AgentTerminalGatewayEvent.NamespaceConnected)
    }
}

/** Same seam fake as AgentTerminalViewModelTest, trimmed to the detail surface. */
private class FakeAgentPanelSessionStore : SessionDetailStore {
    val summaries = MutableStateFlow<List<SessionSummary>>(emptyList())
    override val sessions: StateFlow<List<SessionSummary>> = summaries

    private val details = MutableStateFlow<Map<String, Session>>(emptyMap())

    fun setDetail(session: Session) {
        details.value = details.value + (session.id to session)
    }

    override fun sessionDetail(sessionId: String): Flow<Session?> =
        details.map { it[sessionId] }.distinctUntilChanged()

    override suspend fun loadSessionDetail(sessionId: String): Session =
        details.value[sessionId] ?: error("no scripted detail")

    override fun currentDetail(sessionId: String): Session? = details.value[sessionId]

    override fun releaseDetail(sessionId: String) {
        details.value = details.value - sessionId
    }

    override fun updateDetailLocal(sessionId: String, transform: (Session) -> Session) {
        val current = details.value[sessionId] ?: return
        details.value = details.value + (sessionId to transform(current))
    }

    override suspend fun refresh() = Unit
    override fun scheduleRefresh() = Unit
    override suspend fun fullResync() = Unit
    override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) = Unit
    override suspend fun setPinMode(sessionId: String, mode: String) = Unit
    override suspend fun archiveSession(sessionId: String) = Unit
    override suspend fun renameSession(sessionId: String, name: String) = Unit
    override suspend fun updateSessionSummary(sessionId: String, text: String) = Unit
    override suspend fun suggestSessionTitle(sessionId: String): String = ""
    override suspend fun titleSuggestionAvailable(): Boolean = false
    override suspend fun deleteSession(sessionId: String) = Unit
    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse =
        ReopenSessionResponse(sessionId = sessionId, resumed = true)
}
