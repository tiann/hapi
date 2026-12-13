package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SyncEvent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals

/**
 * The session list's empty state (web `SessionsEmptyState`): its own box
 * glyph and the two buttons — a filled "Start a session", an outlined
 * "Browse workspace" — where the words are the web's own (`sessions.empty.*`),
 * and nothing where the emptiness has another cause.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class EmptyStateActionsTest {
    @get:Rule val compose = createComposeRule()

    private lateinit var scope: CoroutineScope
    private val sessions = EmptySessionStore()
    private var viewModel: SessionListViewModel? = null

    private val started = mutableListOf<Unit>()
    private val browsed = mutableListOf<Unit>()

    @Before fun setUp() {
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    }

    @After fun tearDown() {
        viewModel?.stop()
        scope.cancel()
    }

    private fun mount(onNewSession: (() -> Unit)?, onBrowse: (() -> Unit)?) {
        val model = SessionListViewModel(
            sessionStore = sessions,
            machineStore = NoMachines(),
            lastSeenStore = LastSeenStore(scope),
            scope = scope,
            hubKey = "hub-test",
        )
        viewModel = model
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    SessionListScreen(
                        viewModel = model,
                        onOpenSession = { _, _ -> },
                        modifier = Modifier.fillMaxSize(),
                        onNewSession = onNewSession,
                        onBrowse = onBrowse,
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.waitUntil(5_000L) { model.uiState.value.hasLoaded }
    }

    @Test
    fun `the empty state offers what the web does - start a session or browse the workspace`() {
        mount(onNewSession = { started += Unit }, onBrowse = { browsed += Unit })
        compose.onNodeWithText("No sessions yet").assertExists()
        compose.onNodeWithText("Start a session").performClick()
        assertEquals(1, started.size)
        compose.onNodeWithText("Browse workspace").performClick()
        assertEquals(1, browsed.size)
    }

    @Test
    fun `without a callback the words stay and the buttons go`() {
        mount(onNewSession = null, onBrowse = null)
        compose.onNodeWithText("No sessions yet").assertExists()
        compose.onNodeWithText("Start a session").assertDoesNotExist()
        compose.onNodeWithText("Browse workspace").assertDoesNotExist()
    }

    @Test
    fun `a filtered emptiness keeps the words it already had, without the buttons`() {
        val model = SessionListViewModel(
            sessionStore = sessions,
            machineStore = NoMachines(),
            lastSeenStore = LastSeenStore(scope),
            scope = scope,
            hubKey = "hub-test",
        )
        viewModel = model
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    SessionListScreen(
                        viewModel = model,
                        onOpenSession = { _, _ -> },
                        modifier = Modifier.fillMaxSize(),
                        onNewSession = { started += Unit },
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.waitUntil(5_000L) { model.uiState.value.hasLoaded }
        compose.runOnUiThread { model.setSearchQuery("nothing matches this") }
        compose.waitUntil(5_000) { model.uiState.value.isSearching }
        compose.waitForIdle()
        // The search's own empty words, as on the web — not the session-empty ones.
        compose.onNodeWithText("No sessions yet").assertDoesNotExist()
        compose.onNodeWithText("Start a session").assertDoesNotExist()
        assertEquals(0, started.size)
    }
}

/** No sessions, ever: the hub has none to give. */
private class EmptySessionStore : SessionListStore {
    override val sessions: StateFlow<List<SessionSummary>> = MutableStateFlow(emptyList())
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override suspend fun fullResync() {}
    override fun applySessionEvent(scope: app.hapi.data.sse.SseSubscriptionKey, event: SyncEvent) {}
    override suspend fun setPinMode(sessionId: String, mode: String) {}
    override suspend fun archiveSession(sessionId: String) {}
    override suspend fun renameSession(sessionId: String, name: String) {}
    override suspend fun updateSessionSummary(sessionId: String, text: String) {}
    override suspend fun suggestSessionTitle(sessionId: String): String = "Suggested"
    override suspend fun titleSuggestionAvailable(): Boolean = true
    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {}
    override suspend fun reopenSession(sessionId: String): app.hapi.protocol.wire.ReopenSessionResponse =
        app.hapi.protocol.wire.ReopenSessionResponse(sessionId = sessionId, resumed = true)
}

/** No machines: the list shows none of the machine trappings. */
private class NoMachines : MachineListStore {
    override val machines: StateFlow<List<Machine>> = MutableStateFlow(emptyList())
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}
