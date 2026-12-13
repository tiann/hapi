package app.hapi.companion.feature.agentterminal

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.feature.chat.FakeSessionStore
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionCapabilities
import app.hapi.protocol.wire.SessionMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The agent terminal panel is the other surface of the same [TerminalGrid], and
 * it offers the same output entry: a model's run output is quoted as often as a
 * shell's, so the copy row (and the per-line selection) is not the terminal
 * screen's private affordance. The row is the grid's, so the panel gets it by
 * asking for it — this pins that it does.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp")
class AgentTerminalPanelCopyTest {
    @get:Rule val compose = createComposeRule()

    private val gateway = RecordingGateway()

    private fun viewModel(): AgentTerminalViewModel {
        val store = FakeSessionStore().apply { setDetail(ptySession()) }
        return AgentTerminalViewModel(
            sessionId = "sess-1",
            sessionStore = store,
            gatewayFactory = { listener -> gateway.also { it.listener = listener } },
            scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined),
        )
    }

    private fun clipboard(): ClipboardManager =
        ApplicationProvider.getApplicationContext<Context>().getSystemService(ClipboardManager::class.java)

    @Test
    fun `the panel carries the grid's copy entry and copies the streamed output`() {
        val model = viewModel()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                AgentTerminalPanel(viewModel = model, onHide = {})
            }
        }
        compose.waitForIdle()

        compose.onNodeWithTag("terminal-copy-visible").assertExists()
        compose.onNodeWithTag("terminal-copy-buffer").assertExists()

        // The CLI's output reaches the grid, and the copy reads the frame it was tapped on.
        gateway.listener?.onEvent(AgentTerminalGatewayEvent.Output("agent says hi\r\n"))
        compose.waitForIdle()
        compose.onNodeWithTag("terminal-copy-buffer").performClick()
        compose.waitForIdle()
        assertEquals("agent says hi", clipboard().primaryClip?.getItemAt(0)?.text?.toString()?.trimEnd())
    }

    private fun ptySession(): Session = Session(
        id = "sess-1",
        namespace = "default",
        seq = 1,
        createdAt = 1,
        updatedAt = 1,
        active = true,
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
}

/** The smallest gateway that can be connected and pushed output into. */
private class RecordingGateway : AgentTerminalGateway {
    var listener: AgentTerminalEventListener? = null
    private var connected = false

    override fun connect() {
        connected = true
        listener?.onEvent(AgentTerminalGatewayEvent.NamespaceConnected)
    }

    override fun disconnect() {
        connected = false
    }

    override val isConnected: Boolean get() = connected

    override fun subscribe() = Unit

    override fun unsubscribe() = Unit

    override fun resize(cols: Int, rows: Int) = Unit

    override fun sendInput(data: String) = Unit
}
