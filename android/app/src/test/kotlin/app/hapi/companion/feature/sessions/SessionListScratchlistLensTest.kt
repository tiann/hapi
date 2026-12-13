package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.sse.ConnectionState
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.sortSessionSummaries
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlinx.coroutines.CompletableDeferred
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

/**
 * What the session list draws while the "Has scratchlist" lens reads
 * (`web/src/components/SessionList.tsx:3826–3841`), driven through the real
 * [SessionListViewModel] and [SessionListScreen]: a quiet line while the ids
 * are loading, the failure with a retry that re-reads, and — the point of the
 * port — never the "nothing matches" empty state in between, because those
 * ids are exactly what the list has not been told yet. The exclude mode's
 * empty state is checked here too: it says what was excluded instead of
 * claiming nothing matched.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class SessionListScratchlistLensTest {
    @get:Rule val compose = createComposeRule()

    private val context
        get() = androidx.test.core.app.ApplicationProvider.getApplicationContext<android.content.Context>()

    private lateinit var scope: CoroutineScope
    private lateinit var sessions: LensSessionStore
    private val fetches = AtomicInteger()
    private val gate = CompletableDeferred<Unit>()
    private var failFetches = false
    private var listedIds = listOf("s1")
    private var viewModel: SessionListViewModel? = null

    @Before fun setUp() {
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        sessions = LensSessionStore()
        sessions.set(
            summary("s1", updatedAt = 300, name = "Release train"),
            summary("s2", updatedAt = 200, name = "Deploy notes"),
        )
    }

    @After fun tearDown() {
        viewModel?.stop()
        scope.cancel()
    }

    /**
     * A row whose group stays open: an inactive, unpinned row folds its
     * directory group by default (web `defaultGroupCollapsed`), which would
     * hide exactly the text these tests look for.
     */
    private fun summary(id: String, updatedAt: Long, name: String? = null): SessionSummary = SessionSummary(
        id = id,
        active = true,
        activeAt = 0,
        updatedAt = updatedAt,
        hasConversationContent = true,
        metadata = SessionSummaryMetadata(name = name, path = "/repo/app", flavor = "claude"),
    )

    /** Mounts the screen over a real ViewModel whose scratchlist read the test scripts. */
    private fun mount() {
        val model = SessionListViewModel(
            sessionStore = sessions,
            machineStore = LensMachineStore(),
            lastSeenStore = LastSeenStore(scope),
            scope = scope,
            hubKey = "hub-test",
            connectionState = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected)),
            fetchScratchlistSessionIds = {
                fetches.incrementAndGet()
                gate.await()
                if (failFetches) error("hub is down") else listedIds
            },
        )
        viewModel = model
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    SessionListScreen(
                        viewModel = model,
                        onOpenSession = { _, _ -> },
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.waitUntil(5_000L) { model.uiState.value.hasLoaded }
    }

    private fun setLens(enabled: Boolean) {
        val model = viewModel ?: error("mount first")
        compose.runOnUiThread { model.setScratchlistOnly(enabled) }
        compose.waitForIdle()
    }

    @Test
    fun `a reading lens shows its loading line instead of a no-matches empty state`() {
        mount()
        setLens(true)
        compose.waitUntil(5_000L) {
            compose.onAllNodesWithTag("session-scratchlist-loading").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("session-scratchlist-loading").assertIsDisplayed()
        compose.onNodeWithText(context.getString(R.string.sessions_filter_loading_scratchlist)).assertIsDisplayed()
        // Neither the plain "no matching sessions" nor the search's "no results":
        // the ids being read are precisely what the list cannot judge yet.
        compose.onNodeWithText(context.getString(R.string.sessions_filter_empty_title)).assertDoesNotExist()
        compose.onNodeWithText(context.getString(R.string.sessions_search_no_results, "x")).assertDoesNotExist()
        // The rows wait for the answer (web returns none while reading).
        compose.onNodeWithText("Release train").assertDoesNotExist()
    }

    @Test
    fun `a settled read lists only the sessions it names`() {
        mount()
        setLens(true)
        compose.waitUntil(5_000L) { fetches.get() == 1 }
        gate.complete(Unit)
        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText("Release train").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("Release train").assertIsDisplayed()
        compose.onNodeWithText("Deploy notes").assertDoesNotExist()
        compose.onNodeWithTag("session-scratchlist-loading").assertDoesNotExist()
        compose.onNodeWithTag("session-scratchlist-error").assertDoesNotExist()
    }

    @Test
    fun `a failed read says so with a retry that reads again`() {
        failFetches = true
        mount()
        setLens(true)
        compose.waitUntil(5_000L) { fetches.get() == 1 }
        gate.complete(Unit)
        compose.waitUntil(5_000L) {
            compose.onAllNodesWithTag("session-scratchlist-error").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("session-scratchlist-error").assertIsDisplayed()
        compose.onNodeWithText(context.getString(R.string.sessions_filter_error_scratchlist)).assertIsDisplayed()
        // The failure is not "nothing matches" — the rows are simply unknown.
        compose.onNodeWithText(context.getString(R.string.sessions_filter_empty_title)).assertDoesNotExist()

        failFetches = false
        listedIds = listOf("s2")
        compose.onNodeWithTag("session-scratchlist-retry").performClick()
        compose.waitUntil(5_000L) { fetches.get() == 2 }
        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText("Deploy notes").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("Deploy notes").assertIsDisplayed()
        compose.onNodeWithText("Release train").assertDoesNotExist()
        compose.onNodeWithTag("session-scratchlist-error").assertDoesNotExist()
    }

    @Test
    fun `switching the lens off drops the read and lists everything again`() {
        mount()
        setLens(true)
        compose.waitUntil(5_000L) { fetches.get() == 1 }
        gate.complete(Unit)
        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText("Release train").fetchSemanticsNodes().isNotEmpty()
        }
        setLens(false)
        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText("Deploy notes").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("Release train").assertIsDisplayed()
        compose.onNodeWithTag("session-scratchlist-loading").assertDoesNotExist()
        assertEquals(1, fetches.get(), "switching off does not read again")
    }

    @Test
    fun `an excluding query that empties the list says what it excluded`() {
        mount()
        val model = viewModel ?: error("mount")
        compose.runOnUiThread {
            model.setSearchMatchMode(SessionSearchMatchMode.EXCLUDE)
            model.setSearchQuery("release")
        }
        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText("Release train").fetchSemanticsNodes().isEmpty()
        }
        // "Deploy notes" survives; "Release train" is the one excluded.
        compose.onNodeWithText("Deploy notes").assertIsDisplayed()

        // A term both names carry: excluding it empties the list — and the
        // exclusion's own words say so.
        compose.runOnUiThread { model.setSearchQuery("e") }
        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText(context.getString(R.string.sessions_search_no_results_exclude, "e"))
                .fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText(context.getString(R.string.sessions_search_no_results_exclude, "e")).assertIsDisplayed()
        // The default mode's wording ("No sessions matching …") is not the exclusion's.
        compose.onNodeWithText(context.getString(R.string.sessions_search_no_results, "e")).assertDoesNotExist()
    }
}

private class LensSessionStore : SessionListStore {
    val backing = MutableStateFlow<List<SessionSummary>>(emptyList())
    override val sessions: StateFlow<List<SessionSummary>> = backing

    fun set(vararg rows: SessionSummary) {
        backing.value = rows.toList()
    }

    override suspend fun refresh() {
        backing.value = sortSessionSummaries(backing.value)
    }

    override fun scheduleRefresh() {}
    override suspend fun fullResync() {}
    override fun applySessionEvent(scope: app.hapi.data.sse.SseSubscriptionKey, event: SyncEvent) {}
    override suspend fun setPinMode(sessionId: String, mode: String) {}
    override suspend fun archiveSession(sessionId: String) {}
    override suspend fun renameSession(sessionId: String, name: String) {}
    override suspend fun updateSessionSummary(sessionId: String, text: String) {}
    override suspend fun suggestSessionTitle(sessionId: String): String = ""
    override suspend fun titleSuggestionAvailable(): Boolean = false
    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {}
    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse =
        ReopenSessionResponse(sessionId = sessionId, resumed = true)
}

private class LensMachineStore : MachineListStore {
    override val machines: StateFlow<List<Machine>> = MutableStateFlow(emptyList())
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}