package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.agentterminal.AgentTerminalEventListener
import app.hapi.companion.feature.agentterminal.AgentTerminalGateway
import app.hapi.companion.feature.agentterminal.AgentTerminalGatewayEvent
import app.hapi.companion.feature.agentterminal.AgentTerminalPanel
import app.hapi.companion.feature.agentterminal.AgentTerminalViewModel
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.store.SessionDetailStore
import app.hapi.protocol.chat.SessionStatusData
import app.hapi.protocol.wire.ModelError
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionCapabilities
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.TeamMember
import app.hapi.protocol.wire.TeamState
import app.hapi.protocol.wire.TeamTask
import app.hapi.protocol.wire.TodoItem
import app.hapi.protocol.chat.toTeamRosterModel
import kotlin.test.Test
import kotlin.test.assertTrue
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
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Verifies ChatScreen's layout coexistence between [AgentTerminalPanel] (#2188),
 * [ChatPanels] (#2194/#2195 shared height budget), [ModelErrorBanner] (#2638),
 * and [CursorMigrationBanner] (#2143) on a compact 640dp phone screen.
 *
 * When the agent terminal replaces the transcript, [ChatPanels] yields its
 * height budget so expanded status/roster panels never crush the terminal grid
 * and its quick-key controls; hiding the terminal restores [ChatPanels] cleanly.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h640dp-xxhdpi")
class AgentTerminalCoexistenceTest {

    @get:Rule val compose = createComposeRule()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    @After
    fun tearDown() {
        scope.cancel()
    }

    private val statusData = SessionStatusData(
        tasks = (1..25).map { TodoItem(content = "Task $it in progress", status = "in_progress") },
    )

    private val teamRoster = TeamState(
        teamName = "crew",
        members = (1..8).map { TeamMember(name = "m-$it", agentType = "general", status = "active") },
        tasks = (1..25).map { TeamTask(id = "t$it", title = "Work item $it", status = "in_progress") },
    ).toTeamRosterModel()

    @Test
    fun agentTerminalRetainsUsableHeightAlongsideBannersAndRestoresChatPanelsOnHide() {
        val store = CoexistenceSessionStore().apply { setDetail(ptySession()) }
        var listenerRef: AgentTerminalEventListener? = null
        val vm = AgentTerminalViewModel(
            sessionId = "sess-coexist",
            sessionStore = store,
            gatewayFactory = { listener ->
                listenerRef = listener
                object : AgentTerminalGateway {
                    override var isConnected: Boolean = false
                    override fun connect() {
                        isConnected = true
                        listener.onEvent(AgentTerminalGatewayEvent.NamespaceConnected)
                    }
                    override fun disconnect() {
                        isConnected = false
                    }
                    override fun subscribe() = Unit
                    override fun unsubscribe() = Unit
                    override fun resize(cols: Int, rows: Int) = Unit
                    override fun sendInput(data: String) = Unit
                }
            },
            scope = scope,
        )

        var agentTerminalVisible by mutableStateOf(false)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    Column(modifier = Modifier.fillMaxSize()) {
                        ModelErrorBanner(
                            ui = ModelErrorUi(
                                error = ModelError(
                                    eventId = "err-1",
                                    kind = "rate_limit",
                                    rawSnippet = "Rate limit hit",
                                ),
                                canBridge = false,
                                bridging = false,
                                busy = false,
                            ),
                            onResolve = { _, _ -> },
                        )
                        CursorMigrationBanner(state = CursorMigrationBannerState.InProgress)
                        if (!agentTerminalVisible) {
                            ChatPanels(status = statusData, roster = teamRoster)
                        }
                        Box(modifier = Modifier.weight(1f).fillMaxWidth().testTag("main-slot")) {
                            if (agentTerminalVisible) {
                                AgentTerminalPanel(
                                    viewModel = vm,
                                    onHide = { agentTerminalVisible = false },
                                    modifier = Modifier.fillMaxSize(),
                                )
                            } else {
                                Text("transcript-body")
                            }
                        }
                    }
                }
            }
        }

        // Expand both ChatPanels while viewing the transcript.
        compose.onNodeWithText("Session status").performClick()
        compose.onNodeWithText("Team: crew").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("session-status-body").assertIsDisplayed()
        compose.onNodeWithTag("team-roster-body").assertIsDisplayed()

        // Toggle AgentTerminalPanel on: ChatPanels yields, panel gets ample height
        // alongside both banners so the PTY output and controls stay usable.
        compose.runOnUiThread { agentTerminalVisible = true }
        compose.waitForIdle()
        compose.runOnUiThread {
            listenerRef?.onEvent(AgentTerminalGatewayEvent.Output("AGENT-LIVE> "))
        }
        compose.waitForIdle()

        val slotHeight = compose.onNodeWithTag("main-slot").getBoundsInRoot().let { it.bottom - it.top }
        assertTrue(
            slotHeight >= 300.dp,
            "AgentTerminalPanel slot should keep >=300dp on a 640dp screen even with banners, got $slotHeight",
        )
        compose.onNodeWithText("AGENT-LIVE>", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Hide").assertIsDisplayed()

        // Hide returns cleanly to transcript + ChatPanels.
        compose.onNodeWithText("Hide").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("transcript-body").assertIsDisplayed()
        compose.onNodeWithText("Session status").assertIsDisplayed()
        compose.onNodeWithText("Team: crew").assertIsDisplayed()
        vm.close()
    }

    private fun ptySession(): Session = Session(
        id = "sess-coexist",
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

private class CoexistenceSessionStore : SessionDetailStore {
    override val sessions: StateFlow<List<SessionSummary>> = MutableStateFlow(emptyList())
    private val details = MutableStateFlow<Map<String, Session>>(emptyMap())

    fun setDetail(session: Session) {
        details.value = details.value + (session.id to session)
    }

    override fun sessionDetail(sessionId: String): Flow<Session?> =
        details.map { it[sessionId] }.distinctUntilChanged()

    override suspend fun loadSessionDetail(sessionId: String): Session =
        details.value[sessionId] ?: error("no detail")

    override fun currentDetail(sessionId: String): Session? = details.value[sessionId]
    override fun releaseDetail(sessionId: String) {
        details.value = details.value - sessionId
    }

    override fun updateDetailLocal(sessionId: String, transform: (Session) -> Session) {
        val cur = details.value[sessionId] ?: return
        details.value = details.value + (sessionId to transform(cur))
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
