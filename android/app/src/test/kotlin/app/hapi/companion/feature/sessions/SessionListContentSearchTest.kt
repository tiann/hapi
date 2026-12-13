package app.hapi.companion.feature.sessions

import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.SessionContentMatch
import app.hapi.protocol.wire.SessionContentSearchResponse
import app.hapi.protocol.wire.SessionContentSearchResult
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SyncEvent
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

// ------------------------------------------------------------------ fakes --

/** Records every call; scripted answers, an optional hang for late-response races. */
private class RecordingContentSearchGateway : SessionContentSearchGateway {
    data class Call(val query: String, val limit: Int, val sessionIds: List<String>)

    val calls = mutableListOf<Call>()

    /** Per-call answers, in order — a [SessionContentSearchResponse] or a [Throwable]; past the end, the default. */
    val script = mutableListOf<Any>()
    var defaultResponse = SessionContentSearchResponse(results = emptyList(), hasPotentiallyIncompleteResults = false)

    /** When set, a call suspends until it completes — an in-flight request. */
    var gate: CompletableDeferred<Unit>? = null

    override suspend fun search(query: String, limit: Int, sessionIds: List<String>): SessionContentSearchResponse {
        calls += Call(query, limit, sessionIds)
        gate?.await()
        val scripted = script.getOrNull(calls.size - 1)
        return when (scripted) {
            is SessionContentSearchResponse -> scripted
            is Throwable -> throw scripted
            else -> defaultResponse
        }
    }
}

private class SimpleSessionListStore : SessionListStore {
    val backing = MutableStateFlow<List<SessionSummary>>(emptyList())
    override val sessions: StateFlow<List<SessionSummary>> = backing

    fun set(vararg rows: SessionSummary) {
        backing.value = rows.toList()
    }

    override suspend fun refresh() {}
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

private class SimpleMachineListStore : MachineListStore {
    override val machines: StateFlow<List<Machine>> = MutableStateFlow(emptyList())
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}

private fun summary(
    id: String,
    updatedAt: Long = 0,
    active: Boolean = false,
    machineId: String? = null,
    name: String? = null,
    path: String = "/repo/app",
    flavor: String = "claude",
    pinned: Boolean? = null,
    globalPinned: Boolean? = null,
    hasConversationContent: Boolean = true,
    thinking: Boolean = false,
    attachedJob: AttachedJob? = null,
): SessionSummary = SessionSummary(
    id = id,
    active = active,
    thinking = thinking,
    activeAt = 0,
    updatedAt = updatedAt,
    hasConversationContent = hasConversationContent,
    pinned = pinned,
    globalPinned = globalPinned,
    attachedJob = attachedJob,
    metadata = SessionSummaryMetadata(
        name = name,
        path = path,
        machineId = machineId,
        flavor = flavor,
    ),
)

private fun hit(
    session: SessionSummary,
    messageId: String,
    snippet: String,
    truncated: Boolean = false,
): SessionContentSearchResult = SessionContentSearchResult(
    session = session,
    match = SessionContentMatch(
        messageId = messageId,
        role = "user",
        seq = 1,
        createdAt = 1,
        snippet = snippet,
        truncated = truncated,
    ),
)

private fun TestScope.buildViewModel(
    sessions: SimpleSessionListStore,
    gateway: SessionContentSearchGateway? = RecordingContentSearchGateway(),
    debounceMs: Long = 0,
    zoneProvider: () -> ZoneId = { ZoneId.of("UTC") },
    /** Fixed clock: a job heartbeat of 0 is fresh, so bucketing is deterministic. */
    nowMs: () -> Long = { 0 },
): SessionListViewModel = SessionListViewModel(
    sessionStore = sessions,
    machineStore = SimpleMachineListStore(),
    lastSeenStore = LastSeenStore(backgroundScope),
    scope = backgroundScope,
    hubKey = "hub-test",
    zoneProvider = zoneProvider,
    nowMs = nowMs,
    contentSearchGateway = gateway,
    contentSearchDebounceMs = debounceMs,
)

// ------------------------------------------------------------------ tests --

/**
 * JVM tests for the session list's message-content search (BATCH2-PLAN §2.3):
 * the debounce window, cancel/generation semantics, the pre-filtered request
 * scope, the limit clamp, and the Ready rows riding the regular
 * grouping/pinning pipeline with their [ContentHitUi].
 */
class SessionListContentSearchTest {

    @Test
    fun `rapid query changes fire only the last search and stay loading within the window`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(summary("s1", updatedAt = 10), summary("s2", updatedAt = 20))
        val gateway = RecordingContentSearchGateway()
        val viewModel = buildViewModel(sessions, gateway, debounceMs = CONTENT_SEARCH_DEBOUNCE_MS)

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        runCurrent()
        viewModel.setSearchQuery("ha")
        viewModel.setSearchQuery("hapi")
        runCurrent()

        // Web turns loading on for the whole debounce window — the previous
        // query's targets are never clickable while the new one settles.
        assertEquals(ContentSearchState.Loading, viewModel.contentSearch.value)
        assertTrue(gateway.calls.isEmpty(), "Nothing fires inside the window")

        advanceTimeBy(CONTENT_SEARCH_DEBOUNCE_MS - 1)
        runCurrent()
        assertTrue(gateway.calls.isEmpty(), "The window has not elapsed yet")

        advanceTimeBy(2)
        runCurrent()
        assertEquals(listOf("hapi"), gateway.calls.map { it.query }, "Only the last query fires")
        assertEquals(
            ContentSearchState.Ready(emptyList(), hasPotentiallyIncompleteResults = false, query = "hapi"),
            viewModel.contentSearch.value,
            "The Ready carries the query it answered",
        )
    }

    @Test
    fun `clearing the query settles idle at once and short or blank queries never request`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(summary("s1", updatedAt = 10))
        val gateway = RecordingContentSearchGateway()
        val viewModel = buildViewModel(sessions, gateway)

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        runCurrent()

        viewModel.setSearchQuery("你")
        runCurrent()
        assertEquals(ContentSearchState.TooShort, viewModel.contentSearch.value, "One code point is under the floor")
        viewModel.setSearchQuery("   ")
        runCurrent()
        assertEquals(ContentSearchState.Idle, viewModel.contentSearch.value, "Whitespace-only is blank, not short")
        assertTrue(gateway.calls.isEmpty())

        viewModel.setSearchQuery("你好")
        runCurrent()
        assertEquals(ContentSearchState.Ready(emptyList(), hasPotentiallyIncompleteResults = false, query = "你好"), viewModel.contentSearch.value)
        assertEquals(1, gateway.calls.size)

        // Mid-flight clear: Idle lands immediately, and the next answer is refused.
        gateway.gate = CompletableDeferred()
        viewModel.setSearchQuery("再来")
        runCurrent()
        assertEquals(ContentSearchState.Loading, viewModel.contentSearch.value)
        assertEquals(2, gateway.calls.size)
        viewModel.setSearchQuery("")
        runCurrent()
        assertEquals(ContentSearchState.Idle, viewModel.contentSearch.value, "Clearing settles before the debounce elapses")
        gateway.gate?.complete(Unit)
        advanceTimeBy(2)
        runCurrent()
        assertEquals(ContentSearchState.Idle, viewModel.contentSearch.value, "The late answer cannot write back")
    }

    @Test
    fun `an empty scope answers locally with an empty ready and no request`() = runTest {
        val sessions = SimpleSessionListStore()
        val gateway = RecordingContentSearchGateway()
        val viewModel = buildViewModel(sessions, gateway)

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        viewModel.setSearchQuery("word")
        runCurrent()

        assertEquals(0, gateway.calls.size, "No scope, no request")
        assertEquals(ContentSearchState.Ready(emptyList(), hasPotentiallyIncompleteResults = false, query = "word"), viewModel.contentSearch.value)
        assertEquals(0, viewModel.uiState.value.rows.size)
    }

    @Test
    fun `a superseded generation refuses a late answer after stop`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(summary("s1", updatedAt = 10))
        val gateway = RecordingContentSearchGateway()
        gateway.defaultResponse = SessionContentSearchResponse(
            results = listOf(hit(summary("s1", updatedAt = 10), "m1", "late answer")),
            hasPotentiallyIncompleteResults = false,
        )
        gateway.gate = CompletableDeferred()
        val viewModel = buildViewModel(sessions, gateway)

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        viewModel.setSearchQuery("term")
        runCurrent()
        assertEquals(1, gateway.calls.size, "The request is in flight when the screen leaves")
        assertEquals(ContentSearchState.Loading, viewModel.contentSearch.value)

        viewModel.stop()

        gateway.gate?.complete(Unit)
        runCurrent()
        assertEquals(ContentSearchState.Loading, viewModel.contentSearch.value, "A late answer never writes back after screen exit")
        assertEquals(ContentSearchState.Loading, viewModel.uiState.value.contentSearch)
    }

    @Test
    fun `stop cancels the interrupted execution and re-entry re-runs it`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(summary("s1", updatedAt = 10))
        val gateway = RecordingContentSearchGateway()
        val viewModel = buildViewModel(sessions, gateway, debounceMs = CONTENT_SEARCH_DEBOUNCE_MS)

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        runCurrent()
        viewModel.setSearchQuery("term")
        runCurrent()
        assertEquals(ContentSearchState.Loading, viewModel.contentSearch.value)
        assertTrue(gateway.calls.isEmpty(), "Still inside the window")

        viewModel.stop()
        // The cancelled window is dead: letting its delay elapse fires nothing,
        // and no connection is held for a request nobody will see.
        advanceTimeBy(CONTENT_SEARCH_DEBOUNCE_MS + 1)
        runCurrent()
        assertTrue(gateway.calls.isEmpty(), "A stopped search never fires its request")

        viewModel.start()
        runCurrent()
        assertEquals(ContentSearchState.Loading, viewModel.contentSearch.value)

        advanceTimeBy(CONTENT_SEARCH_DEBOUNCE_MS + 1)
        runCurrent()
        assertEquals(1, gateway.calls.size, "Re-entry re-runs the interrupted search")
        assertEquals("term", gateway.calls.single().query)
    }

    @Test
    fun `a newer query cancels the in-flight request and only the newer answer lands`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(summary("s1", updatedAt = 10))
        val gateway = RecordingContentSearchGateway()
        gateway.gate = CompletableDeferred()
        val staleResponse = SessionContentSearchResponse(
            results = listOf(hit(summary("s1", updatedAt = 10), "stale", "old answer")),
            hasPotentiallyIncompleteResults = false,
        )
        val freshResponse = SessionContentSearchResponse(
            results = listOf(hit(summary("s1", updatedAt = 10), "fresh", "new answer")),
            hasPotentiallyIncompleteResults = true,
        )
        gateway.script += staleResponse
        gateway.script += freshResponse
        val viewModel = buildViewModel(sessions, gateway)

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        viewModel.setSearchQuery("first")
        runCurrent()
        assertEquals(listOf("first"), gateway.calls.map { it.query })

        viewModel.setSearchQuery("second")
        runCurrent()
        assertEquals(listOf("first", "second"), gateway.calls.map { it.query })

        gateway.gate?.complete(Unit)
        runCurrent()
        val ready = viewModel.contentSearch.value as ContentSearchState.Ready
        assertEquals(listOf("fresh"), ready.results.map { it.match.messageId }, "The stale answer never lands")
        assertTrue(ready.hasPotentiallyIncompleteResults)
        assertEquals(ContentSearchState.Ready(freshResponse.results, true, query = "second"), viewModel.uiState.value.contentSearch)
    }

    @Test
    fun `switching scope keeps the query text and each side searches on it`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(
            summary("meta", updatedAt = 10, name = "Alpha notes"),
            summary("plain", updatedAt = 5, name = "Unrelated"),
        )
        val gateway = RecordingContentSearchGateway()
        val viewModel = buildViewModel(sessions, gateway)

        viewModel.setSearchQuery("Alpha")
        runCurrent()
        val metadata = viewModel.uiState.first { it.isSearching }
        assertEquals(listOf("meta"), metadata.rows.map { it.id })
        assertEquals(SessionSearchMode.METADATA, metadata.searchMode)
        assertTrue(gateway.calls.isEmpty(), "The metadata scope never requests")
        assertTrue(metadata.rows.all { it.contentHit == null })

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        runCurrent()
        assertEquals("alpha", gateway.calls.single().query, "The query survives the scope switch (normalized)")
        assertEquals("Alpha", viewModel.uiState.value.searchQuery)
        assertTrue(viewModel.uiState.value.rows.isEmpty(), "Rows are the (empty) response, never the store's list")

        viewModel.setSearchMode(SessionSearchMode.METADATA)
        runCurrent()
        assertEquals(ContentSearchState.Idle, viewModel.contentSearch.value)
        val back = viewModel.uiState.value
        assertTrue(back.isSearching, "Back on the metadata scope, the same query filters again")
        assertEquals("Alpha", back.searchQuery)
        assertEquals(listOf("meta"), back.rows.map { it.id })
    }

    @Test
    fun `the request scope is the filtered candidate list and the limit is clamped`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(
            summary("m1-a", updatedAt = 30, machineId = "m1", name = "One"),
            summary("m1-b", updatedAt = 20, machineId = "m1", name = "Two"),
            summary("m2-a", updatedAt = 10, machineId = "m2", name = "Three"),
        )
        val gateway = RecordingContentSearchGateway()
        val viewModel = buildViewModel(sessions, gateway)

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        viewModel.setSearchQuery("word")
        runCurrent()
        assertEquals(setOf("m1-a", "m1-b", "m2-a"), gateway.calls.single().sessionIds.toSet())
        assertEquals(50, gateway.calls.single().limit, "A small scope still asks for the hub's floor")

        viewModel.setMachineFilter("m2")
        runCurrent()
        assertEquals(listOf("m2-a"), gateway.calls.last().sessionIds, "The machine lens narrows the request scope")

        viewModel.setStatusFilter(SessionListStatus.Active)
        runCurrent()
        // An Active lens over an inactive corpus leaves nothing to request;
        // the open session is the only survivor when one is selected.
        viewModel.setSelectedSessionId("m2-a")
        runCurrent()
        assertEquals(listOf("m2-a"), gateway.calls.last().sessionIds, "The status lens narrows the scope and keeps the open row")

        // Ceiling: a wide scope asks for no more than the hub's cap.
        val many = SimpleSessionListStore()
        many.backing.value = (0 until 120).map { index -> summary("wide-$index", updatedAt = index.toLong()) }
        val wideGateway = RecordingContentSearchGateway()
        val wideViewModel = buildViewModel(many, wideGateway)
        wideViewModel.setSearchMode(SessionSearchMode.CONTENT)
        wideViewModel.setSearchQuery("word")
        runCurrent()
        assertEquals(120, wideGateway.calls.single().sessionIds.size)
        assertEquals(100, wideGateway.calls.single().limit, "A wide scope is clamped to the hub's cap")
    }

    @Test
    fun `the transient active-only lens narrows the request scope not just the rows`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(summary("live", updatedAt = 30, active = true, name = "Live"), summary("quiet", updatedAt = 20, name = "Quiet"))
        val gateway = RecordingContentSearchGateway()
        val viewModel = buildViewModel(sessions, gateway)

        viewModel.setActiveOnly(true)
        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        viewModel.setSearchQuery("word")
        runCurrent()

        assertEquals(
            listOf("live"),
            gateway.calls.single().sessionIds,
            "Filtering only at display time would spend the request limit on sessions the list then hides",
        )
    }

    @Test
    fun `a timezone change re-derives the date-range candidate scope`() = runTest {
        val sessions = SimpleSessionListStore()
        // 16:00 UTC on Jan 1: inside the Jan 1 range under UTC, Jan 2 under Tokyo (+9).
        val at = ZonedDateTime.of(2026, 1, 1, 16, 0, 0, 0, ZoneId.of("UTC")).toInstant().toEpochMilli()
        sessions.set(summary("s1", updatedAt = at, name = "Edge"))
        val gateway = RecordingContentSearchGateway()
        gateway.defaultResponse = SessionContentSearchResponse(
            results = listOf(hit(summary("s1", updatedAt = at, name = "Edge"), "m1", "snippet")),
            hasPotentiallyIncompleteResults = false,
        )
        var zone = ZoneId.of("UTC")
        val viewModel = buildViewModel(sessions, gateway, zoneProvider = { zone })

        val day = LocalDate.of(2026, 1, 1).toEpochDay()
        viewModel.setDateRange(day, day)
        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        viewModel.setSearchQuery("word")
        runCurrent()
        assertEquals(listOf("s1"), gateway.calls.single().sessionIds)
        assertEquals(1, viewModel.uiState.value.rows.size)

        zone = ZoneId.of("Asia/Tokyo")
        viewModel.refreshTimeZone()
        runCurrent()
        assertEquals(1, gateway.calls.size, "The scope re-derives without a new request")
        assertEquals(0, viewModel.uiState.value.rows.size, "The session left the Jan 1 window in Tokyo")
        assertEquals(ContentSearchState.Ready(emptyList(), hasPotentiallyIncompleteResults = false, query = "word"), viewModel.contentSearch.value)
    }

    @Test
    fun `ready rows carry content hits through the regular grouping and pinning`() = runTest {
        val job = AttachedJob(key = "k", label = "Import", heartbeatAt = 0, startedAt = 0, updatedAt = 0)
        val sessions = SimpleSessionListStore()
        val pinned = summary("pinned", updatedAt = 5, name = "Alpha pinned", path = "/repo/alpha", globalPinned = true)
        val grouped = summary("grouped", updatedAt = 10, name = "Alpha work", path = "/repo/alpha")
        val working = summary("working", updatedAt = 15, name = "Alpha job", path = "/repo/beta", attachedJob = job)
        val missed = summary("missed", updatedAt = 20, name = "Unrelated", path = "/repo/beta")
        sessions.set(pinned, grouped, working, missed)
        val gateway = RecordingContentSearchGateway()
        gateway.defaultResponse = SessionContentSearchResponse(
            results = listOf(
                hit(pinned, "msg-pinned", "pinned snippet"),
                hit(grouped, "msg-grouped", "grouped snippet", truncated = true),
                hit(working, "msg-working", "working snippet"),
            ),
            hasPotentiallyIncompleteResults = true,
        )
        val viewModel = buildViewModel(sessions, gateway)
        viewModel.setPinInProgress(true)
        runCurrent()

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        viewModel.setSearchQuery("Alpha")
        runCurrent()

        val state = viewModel.uiState.value
        assertFalse(state.isSearching, "The content scope is not the metadata searching state")
        assertEquals(setOf("pinned", "grouped", "working"), state.rows.map { it.id }.toSet())
        assertTrue(state.rows.all { it.contentHit != null }, "Every settled row carries its hit")

        val groupedHit = state.rows.first { it.id == "grouped" }.contentHit
        assertEquals(ContentHitUi(messageId = "msg-grouped", messageQuery = "alpha", snippet = "grouped snippet", truncated = true), groupedHit)
        assertEquals("pinned snippet", state.rows.first { it.id == "pinned" }.contentHit?.snippet)

        // Sections keep the regular layout: pins float, in-progress floats
        // (taking its row out of the directories), the rest group by
        // directory — never a global flat list of hits.
        assertEquals(SessionSectionKind.PINNED, state.sections.first().kind)
        assertTrue(state.sections.first().rows.all { it.id == "pinned" })
        assertTrue(state.sections.any { it.kind == SessionSectionKind.IN_PROGRESS && it.rows.any { r -> r.id == "working" } })
        val directories = state.sections.filter { it.kind == SessionSectionKind.DIRECTORY }
        assertEquals(listOf("repo/alpha"), directories.map { it.displayName })
        assertEquals(listOf("grouped"), directories.flatMap { it.rows }.map { it.id })
        assertTrue(directories.flatMap { it.rows }.all { it.contentHit != null })

        val ready = state.contentSearch as ContentSearchState.Ready
        assertTrue(ready.hasPotentiallyIncompleteResults, "The incompleteness flag passes through to the ui state")
    }

    @Test
    fun `a transport failure is an error not an empty ready and the next window retries`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(summary("s1", updatedAt = 10))
        val gateway = RecordingContentSearchGateway()
        gateway.script += RuntimeException("hub unreachable")
        val viewModel = buildViewModel(sessions, gateway)

        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        viewModel.setSearchQuery("term")
        runCurrent()
        assertEquals(ContentSearchState.Error, viewModel.contentSearch.value, "A failure is not zero results")
        assertTrue(viewModel.uiState.value.rows.isEmpty(), "No rows on a failed search")
        assertEquals(1, gateway.calls.size)

        // The next debounce window retries, as on web.
        viewModel.setSearchQuery("retry")
        runCurrent()
        assertEquals(2, gateway.calls.size)
        assertEquals(
            ContentSearchState.Ready(emptyList(), hasPotentiallyIncompleteResults = false, query = "retry"),
            viewModel.contentSearch.value,
            "The retry falls back to the default answer",
        )
    }

    @Test
    fun `without a gateway the content scope stays unavailable and inert`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(summary("s1", updatedAt = 10))
        val viewModel = buildViewModel(sessions, gateway = null)

        assertFalse(viewModel.contentSearchAvailable)
        viewModel.setSearchMode(SessionSearchMode.CONTENT)
        viewModel.setSearchQuery("term")
        runCurrent()
        assertEquals(ContentSearchState.Idle, viewModel.contentSearch.value, "Nothing to search through: no request, no state")
        assertTrue(viewModel.uiState.value.rows.isEmpty())
    }

    @Test
    fun `the metadata search is untouched by the content machinery`() = runTest {
        val sessions = SimpleSessionListStore()
        sessions.set(
            summary("meta-a", updatedAt = 30, name = "Home one"),
            summary("meta-b", updatedAt = 20, name = "Home two"),
            summary("other", updatedAt = 10, name = "Elsewhere"),
        )
        val gateway = RecordingContentSearchGateway()
        val viewModel = buildViewModel(sessions, gateway)

        viewModel.setSearchQuery("Home")
        runCurrent()
        val state = viewModel.uiState.value
        assertTrue(state.isSearching)
        assertEquals(SessionSearchMode.METADATA, state.searchMode)
        assertEquals(ContentSearchState.Idle, state.contentSearch)
        assertEquals(setOf("meta-a", "meta-b"), state.rows.map { it.id }.toSet())
        assertTrue(state.rows.all { it.contentHit == null })
        assertTrue(gateway.calls.isEmpty(), "Metadata search stays local")
    }
}
