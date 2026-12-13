package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import app.hapi.data.sse.ConnectionState
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.PendingRequest
import app.hapi.protocol.wire.SessionContentMatch
import app.hapi.protocol.wire.SessionContentSearchResponse
import app.hapi.protocol.wire.SessionContentSearchResult
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.sortSessionSummaries
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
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
 * What the session list draws of a content search (§2.4, web
 * `SessionList.tsx:3843–3878` / `SessionRowSummary.tsx:537–554`), driven
 * through the real [SessionListViewModel] and [SessionListScreen] — the
 * states a hub actually produces, not the banners mounted alone: a query
 * inside the debounce window shows Loading; a failed request shows the
 * error line (distinct from zero results); settled hits carry their snippet
 * and the truncated mark on the row; and an incomplete index shows the
 * rounded card over real hits. A tap on a hit carries the message ID and
 * query; a pending badge carries the first request ID.
 *
 * The fake store serves one live session; the fake gateway answers — or
 * throws — per test. The VM runs on `Dispatchers.Default` (a real
 * scheduler, so `debounce(0)` resumes on its own); `compose.waitUntil`
 * bridges the async state into the rule's clock.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class SessionListContentResultsTest {
    @get:Rule val compose = createComposeRule()

    private val context
        get() = androidx.test.core.app.ApplicationProvider.getApplicationContext<android.content.Context>()

    private lateinit var scope: CoroutineScope
    private lateinit var sessions: ContentResultsSessionStore
    private val gateway = FakeContentSearchGateway()
    private val opened = mutableListOf<Pair<String, ChatOpenTarget?>>()
    private var viewModel: SessionListViewModel? = null

    private val summary = SessionSummary(
        id = "s-hit",
        active = true,
        updatedAt = 100L,
        metadata = SessionSummaryMetadata(path = "/repo/app", flavor = "claude", name = "命中的会话"),
    )

    @Before fun setUp() {
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        sessions = ContentResultsSessionStore()
        sessions.set(summary)
    }

    @After fun tearDown() {
        viewModel?.stop()
        scope.cancel()
    }

    /** Mounts the screen over a real ViewModel wired to the fakes. */
    private fun mount(debounceMs: Long = 60_000L) {
        val model = SessionListViewModel(
            sessionStore = sessions,
            machineStore = ContentResultsMachineStore(),
            lastSeenStore = LastSeenStore(scope),
            scope = scope,
            hubKey = "hub-test",
            connectionState = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected)),
            contentSearchGateway = gateway,
            contentSearchDebounceMs = debounceMs,
        )
        viewModel = model
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    SessionListScreen(
                        viewModel = model,
                        onOpenSession = { id, target -> opened += id to target },
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        }
        compose.waitForIdle()
        // The screen's entry refresh marks the store loaded (the web's
        // `sessions.length > 0` gate for the banners).
        compose.waitUntil(5_000L) { model.uiState.value.hasLoaded }
    }

    /** Types the query the way the field does: mode first, then the text. */
    private fun typeContentQuery(query: String) {
        val model = viewModel ?: error("mount first")
        compose.runOnUiThread {
            model.setSearchMode(SessionSearchMode.CONTENT)
            model.setSearchQuery(query)
        }
        compose.waitForIdle()
    }

    // ------------------------------------------------------------- loading --
    @Test
    fun `a query in the debounce window shows the loading line`() {
        // A huge debounce freezes the window open, as the plan's freeze
        // technique does: the line is there while nothing has settled.
        mount(debounceMs = 60_000L)
        typeContentQuery("你好")

        compose.waitUntil(5_000L) {
            compose.onAllNodesWithTag("session-content-search-loading").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("session-content-search-loading").assertIsDisplayed()
        compose.onNodeWithText(context.getString(R.string.sessions_search_content_loading)).assertIsDisplayed()
    }

    // -------------------------------------------------------------- error --

    @Test
    fun `a failed request shows the error line, not the no-results one`() {
        gateway.failWith = RuntimeException("hub unreachable")
        mount(debounceMs = 0L)
        typeContentQuery("你好")

        compose.waitUntil(5_000L) {
            compose.onAllNodesWithTag("session-content-search-error").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("session-content-search-error").assertIsDisplayed()
        // Distinct from the empty Ready: no "no messages match" line.
        compose.onNodeWithText(context.getString(R.string.sessions_search_content_no_results))
            .assertDoesNotExist()
    }

    // -------------------------------------------------------------- hits --

    @Test
    fun `a settled hit shows its snippet and the truncated mark is named`() {
        gateway.respondWith = response(
            match = match(snippet = "这句正文命中了关键词", truncated = false),
        )
        mount(debounceMs = 0L)
        typeContentQuery("你好")

        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText("这句正文命中了关键词").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("这句正文命中了关键词").assertIsDisplayed()
        // No truncated mark on a whole snippet.
        assertEquals(
            0,
            compose.onAllNodesWithContentDescription(context.getString(R.string.sessions_search_content_truncated))
                .fetchSemanticsNodes().size,
        )
    }

    @Test
    fun `a truncated hit carries the mark with the truncation sentence`() {
        gateway.respondWith = response(
            match = match(snippet = "一条被截断的长消息…", truncated = true),
        )
        mount(debounceMs = 0L)
        typeContentQuery("你好")

        compose.waitUntil(5_000L) {
            compose.onAllNodesWithContentDescription(context.getString(R.string.sessions_search_content_truncated))
                .fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithContentDescription(context.getString(R.string.sessions_search_content_truncated))
            .assertIsDisplayed()
        compose.onNodeWithText("一条被截断的长消息…").assertIsDisplayed()
    }

    @Test
    fun `a tap on a hit row opens the matched message with its query`() {
        gateway.respondWith = response(match = match(snippet = "命中片段", truncated = false))
        mount(debounceMs = 0L)
        typeContentQuery("你好")

        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText("命中片段").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("session-row-s-hit").performClick()
        compose.runOnIdle {
            assertEquals(listOf<Pair<String, ChatOpenTarget?>>("s-hit" to ChatOpenTarget("m-1", "你好")), opened)
        }
    }

    @Test
    fun `a pending badge opens only the first request and an ordinary row click has no target`() {
        sessions.set(summary.copy(
            pendingRequestsCount = 2,
            pendingRequestKinds = listOf("input"),
            pendingRequests = listOf("first", "second").map { PendingRequest(it, "input", "request_user_input", 0) },
        ))
        mount()
        compose.waitUntil(5_000L) {
            compose.onAllNodesWithTag("session-pending-request", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("session-pending-request", useUnmergedTree = true).performTouchInput { click() }
        compose.onNodeWithTag("session-title", useUnmergedTree = true).performTouchInput { click() }
        compose.runOnIdle {
            val expected = listOf<Pair<String, ChatOpenTarget?>>("s-hit" to ChatOpenTarget(pendingRequestId = "first"), "s-hit" to null)
            assertEquals(expected, opened)
        }
    }

    // --------------------------------------------------------- incomplete --

    @Test
    fun `an incomplete index with hits shows the results-may-be-missing card`() {
        gateway.respondWith = response(
            match = match(snippet = "命中的片段", truncated = false),
            incomplete = true,
        )
        mount(debounceMs = 0L)
        typeContentQuery("你好")

        compose.waitUntil(5_000L) {
            compose.onAllNodesWithTag("session-content-search-incomplete").fetchSemanticsNodes().isNotEmpty()
        }
        // With results: the "results may be incomplete" line, not the
        // stronger no-indexed-messages one.
        compose.onNodeWithText(context.getString(R.string.sessions_search_content_incomplete)).assertIsDisplayed()
    }

    @Test
    fun `an incomplete index without hits shows the stronger card`() {
        gateway.respondWith = SessionContentSearchResponse(
            results = emptyList(),
            hasPotentiallyIncompleteResults = true,
        )
        mount(debounceMs = 0L)
        typeContentQuery("你好")

        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText(context.getString(R.string.sessions_search_content_no_results_incomplete))
                .fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText(context.getString(R.string.sessions_search_content_no_results_incomplete))
            .assertIsDisplayed()
    }

    // ---------------------------------------------------------- empty states --

    @Test
    fun `a too-short query says so, without borrowing the metadata words`() {
        mount(debounceMs = 60_000L)
        typeContentQuery("你")

        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText(context.getString(R.string.sessions_search_content_min_query))
                .fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText(context.getString(R.string.sessions_search_content_min_query)).assertIsDisplayed()
        // Never the metadata empty state's words.
        compose.onNodeWithText(context.getString(R.string.sessions_search_no_results)).assertDoesNotExist()
        compose.onNodeWithText(context.getString(R.string.sessions_search_no_results_hint)).assertDoesNotExist()
    }

    @Test
    fun `zero settled hits say no messages matched`() {
        gateway.respondWith = SessionContentSearchResponse(
            results = emptyList(),
            hasPotentiallyIncompleteResults = false,
        )
        mount(debounceMs = 0L)
        typeContentQuery("你好")

        compose.waitUntil(5_000L) {
            compose.onAllNodesWithText(context.getString(R.string.sessions_search_content_no_results))
                .fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText(context.getString(R.string.sessions_search_content_no_results)).assertIsDisplayed()
    }

    // ------------------------------------------------------------- helpers --

    private fun match(snippet: String, truncated: Boolean) = SessionContentMatch(
        messageId = "m-1",
        role = "user",
        seq = 1L,
        createdAt = 1L,
        snippet = snippet,
        truncated = truncated,
    )

    private fun response(match: SessionContentMatch, incomplete: Boolean = false) = SessionContentSearchResponse(
        results = listOf(SessionContentSearchResult(session = summary, match = match)),
        hasPotentiallyIncompleteResults = incomplete,
    )
}

/** Answers what the test set, or throws when told to; records every call. */
private class FakeContentSearchGateway : SessionContentSearchGateway {
    var respondWith: SessionContentSearchResponse? = null
    var failWith: Exception? = null
    val calls = mutableListOf<Triple<String, Int, List<String>>>()

    override suspend fun search(query: String, limit: Int, sessionIds: List<String>): SessionContentSearchResponse {
        calls += Triple(query, limit, sessionIds)
        failWith?.let { throw it }
        return respondWith ?: SessionContentSearchResponse(emptyList(), false)
    }
}

/** One live session, refreshable without error. */
private class ContentResultsSessionStore : SessionListStore {
    val backing = MutableStateFlow<List<SessionSummary>>(emptyList())
    override val sessions: StateFlow<List<SessionSummary>> = backing

    fun set(vararg rows: SessionSummary) {
        backing.value = sortSessionSummaries(rows.toList())
    }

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
private class ContentResultsMachineStore : MachineListStore {
    override val machines: StateFlow<List<Machine>> = MutableStateFlow(emptyList())
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}
