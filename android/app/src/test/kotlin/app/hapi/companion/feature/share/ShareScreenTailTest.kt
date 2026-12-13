package app.hapi.companion.feature.share

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextInput
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SyncEvent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.test.Test
import org.junit.After
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The picker's session store: [count] active sessions, one per directory, plus one stopped. */
private class TailSessions(count: Int) : SessionListStore {
    override val sessions = MutableStateFlow(
        (1..count).map { index ->
            SessionSummary(
                "active-$index", true, hasConversationContent = true,
                metadata = SessionSummaryMetadata(name = "Active $index", path = "/repo/$index"),
            )
        } + SessionSummary(
            "stopped", false, hasConversationContent = true,
            metadata = SessionSummaryMetadata(name = "Stopped target", path = "/repo/stopped"),
        ),
    )
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override suspend fun fullResync() {}
    override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) {}
    override suspend fun setPinMode(sessionId: String, mode: String): Unit = error("not a picker action")
    override suspend fun archiveSession(sessionId: String): Unit = error("not a picker action")
    override suspend fun renameSession(sessionId: String, name: String): Unit = error("not a picker action")
    override suspend fun updateSessionSummary(sessionId: String, text: String): Unit = error("not a picker action")
    override suspend fun suggestSessionTitle(sessionId: String): String = error("not a picker action")
    override suspend fun titleSuggestionAvailable(): Boolean = false
    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean): Unit = error("not a picker action")
    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse = error("use the gateway")
}

private class TailMachines : MachineListStore {
    override val machines = MutableStateFlow<List<Machine>>(emptyList())
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}

/**
 * P6h — the share picker's own reading order and its tail: the page's title is
 * its heading, and under the rows comes the web's "N more active sessions —
 * search to find them" (`share/index.tsx`), which only an empty search box has
 * to say.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h2400dp", application = Application::class)
class ShareScreenTailTest {

    @get:Rule val compose = createComposeRule()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    private val controller = ShareTargetController(object : ShareSessionGateway {
        override suspend fun isActive(sessionId: String) = true
        override suspend fun reopen(sessionId: String): String = sessionId
    }, scope)
    private var batch by mutableStateOf(PendingShare("batch", 1, "shared caption", emptyList()))

    @After
    fun cleanup() = scope.cancel()

    /** A picker row of a live session, whatever its id. */
    private fun activeRow() = SemanticsMatcher("an active session row") { node ->
        node.config.getOrNull(SemanticsProperties.TestTag)?.startsWith("share-session-active-") == true
    }

    private fun mount(activeSessions: Int): SessionListViewModel {
        val sessions = SessionListViewModel(
            TailSessions(activeSessions),
            TailMachines(),
            LastSeenStore(scope),
            scope,
            "https://first.example",
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ShareScreen(
                    batch = batch,
                    hubUrl = "https://first.example",
                    pairedHubs = listOf("https://first.example"),
                    sessions = sessions,
                    target = controller,
                    onSwitchHub = {},
                    onRetryFile = {},
                    onRemoveFile = {},
                    onCancel = {},
                )
            }
        }
        compose.waitUntil(45_000) { sessions.uiState.value.rows.isNotEmpty() }
        return sessions
    }

    @Test
    fun `the page title is a heading above the picker`() {
        mount(activeSessions = 2)

        compose.onNodeWithText("Share to HAPI")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Heading, Unit))
    }

    @Test
    fun `the tail counts the active sessions past the preview while the box is empty`() {
        mount(activeSessions = 10)

        // Web `DEFAULT_SESSION_PREVIEW_LIMIT` is 8: two active sessions are past it,
        // and the preview shows exactly the rest.
        compose.onNodeWithTag("share-hidden-sessions").assertIsDisplayed()
        compose.onNodeWithText("2 more active sessions — search to find them.").assertIsDisplayed()
        compose.onAllNodes(activeRow()).assertCountEquals(SharePickerSessions.DEFAULT_PREVIEW_LIMIT)
        // A stopped session is not part of the active preview: restore is the picker's own job.
        compose.onNodeWithTag("share-session-stopped").assertExists()
    }

    @Test
    fun `a search says nothing about hidden sessions`() {
        val sessions = mount(activeSessions = 10)

        compose.onNodeWithTag("share-search").performTextInput("Active 1")
        compose.waitUntil(45_000) { sessions.uiState.value.searchQuery.isNotBlank() }

        compose.onNodeWithTag("share-hidden-sessions").assertDoesNotExist()
    }

    @Test
    fun `a picker with few sessions has no tail`() {
        mount(activeSessions = 3)

        compose.onNodeWithTag("share-hidden-sessions").assertDoesNotExist()
    }
}
