package app.hapi.companion.feature.sessions

import app.hapi.data.sse.ConnectionState
import app.hapi.data.store.BotApi
import app.hapi.data.store.BotListState
import app.hapi.data.store.BotStore
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.BotDeletedResponse
import app.hapi.protocol.wire.BotItemCommentRequest
import app.hapi.protocol.wire.BotItemEventsResponse
import app.hapi.protocol.wire.BotItemListResponse
import app.hapi.protocol.wire.BotListResponse
import app.hapi.protocol.wire.BotResponse
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BotWorkersResponse
import app.hapi.protocol.wire.CreateBotItemRequest
import app.hapi.protocol.wire.CreateBotRequest
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineHealth
import app.hapi.protocol.wire.NeedsYouResponse
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import app.hapi.protocol.wire.UpdateBotItemRequest
import app.hapi.protocol.wire.UpdateBotRequest
import app.hapi.protocol.wire.MachineMetadata
import app.hapi.protocol.wire.NativeIdDedup
import app.hapi.protocol.wire.NativeIdDedupIdentity
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SummaryText
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.WorktreeMetadata
import app.hapi.protocol.wire.sortSessionSummaries
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent

// ------------------------------------------------------------------ fakes --

private class FakeSessionStore : SessionListStore {
    val backing = MutableStateFlow<List<SessionSummary>>(emptyList())
    override val sessions: StateFlow<List<SessionSummary>> = backing
    val calls = MutableStateFlow<List<String>>(emptyList())
    var failRefresh = false
    /** When set, `refresh()` suspends until it completes. */
    var refreshGate: CompletableDeferred<Unit>? = null

    fun set(vararg rows: SessionSummary) {
        backing.value = sortSessionSummaries(rows.toList())
    }

    private fun record(call: String) {
        calls.value = calls.value + call
    }

    override suspend fun refresh() {
        record("refresh")
        refreshGate?.await()
        if (failRefresh) throw RuntimeException("offline")
    }

    override fun scheduleRefresh() = record("scheduleRefresh")

    override suspend fun fullResync() = record("fullResync")

    override fun applySessionEvent(scope: app.hapi.data.sse.SseSubscriptionKey, event: SyncEvent) {
        record("event:${event::class.simpleName}")
    }

    override suspend fun setPinMode(sessionId: String, mode: String) {
        record("pin:$sessionId:$mode")
        if (mode == "global") throw RuntimeException("pin exploded")
    }

    var archiveFailure: Exception? = null
    /** Sessions whose archive the hub refuses while the rest land (the batch tests). */
    var archiveFailIds: Set<String> = emptySet()
    /** When set, every archive waits here before it answers (an archive in flight). */
    var archiveGate: CompletableDeferred<Unit>? = null
    override suspend fun archiveSession(sessionId: String) {
        record("archive:$sessionId")
        archiveGate?.await()
        if (sessionId in archiveFailIds) throw RuntimeException("archive exploded")
        archiveFailure?.let { throw it }
    }

    var renameFailure: Exception? = null
    override suspend fun renameSession(sessionId: String, name: String) = renameSession(sessionId, name, null)

    /** (sessionId, name, titleLocked) per rename — null names the dialog's cleared field. */
    override suspend fun renameSession(sessionId: String, name: String?, titleLocked: Boolean?) {
        record("rename:$sessionId:$name:$titleLocked")
        renameFailure?.let { throw it }
    }

    var lockFailure: Exception? = null
    override suspend fun setSessionTitleLock(sessionId: String, titleLocked: Boolean) {
        record("lock:$sessionId:$titleLocked")
        lockFailure?.let { throw it }
    }

    var summaryFailure: Exception? = null
    override suspend fun updateSessionSummary(sessionId: String, text: String) = updateSessionSummary(sessionId, text, null)

    override suspend fun updateSessionSummary(sessionId: String, text: String, titleLocked: Boolean?) {
        record("summary:$sessionId:$text:$titleLocked")
        summaryFailure?.let { throw it }
    }

    var clearStaleFailure: Exception? = null
    override suspend fun clearStaleSessionJob(sessionId: String, job: AttachedJob) {
        record("clear-stale:$sessionId:${job.key}")
        clearStaleFailure?.let { throw it }
    }

    var suggestedTitle: String = "Suggested title"
    var suggestFailure: Exception? = null
    override suspend fun suggestSessionTitle(sessionId: String): String {
        record("suggest:$sessionId")
        suggestFailure?.let { throw it }
        return suggestedTitle
    }

    var titleSuggestion = true
    override suspend fun titleSuggestionAvailable(): Boolean = titleSuggestion

    var deleteFailure: Exception? = null
    /** (sessionId, clearAttachedJobs) per delete — what the call layer asked of the store. */
    val deleteFlags = MutableStateFlow<List<Pair<String, Boolean>>>(emptyList())
    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {
        record("delete:$sessionId")
        deleteFlags.value = deleteFlags.value + (sessionId to clearAttachedJobs)
        deleteFailure?.let { throw it }
    }

    var reopenResult: app.hapi.protocol.wire.ReopenSessionResponse? = null
    var reopenFailure: Exception? = null

    /** When set, `reopenSession` suspends until it completes — a reopen the hub has not answered yet. */
    var reopenGate: CompletableDeferred<Unit>? = null
    override suspend fun reopenSession(sessionId: String): app.hapi.protocol.wire.ReopenSessionResponse {
        record("reopen:$sessionId")
        reopenGate?.await()
        reopenFailure?.let { throw it }
        return reopenResult
            ?: app.hapi.protocol.wire.ReopenSessionResponse(sessionId = sessionId, resumed = true)
    }
}

private class FakeMachineStore : MachineListStore {
    val backing = MutableStateFlow<List<Machine>>(emptyList())
    override val machines: StateFlow<List<Machine>> = backing
    /** What the machine-name cache holds (web `hapi-machine-labels`); empty = no cache. */
    val labelCache = MutableStateFlow<Map<String, String>>(emptyMap())
    override val machineLabels: StateFlow<Map<String, String>> = labelCache
    var refreshes = 0

    override suspend fun refresh() {
        refreshes++
    }

    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}

/**
 * The identity the hub resolves for a row holding [nativeId] in its flavor's
 * field. Rows built without a machine share one for dedup only, so views of
 * one conversation still collapse; machine filters read the summary's own
 * [SessionSummaryMetadata.machineId].
 */
private fun hubIdentity(flavor: String, machineId: String?, nativeId: String?): NativeIdDedupIdentity? {
    if (nativeId == null) return null
    val base = SessionMetadata(path = "/repo/app", host = "h", flavor = flavor, machineId = machineId ?: "dedup-machine")
    val full = when (flavor) {
        "codex" -> base.copy(codexSessionId = nativeId)
        "kimi" -> base.copy(kimiSessionId = nativeId)
        else -> base.copy(claudeSessionId = nativeId)
    }
    return NativeIdDedup.resolve(full)
}

private class FakeBotListApi : BotApi {
    var listed: List<BotSummary> = emptyList()
    val archivedIds = MutableStateFlow<List<String>>(emptyList())
    var archiveFailure: Exception? = null

    override suspend fun listBots(): BotListResponse = BotListResponse(listed)
    override suspend fun archiveBot(botId: String): BotDeletedResponse {
        archiveFailure?.let { throw it }
        archivedIds.value = archivedIds.value + botId
        // A hub that answers the list as it stands: an archived bot is gone from it.
        listed = listed.filterNot { it.id == botId }
        return BotDeletedResponse(ok = true)
    }
    override suspend fun createBot(request: CreateBotRequest): BotResponse = error("not scripted")
    override suspend fun getBot(botId: String): BotResponse = error("not scripted")
    override suspend fun updateBot(botId: String, request: UpdateBotRequest): BotResponse = error("not scripted")
    override suspend fun listBotItems(botId: String): BotItemListResponse = error("not scripted")
    override suspend fun createBotItem(botId: String, request: CreateBotItemRequest) = error("not scripted")
    override suspend fun updateBotItem(botId: String, itemId: String, request: UpdateBotItemRequest) = error("not scripted")
    override suspend fun commentBotItem(botId: String, itemId: String, request: BotItemCommentRequest) = error("not scripted")
    override suspend fun listBotItemEvents(botId: String, itemId: String): BotItemEventsResponse = error("not scripted")
    override suspend fun getBotNeedsYou(botId: String): NeedsYouResponse = error("not scripted")
    override suspend fun listBotWorkers(botId: String): BotWorkersResponse = error("not scripted")
}

private fun homeChatBot(
    id: String = "b1",
    name: String = "Release Manager",
    homeChatSessionId: String? = "s1",
    state: String = "active",
): BotSummary = BotSummary(
    id = id,
    name = name,
    machineId = "m1",
    homeDir = "~/.hapi/bots/release-manager",
    agent = "claude",
    homeChatSessionId = homeChatSessionId,
    state = state,
)

private fun summary(
    id: String,
    updatedAt: Long = 0,
    active: Boolean = false,
    machineId: String? = null,
    name: String? = null,
    summaryText: String? = null,
    path: String = "/repo/app",
    worktree: WorktreeMetadata? = null,
    flavor: String = "claude",
    agentSessionId: String? = null,
    pinned: Boolean? = null,
    globalPinned: Boolean? = null,
    hasConversationContent: Boolean = true,
    thinking: Boolean = false,
    pending: Int = 0,
    backgroundTasks: Int = 0,
    lifecycleState: String? = null,
): SessionSummary = SessionSummary(
    id = id,
    active = active,
    thinking = thinking,
    activeAt = 0,
    updatedAt = updatedAt,
    hasConversationContent = hasConversationContent,
    pinned = pinned,
    globalPinned = globalPinned,
    backgroundTaskCount = backgroundTasks,
    pendingRequestsCount = pending,
    metadata = SessionSummaryMetadata(
        name = name,
        path = path,
        machineId = machineId,
        summary = summaryText?.let { SummaryText(it) },
        flavor = flavor,
        worktree = worktree,
        agentSessionId = agentSessionId,
        lifecycleState = lifecycleState,
        nativeIdDedup = hubIdentity(flavor, machineId, agentSessionId),
    ),
    metadataVersion = 0,
    agentStateVersion = 0,
    todosUpdatedAt = 0,
    todoProgress = null,
    pendingRequestKinds = emptyList(),
    pendingRequests = emptyList(),
    futureScheduledMessageCount = 0,
    nextScheduledAt = null,
    model = null,
    modelReasoningEffort = null,
    effort = null,
)

private const val GIB = 1024.0 * 1024.0 * 1024.0

private fun machine(id: String, host: String, displayName: String? = null, health: MachineHealth? = null): Machine = Machine(
    id = id,
    namespace = "default",
    seq = 1,
    createdAt = 1,
    updatedAt = 1,
    active = true,
    activeAt = 1,
    metadata = MachineMetadata(
        host = host,
        platform = "linux",
        happyCliVersion = "1.0.0",
        displayName = displayName,
    ),
    metadataVersion = 1,
    runnerState = null,
    runnerStateVersion = 1,
    health = health,
)

private fun TestScope.buildViewModel(
    sessions: FakeSessionStore = FakeSessionStore(),
    machines: FakeMachineStore = FakeMachineStore(),
    lastSeenStore: LastSeenStore = LastSeenStore(backgroundScope),
    displayPrefs: SessionDisplayPrefs? = null,
    groupCollapsePrefs: SessionGroupCollapsePrefs? = null,
    groupDisplayPrefs: SessionGroupDisplayPrefs? = null,
    zoneProvider: () -> ZoneId = { ZoneId.of("UTC") },
    cursorProbe: (suspend (String) -> app.hapi.protocol.wire.CursorChatStoreStatus)? = null,
    connection: MutableStateFlow<ConnectionState> = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected)),
    nowMs: () -> Long = System::currentTimeMillis,
    orderStore: SessionListOrderStore = InMemorySessionListOrderStore(),
    showActiveSessionsOnly: Flow<Boolean> = flowOf(false),
    botApi: FakeBotListApi? = null,
    fetchScratchlistSessionIds: (suspend () -> List<String>)? = null,
    smoothIndicators: Flow<Boolean> = flowOf(true),
): Triple<SessionListViewModel, FakeSessionStore, FakeMachineStore> {
    val viewModel = SessionListViewModel(
        sessionStore = sessions,
        machineStore = machines,
        lastSeenStore = lastSeenStore,
        scope = backgroundScope,
        hubKey = "hub-test",
        displayPrefs = displayPrefs,
        groupCollapsePrefs = groupCollapsePrefs,
        groupDisplayPrefs = groupDisplayPrefs,
        zoneProvider = zoneProvider,
        cursorChatStoreProbe = cursorProbe ?: { error("cursor chat-store probe not wired") },
        connectionState = connection,
        nowMs = nowMs,
        orderStore = orderStore,
        showActiveSessionsOnly = showActiveSessionsOnly,
        botStore = botApi?.let { BotStore(it, backgroundScope, coalesceDelayMs = 0L) },
        fetchScratchlistSessionIds = fetchScratchlistSessionIds,
        smoothIndicatorsFlow = smoothIndicators,
    )
    return Triple(viewModel, sessions, machines)
}

// ------------------------------------------------------------------ tests --

class SessionListViewModelTest {
    @Test
    fun `transient connection status appears only after the reveal delay and keeps its clock across phases`() = runTest {
        val connection = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected))
        val (viewModel) = buildViewModel(connection = connection, nowMs = { testScheduler.currentTime })
        runCurrent()
        assertNull(viewModel.uiState.value.connectionStatus)

        connection.value = ConnectionState(ConnectionState.Phase.Connecting)
        advanceTimeBy(CONNECTION_REVEAL_MS - 500)
        runCurrent()
        assertNull(viewModel.uiState.value.connectionStatus, "A quick reconnect never flashes")

        // Connecting → Backoff keeps the outage clock running.
        connection.value = ConnectionState(ConnectionState.Phase.Backoff, outageStartedAtUptimeMs = 0)
        advanceTimeBy(600)
        runCurrent()
        assertEquals(HomeConnectionStatus.Reconnecting, viewModel.uiState.value.connectionStatus)

        connection.value = ConnectionState(ConnectionState.Phase.Connected)
        runCurrent()
        assertNull(viewModel.uiState.value.connectionStatus)

        // Idle is "no subscription", not an outage.
        connection.value = ConnectionState(ConnectionState.Phase.Idle)
        advanceTimeBy(CONNECTION_REVEAL_MS * 2)
        runCurrent()
        assertNull(viewModel.uiState.value.connectionStatus)
    }

    @Test
    fun `successful refresh records lastRefreshedAt and a failure keeps it`() = runTest {
        val (viewModel, sessions) = buildViewModel(nowMs = { testScheduler.currentTime })
        advanceTimeBy(5_000)
        viewModel.refresh()
        val refreshed = viewModel.uiState.first { it.lastRefreshedAt != null && !it.isRefreshing }
        assertEquals(5_000L, refreshed.lastRefreshedAt)

        sessions.failRefresh = true
        advanceTimeBy(60_000)
        viewModel.refresh()
        val offline = viewModel.uiState.first { it.isOffline }
        assertEquals(5_000L, offline.lastRefreshedAt)
    }

    @Test
    fun `status and unread filters keep the open session and a running job counts as live`() = runTest {
        val (viewModel, sessions) = buildViewModel()
        val job = AttachedJob(key = "k", label = "Import", heartbeatAt = 0, startedAt = 0, updatedAt = 0)
        sessions.set(
            summary("live", active = true, updatedAt = 3).copy(contentRevision = 1),
            summary("stopped", updatedAt = 2),
            summary("idle-job", updatedAt = 1).copy(attachedJob = job),
        )
        viewModel.uiState.first { it.rows.size == 3 }

        viewModel.setStatusFilter(SessionListStatus.Active)
        val active = viewModel.uiState.first { it.statusFilter == SessionListStatus.Active }
        assertEquals(setOf("live", "idle-job"), active.rows.map { it.id }.toSet(), "A running job is live work (web #1404)")
        assertTrue(active.hasActiveFilters)

        viewModel.setStatusFilter(SessionListStatus.Archived)
        assertEquals(listOf("stopped"), viewModel.uiState.first { it.statusFilter == SessionListStatus.Archived }.rows.map { it.id })
        viewModel.setUnreadOnly(true)
        assertTrue(viewModel.uiState.first { it.unreadOnly }.rows.isEmpty(), "Archived and unread: nothing matches")
        viewModel.onSessionOpened("live")
        assertEquals(listOf("live"), viewModel.uiState.first { it.rows.isNotEmpty() }.rows.map { it.id }, "The open session never disappears")

        viewModel.clearFilters()
        val cleared = viewModel.uiState.first { !it.hasActiveFilters }
        assertEquals(SessionListStatus.All, cleared.statusFilter)
        assertFalse(cleared.unreadOnly)
        assertEquals(3, cleared.rows.size)
    }

    @Test
    fun `active first is the home default and pins still lead`() = runTest {
        val (viewModel, sessions) = buildViewModel(orderStore = InMemorySessionListOrderStore(SessionListOrder.Default))
        sessions.set(
            summary("old-live", active = true, name = "Review old").copy(createdAt = 3, lastUserMessageAt = 100),
            summary("new-stopped", name = "Review new").copy(createdAt = 1, lastUserMessageAt = 200),
            summary("pinned-stopped", name = "Review pinned", pinned = true),
        )
        val initial = viewModel.uiState.first { it.rows.size == 3 }
        assertEquals(listOf("pinned-stopped", "old-live", "new-stopped"), initial.rows.map { it.id })
        assertFalse(initial.isCustomized)

        viewModel.setActiveFirst(false)
        val inputOrder = viewModel.uiState.first { !it.order.activeFirst }
        assertEquals(listOf("pinned-stopped", "new-stopped", "old-live"), inputOrder.rows.map { it.id })
        viewModel.setSort(SessionListSort.Created)
        val created = viewModel.uiState.first { it.order.sort == SessionListSort.Created }
        assertEquals(listOf("pinned-stopped", "old-live", "new-stopped"), created.rows.map { it.id })
        assertTrue(created.isCustomized)
        assertFalse(created.hasActiveFilters, "Ordering is a preference, not a filter")
        viewModel.clearFilters()
        assertEquals(SessionListSort.Created, viewModel.uiState.value.order.sort, "Reset clears filters only")

        // Search keeps relevance with the base order as tie-break, as on web.
        viewModel.setActiveFirst(true)
        viewModel.setSearchQuery("Review")
        val searched = viewModel.uiState.first { it.isSearching && it.order.activeFirst }
        assertEquals(listOf("pinned-stopped", "new-stopped", "old-live"), searched.rows.map { it.id })
    }

    @Test
    fun `the share picker's base order ignores liveness`() = runTest {
        val (viewModel, sessions) = buildViewModel(orderStore = InMemorySessionListOrderStore(SessionListOrder.Base))
        sessions.set(
            summary("old-live", active = true).copy(lastUserMessageAt = 100),
            summary("new-stopped").copy(lastUserMessageAt = 200),
        )
        assertEquals(listOf("new-stopped", "old-live"), viewModel.uiState.first { it.rows.size == 2 }.rows.map { it.id })
    }

    @Test
    fun `reset clears machine and date filters while preserving search`() = runTest {
        val (viewModel, sessions) = buildViewModel()
        sessions.set(
            summary("one", name = "Matching session", machineId = "m1"),
            summary("two", name = "Matching session", machineId = "m2"),
            summary("three", name = "Other", machineId = "m2"),
        )
        viewModel.uiState.first { it.rows.size == 3 }
        viewModel.setMachineFilter("m1")
        viewModel.setDateRange(0, 0)
        viewModel.setSearchQuery("Matching")
        val filtered = viewModel.uiState.first { it.activeMachineFilter == "m1" && it.dateRange != null && it.isSearching }
        assertTrue(filtered.hasActiveFilters)
        assertEquals(listOf("one"), filtered.rows.map { it.id })

        viewModel.clearFilters()
        val reset = viewModel.uiState.first { !it.hasActiveFilters }
        assertEquals("Matching", reset.searchQuery)
        assertEquals(setOf("one", "two"), reset.rows.map { it.id }.toSet())
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `vanished filter stays cleared when sessions return and is isolated per home`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel()
        sessions.set(summary("one", machineId = "m1"), summary("two", machineId = "m2"))
        viewModel.uiState.first { it.rows.size == 2 }
        viewModel.setMachineFilter("m1")
        viewModel.uiState.first { it.activeMachineFilter == "m1" }
        val (otherHome) = buildViewModel(sessions, machines)
        assertNull(otherHome.uiState.first { it.rows.size == 2 }.activeMachineFilter)
        sessions.set(summary("two", machineId = "m2"))
        viewModel.uiState.first { it.rows.size == 1 && it.activeMachineFilter == null }
        runCurrent()
        sessions.set(summary("one", machineId = "m1"), summary("two", machineId = "m2"))
        assertNull(viewModel.uiState.first { it.rows.size == 2 }.activeMachineFilter)
    }

    @Test
    fun `machine choices stay name ordered across count changes and include historical unknowns`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel()
        machines.backing.value = listOf(
            machine("z", "z", "Zulu"), machine("a", "a", " Devbox "), machine("b", "b", "devbox"),
        )
        sessions.set(
            summary("z1", machineId = "z"), summary("a1", machineId = "a"), summary("b1", machineId = "b"),
            summary("old", machineId = "retired", active = false), summary("unknown"),
        )
        val first = viewModel.uiState.first { it.rows.size == 5 }.machineFilters
        assertEquals(listOf("a", "b", "z", "retired", UNKNOWN_MACHINE_ID), first.map { it.id })
        assertEquals(listOf("Devbox · a", "devbox · b"), first.take(2).map { it.label })
        assertTrue(first.first { it.id == "retired" }.unnamed)
        sessions.set(*sessions.backing.value.toTypedArray(), summary("z2", machineId = "z"), summary("z3", machineId = "z"))
        val updated = viewModel.uiState.first { it.rows.size == 7 }.machineFilters
        assertEquals(first.map { it.id }, updated.map { it.id })
        assertEquals(3, updated.first { it.id == "z" }.sessionCount)
    }

    @Test
    fun `a machine that went offline keeps its cached name instead of its id prefix`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel()
        // The cache remembers the name the machine had while it was online; the
        // live list only carries the machines that still run (web
        // `useMachineLabels`: live wins, the cache fills in for a gone row).
        machines.labelCache.value = mapOf("retired" to "Laptop", "m1" to "old name")
        machines.backing.value = listOf(machine("m1", "m1-host", "Devbox"))
        sessions.set(summary("s1", machineId = "retired"), summary("s2", machineId = "m1"))

        val filters = viewModel.uiState.first { it.rows.size == 2 }.machineFilters.associateBy { it.id }
        assertEquals("Laptop", filters.getValue("retired").label)
        // A known name is a name: the fallback wording ("Machine <id>") is not used.
        assertFalse(filters.getValue("retired").unnamed)
        // …and the live row still wins over its stale cached name.
        assertEquals("Devbox", filters.getValue("m1").label)

        // A machine with neither a row nor a cached name is the unnamed one.
        sessions.set(summary("s1", machineId = "retired"), summary("s3", machineId = "nobody"))
        val after = viewModel.uiState.first { state -> state.machineFilters.any { it.id == "nobody" } }
            .machineFilters.associateBy { it.id }
        assertEquals("nobody", after.getValue("nobody").label)
        assertTrue(after.getValue("nobody").unnamed)
    }

    @Test
    fun `machine filters surface machine health with worst tone`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel()
        machines.backing.value = listOf(
            machine("hot", "hot", "Hotbox", health = MachineHealth(collectedAt = 1, cpuPercent = 12.4, memoryPercent = 95.2)),
            machine("quiet", "quiet", "Quietbox", health = MachineHealth(collectedAt = 1, cpuPercent = 3.1, memoryPercent = 40.0)),
        )
        sessions.set(
            summary("h1", machineId = "hot"),
            summary("q1", machineId = "quiet"),
            summary("ghost", machineId = "nobody"),
        )
        val filters = viewModel.uiState.first { it.rows.size == 3 }.machineFilters.associateBy { it.id }
        // Health mirrors the web `presentMachineHealth` compact form: CPU · Mem
        // with worst tone across the two percents.
        assertEquals("CPU 12% · Mem 95%", filters.getValue("hot").health?.label)
        assertEquals(MachineHealthUi.Tone.CRITICAL, filters.getValue("hot").health?.tone)
        assertEquals(MachineHealthUi.Tone.OK, filters.getValue("quiet").health?.tone)
        // No machine row / machine without a health snapshot → no label at all.
        assertNull(filters.getValue("nobody").health)
    }

    @Test
    fun `uiState maps rows with titles meta and unread`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel()
        machines.backing.value = listOf(machine("m1", host = "devbox.local", displayName = "Devbox"))
        sessions.set(
            summary("s1", updatedAt = 900, name = "Named session", machineId = "m1", summaryText = "working on it").copy(contentRevision = 1),
            summary("s2", updatedAt = 500, summaryText = "summary title", machineId = "offline-machine-id").copy(contentRevision = 1),
            summary("s3", updatedAt = 100, path = "/repo/tail-name").copy(contentRevision = 1),
        )

        val state = viewModel.uiState.first { it.rows.size == 3 }
        val byId = state.rows.associateBy { it.id }

        // Title cascade: name → summary text → path tail.
        assertEquals("Named session", byId.getValue("s1").title)
        assertEquals("summary title", byId.getValue("s2").title)
        assertEquals("tail-name", byId.getValue("s3").title)

        // The project is the last two path segments; the machine is named
        // (displayName wins; unlisted machines shorten the id) because several
        // machines are known and no filter is active.
        assertEquals("repo/app", byId.getValue("s1").projectLabel)
        assertEquals("Devbox", byId.getValue("s1").machine?.label)
        assertEquals("repo/app", byId.getValue("s2").projectLabel)
        assertTrue(byId.getValue("s2").machine!!.unnamed)
        assertEquals("repo/tail-name", byId.getValue("s3").projectLabel)

        // No baseline seeded (no successful refresh yet) → activity is unread.
        assertTrue(byId.getValue("s1").unread)
    }

    @Test
    fun `machine filter chips need two machines and filter the rows`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("s1", updatedAt = 900, machineId = "m1"),
            summary("s2", updatedAt = 800, machineId = "m2"),
            summary("s3", updatedAt = 700, machineId = "m1"),
        )

        var state = viewModel.uiState.first { it.rows.size == 3 }
        assertTrue(state.hasMachineFilters)
        assertEquals(listOf("m1", "m2"), state.machineFilters.map { it.id })
        assertEquals(listOf(2, 1), state.machineFilters.map { it.sessionCount })

        // Unfiltered multi-machine view carries the machine in the meta line…
        assertEquals("m1", state.rows.first { it.id == "s1" }.machine?.id)

        viewModel.setMachineFilter("m1")
        state = viewModel.uiState.first { it.activeMachineFilter == "m1" }
        assertEquals(listOf("s1", "s3"), state.rows.map { it.id })
        // …and an active filter drops it: every visible row shares the machine.
        assertEquals(listOf("repo/app", "repo/app"), state.rows.map { it.projectLabel })

        // A filter whose machine lost its sessions falls back to All.
        sessions.set(summary("s2", updatedAt = 800, machineId = "m2"))
        state = viewModel.uiState.first { it.rows.size == 1 }
        assertNull(state.activeMachineFilter)
        assertEquals(listOf("s2"), state.rows.map { it.id })
    }

    @Test
    fun `single machine hides the filter bar and never filters`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1", machineId = "m1"), summary("s2", machineId = "m1"))
        viewModel.setMachineFilter("m9")
        val state = viewModel.uiState.first { it.rows.size == 2 }
        assertFalse(state.hasMachineFilters)
        assertNull(state.activeMachineFilter)
        // A single machine is not worth naming on every row.
        assertEquals(listOf("repo/app", "repo/app"), state.rows.map { it.projectLabel })
    }

    @Test
    fun `a lone machine keeps a summary row with its count and health even with no sessions`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel()
        machines.backing.value = listOf(
            machine(
                "solo", "solo.local", "Solo",
                health = MachineHealth(
                    collectedAt = 1,
                    cpuPercent = 12.0,
                    memoryPercent = 45.0,
                    diskTotalBytes = 512 * GIB,
                    diskUsedBytes = 162 * GIB,
                    diskAvailableBytes = 350 * GIB,
                ),
            ),
        )
        // A fresh pair: the hub lists its machine and has no sessions yet. The
        // row still shows, counted 0, so its health is not hidden (#1259).
        val empty = viewModel.uiState.first { it.machineSummary != null }
        val summary = empty.machineSummary!!
        assertEquals("solo", summary.id)
        assertEquals("Solo", summary.label)
        assertEquals(0, summary.sessionCount)
        assertEquals("CPU 12% · Mem 45%", summary.health?.label)
        assertEquals(MachineHealthUi.Tone.OK, summary.health?.tone)
        assertEquals(32, summary.health?.disk?.percent)
        assertFalse(empty.hasMachineFilters, "one machine is nothing to filter")

        sessions.set(summary("s1", machineId = "solo"), summary("s2", machineId = "solo"))
        val listed = viewModel.uiState.first { it.rows.size == 2 }.machineSummary!!
        assertEquals(2, listed.sessionCount)
        assertEquals("Solo", listed.label)

        // Two machines: the chips filter instead, and the summary row goes.
        sessions.set(summary("s1", machineId = "solo"), summary("s2", machineId = "other"))
        val several = viewModel.uiState.first { it.machineFilters.size == 2 }
        assertNull(several.machineSummary)
        assertEquals(2, several.machineFilterTotal, "the All chip counts every session")
    }

    @Test
    fun `active now filters rows counts as a filter and clears with reset`() = runTest {
        val (viewModel, sessions) = buildViewModel()
        sessions.set(summary("live", active = true), summary("gone"))
        val all = viewModel.uiState.first { it.rows.size == 2 }
        assertFalse(all.hasActiveFilters)
        assertFalse(all.isCustomized, "the default view leaves the toolbar unmarked")

        viewModel.setActiveOnly(true)
        val lensed = viewModel.uiState.first { it.showActiveOnly }
        assertEquals(listOf("live"), lensed.rows.map { it.id })
        // Web counts the lens in `customized`: the toolbar carries its dot.
        assertTrue(lensed.hasActiveFilters)
        assertTrue(lensed.isCustomized)

        // Clear drops it with the rest of the filters.
        viewModel.clearFilters()
        val cleared = viewModel.uiState.first { !it.showActiveOnly }
        assertEquals(setOf("live", "gone"), cleared.rows.map { it.id }.toSet())
        assertFalse(cleared.hasActiveFilters)

        // So does Reset.
        viewModel.setActiveOnly(true)
        viewModel.uiState.first { it.showActiveOnly }
        viewModel.resetView()
        assertFalse(viewModel.uiState.first { !it.showActiveOnly }.showActiveOnly)
        // …and nothing of it is persisted: a new list on the same stores starts clear.
        val (otherHome) = buildViewModel(sessions)
        assertFalse(otherHome.uiState.first { it.rows.size == 2 }.showActiveOnly)
    }

    @Test
    fun `a directory whose sessions all float keeps an action-only header`() = runTest {
        val (viewModel, sessions) = buildViewModel(nowMs = { 1_000_000L })
        sessions.set(
            summary("a1", active = true, thinking = true, path = "/repo/alpha", machineId = "m1", updatedAt = 300),
            summary("a2", active = true, thinking = true, path = "/repo/alpha", machineId = "m1", updatedAt = 290),
            summary("b1", active = true, path = "/repo/beta", machineId = "m1", updatedAt = 200),
        )
        val plain = viewModel.uiState.first { it.rows.size == 3 }
        assertTrue(plain.sections.none { it.kind == SessionSectionKind.ACTION_ONLY }, "nothing floats, nothing is left over")

        viewModel.setPinInProgress(true)
        val floating = viewModel.uiState.first { it.pinInProgress && it.sections.any { it.kind == SessionSectionKind.IN_PROGRESS } }
        val leftovers = floating.sections.filter { it.kind == SessionSectionKind.ACTION_ONLY }
        // Alpha floated away entirely; its header stays, rowless, with its key.
        assertEquals(listOf("m1::/repo/alpha"), leftovers.map { it.key })
        assertEquals("repo/alpha", leftovers.single().displayName)
        assertTrue(leftovers.single().rows.isEmpty())
        assertEquals(setOf("a1", "a2"), floating.sections.first { it.kind == SessionSectionKind.IN_PROGRESS }.rows.map { it.id }.toSet())

        // A search shows only what it matched: the leftover header is not there.
        viewModel.setSearchQuery("beta")
        val searching = viewModel.uiState.first { it.isSearching && it.rows.size == 1 }
        assertTrue(searching.sections.none { it.kind == SessionSectionKind.ACTION_ONLY })
        viewModel.setSearchQuery("")

        // Archiving the whole directory: its rows stop floating, so the
        // leftover header goes and a real group takes its place (Show = All).
        sessions.set(
            summary("a1", path = "/repo/alpha", machineId = "m1", updatedAt = 300, lifecycleState = "archived"),
            summary("a2", path = "/repo/alpha", machineId = "m1", updatedAt = 290, lifecycleState = "archived"),
            summary("b1", active = true, path = "/repo/beta", machineId = "m1", updatedAt = 200),
        )
        val archived = viewModel.uiState.first { it.pinInProgress && it.rows.size == 3 && it.sections.none { s -> s.kind == SessionSectionKind.IN_PROGRESS } }
        assertTrue(archived.sections.none { it.kind == SessionSectionKind.ACTION_ONLY })
        assertTrue(archived.sections.any { it.kind == SessionSectionKind.DIRECTORY && it.key == "m1::/repo/alpha" })

        // …and with the archived rows out of view, nothing of the directory is left at all.
        viewModel.setStatusFilter(SessionListStatus.Active)
        val activeOnly = viewModel.uiState.first { it.statusFilter == SessionListStatus.Active }
        assertEquals(listOf("b1"), activeOnly.rows.map { it.id })
        assertTrue(activeOnly.sections.none { it.key?.contains("/repo/alpha") == true })
    }

    @Test
    fun `the project comes from the worktree base path and the worktree keeps its own name`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary(
                "s1",
                updatedAt = 900,
                path = "/data/worktrees/231",
                worktree = WorktreeMetadata(basePath = "/data/github/hapi", branch = "fix/insets", name = "231"),
            ),
            summary(
                "s2",
                updatedAt = 800,
                path = "/data/worktrees/nameless",
                worktree = WorktreeMetadata(basePath = "/data/github/hapi", branch = "main", name = ""),
            ),
            summary("s3", updatedAt = 700, path = "/srv", name = "Named", summaryText = "Ship it"),
        )

        val state = viewModel.uiState.first { it.rows.size == 3 }
        val byId = state.rows.associateBy { it.id }

        // Worktree rows: the project from the base path; the worktree its own
        // name, or the tail of its path when the name is blank (web
        // `getWorktreeSessionLabel`). One machine → no machine suffix.
        assertEquals("github/hapi", byId.getValue("s1").projectLabel)
        assertEquals("231", byId.getValue("s1").worktreeLabel)
        assertEquals("github/hapi", byId.getValue("s2").projectLabel)
        assertEquals("nameless", byId.getValue("s2").worktreeLabel)
        // Single-segment paths render as-is; outside a worktree there is none to name.
        assertEquals("srv", byId.getValue("s3").projectLabel)
        assertNull(byId.getValue("s3").worktreeLabel)
    }

    @Test
    fun `refresh flips the flags and failure marks offline`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel()
        viewModel.refresh()
        var state = viewModel.uiState.first { it.hasLoaded }
        assertFalse(state.isOffline)
        assertEquals(1, machines.refreshes)
        assertEquals(listOf("refresh"), sessions.calls.value)

        sessions.failRefresh = true
        viewModel.refresh()
        state = viewModel.uiState.first { it.isOffline }
        assertFalse(state.isRefreshing)
    }

    @Test
    fun `start runs the entry refresh (the global pipe belongs to HubGraph)`() = runTest {
        // SSE handshake/resync behavior for the global pipe is covered by
        // GlobalSsePipeTest — this VM only owns the explicit entry refresh.
        val (viewModel, sessions, _) = buildViewModel()
        viewModel.start()
        sessions.calls.first { "refresh" in it }
        assertFalse("fullResync" in sessions.calls.value)
        viewModel.stop()
    }

    @Test
    fun `entry refresh is silent so predictive back never flashes the indicator`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        val gate = CompletableDeferred<Unit>()
        sessions.refreshGate = gate
        viewModel.start()
        sessions.calls.first { "refresh" in it }
        runCurrent()
        assertFalse(viewModel.uiState.value.isRefreshing)

        // A pull joining the in-flight entry refresh still shows the indicator.
        viewModel.refresh()
        viewModel.uiState.first { it.isRefreshing }
        gate.complete(Unit)
        viewModel.uiState.first { !it.isRefreshing && it.lastRefreshedAt != null }
        assertEquals(listOf("refresh"), sessions.calls.value)
        viewModel.stop()
    }

    @Test
    fun `pin failure surfaces on the errors flow`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))
        viewModel.setPinMode("s1", PinMode.Project)
        sessions.calls.first { "pin:s1:project" in it }

        var seen: SessionListError? = null
        val collector = launch { seen = viewModel.errors.first() }
        viewModel.setPinMode("s1", PinMode.Global) // fake throws for global
        sessions.calls.first { "pin:s1:global" in it }
        collector.join()
        assertTrue(seen is SessionListError.PinFailed)
    }

    @Test
    fun `onSessionOpened preserves unread until transcript renders`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1", updatedAt = 900).copy(contentRevision = 1))
        assertTrue(viewModel.uiState.first { it.rows.size == 1 }.rows.single().unread)

        viewModel.onSessionOpened("s1")
        assertTrue(viewModel.uiState.value.rows.single().unread)
    }

    // -------------------------------------------- rename / delete / reopen --

    @Test
    fun `rename trims and routes to the store, rethrowing failures for the dialog`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))

        viewModel.renameSession("s1", "  Fresh title ")
        assertTrue("rename:s1:Fresh title:null" in sessions.calls.value, "a plain rename sends no lock")

        viewModel.renameSession("s1", "   ") // blank: never sent
        assertEquals(1, sessions.calls.value.count { it.startsWith("rename:") })

        sessions.renameFailure = RuntimeException("boom")
        val thrown = runCatching { viewModel.renameSession("s1", "Another") }.exceptionOrNull()
        assertEquals("boom", thrown?.message)
    }

    @Test
    fun `the rename dialog's padlock reaches the store with the name, and a cleared field as a clear`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1", name = "Custom name"))

        // A manual rename while the padlock is on saves both values together (web `onRename(name, titleLocked)`).
        viewModel.renameSession("s1", "Pinned title", titleLocked = true)
        assertTrue("rename:s1:Pinned title:true" in sessions.calls.value)
        viewModel.renameSession("s1", "Another", titleLocked = false)
        assertTrue("rename:s1:Another:false" in sessions.calls.value)

        // The cleared field on a custom-named session: `null` clears the name, the hub unlocks,
        // and the row's title falls back to the conversation's own (web `onRename(null, false)`).
        viewModel.renameSession("s1", null, titleLocked = false)
        assertTrue("rename:s1:null:false" in sessions.calls.value)

        sessions.renameFailure = app.hapi.data.api.ApiError(500, body = """{"error":"nope"}""")
        val thrown = runCatching { viewModel.renameSession("s1", null, titleLocked = false) }.exceptionOrNull()
        assertEquals(500, (thrown as app.hapi.data.api.ApiError).status)
    }

    @Test
    fun `the padlock alone goes to the store as a lock-only save`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))

        viewModel.setSessionTitleLock("s1", true)
        assertTrue("lock:s1:true" in sessions.calls.value)
        assertEquals(0, sessions.calls.value.count { it.startsWith("rename:") }, "no name is sent along")

        sessions.lockFailure = RuntimeException("boom")
        val thrown = runCatching { viewModel.setSessionTitleLock("s1", false) }.exceptionOrNull()
        assertEquals("boom", thrown?.message)
    }

    @Test
    fun `the generated-title save carries the padlock to the summary endpoint`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))

        viewModel.updateSessionSummary("s1", " AI title ", titleLocked = true)
        assertTrue("summary:s1:AI title:true" in sessions.calls.value)
    }

    @Test
    fun `title suggestion availability reaches ui state from the hub capability`() = runTest {
        val (on, _, _) = buildViewModel()
        assertEquals(true, on.uiState.first { it.titleSuggestionAvailable }.titleSuggestionAvailable)

        val sessions = FakeSessionStore()
        sessions.titleSuggestion = false
        val (off, _, _) = buildViewModel(sessions)
        assertEquals(false, off.uiState.first { !it.titleSuggestionAvailable }.titleSuggestionAvailable)
    }

    @Test
    fun `suggest title passes through and generated summaries route to the summary endpoint`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))
        sessions.suggestedTitle = "  AI title  "

        // Raw passthrough — the dialog trims (web trims in RenameSessionDialog too).
        assertEquals("  AI title  ", viewModel.suggestSessionTitle("s1"))
        assertTrue("suggest:s1" in sessions.calls.value)

        // The rename dialog's generated path: unedited suggestion → summary.
        viewModel.updateSessionSummary("s1", " AI title ")
        assertTrue("summary:s1:AI title:null" in sessions.calls.value)

        sessions.summaryFailure = RuntimeException("boom")
        val thrown = runCatching { viewModel.updateSessionSummary("s1", "Again") }.exceptionOrNull()
        assertEquals("boom", thrown?.message)
    }

    @Test
    fun `delete propagates 409 for the delete dialog to classify`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1", active = true))

        val refusal = app.hapi.data.api.ApiError(409, code = "session_active")
        sessions.deleteFailure = refusal
        val thrown = runCatching { viewModel.deleteSession("s1") }.exceptionOrNull()

        assertEquals(refusal, thrown)
    }

    @Test
    fun `delete clears the attached jobs only when the confirmation named them`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))

        viewModel.deleteSession("s1")
        viewModel.deleteSession("s1", null, clearAttachedJobs = true)

        assertEquals(
            listOf("s1" to false, "s1" to true),
            sessions.deleteFlags.value,
            "no flag is the web's plain delete: the jobs are left for the 409 to say",
        )
    }

    @Test
    fun `sessionSummaries is the raw list the filters cannot hide`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"), summary("s2"))

        // The delete dialog reads its row from here while it is open, as it is
        // now (web `sessions.find(...) ?? target`), even off the filtered view.
        assertEquals(listOf("s1", "s2"), viewModel.sessionSummaries.value.map { it.id })
    }

    @Test
    fun `reopen emits the returned (possibly superseding) id`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))
        sessions.reopenResult =
            app.hapi.protocol.wire.ReopenSessionResponse(sessionId = "s2", resumed = false)

        var target: String? = null
        val collector = launch { target = viewModel.reopened.first() }
        viewModel.reopenSession("s1")
        collector.join()

        assertEquals("s2", target)
        assertTrue("reopen:s1" in sessions.calls.value)
    }

    @Test
    fun `reopen 422 formats the missing-metadata error`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))
        sessions.reopenFailure = app.hapi.data.api.ApiError(
            422,
            code = "reopen_missing_metadata",
            body = """{"error":"Cannot reopen","missing":["cursorSessionId"]}""",
        )

        var seen: SessionListError? = null
        val collector = launch { seen = viewModel.errors.first() }
        viewModel.reopenSession("s1")
        collector.join()

        val error = seen
        assertTrue(error is SessionListError.ReopenFailed)
        assertEquals("Cannot reopen (missing: cursorSessionId)", error.message)
    }

    // ----------------------------------------------------- said as the web says -

    @Test
    fun `an archived session is announced under the name its row showed`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1", name = "Release check"))

        var archived: ArchivedSession? = null
        val collector = launch { archived = viewModel.archived.first() }
        viewModel.archiveSession("s1")
        sessions.calls.first { "archive:s1" in it }
        collector.join()

        assertEquals(ArchivedSession("s1", "Release check"), archived)
    }

    @Test
    fun `a failed archive carries the hub's own sentence, not the status line`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))
        sessions.archiveFailure = app.hapi.data.api.ApiError(500, body = """{"error":"archive cleanup failed"}""")

        var seen: SessionListError? = null
        val collector = launch { seen = viewModel.errors.first() }
        viewModel.archiveSession("s1")
        collector.join()

        val error = seen
        assertTrue(error is SessionListError.ArchiveFailed)
        assertEquals("s1", error.sessionId)
        assertEquals("archive cleanup failed", error.message)
        assertFalse(error.neverAnswered)
    }

    @Test
    fun `a request the hub never answered has nothing of the hub's to read`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))
        val lineFailed = java.io.IOException("Failed to connect to localhost/127.0.0.1:3983")

        var seen: SessionListError? = null
        val collector = launch { seen = viewModel.errors.first() }
        sessions.archiveFailure = lineFailed
        viewModel.archiveSession("s1")
        collector.join()
        val archive = seen
        assertTrue(archive is SessionListError.ArchiveFailed && archive.message == null && archive.neverAnswered)

        var seenReopen: SessionListError? = null
        val reopenCollector = launch { seenReopen = viewModel.errors.first() }
        sessions.reopenFailure = lineFailed
        viewModel.reopenSession("s1")
        reopenCollector.join()
        val reopen = seenReopen
        assertTrue(reopen is SessionListError.ReopenFailed && reopen.message == null && reopen.neverAnswered)
    }

    // ------------------------------------- a bot lives in its home chat --

    /** Loads the fake bots list into the view-model's store and waits for it. */
    private suspend fun SessionListViewModel.botsLoaded() {
        refreshBots()
        botListState.first { it is BotListState.Loaded }
    }

    @Test
    fun `the one-click archive takes no bot with it, even one the list already knows`() = runTest {
        val botApi = FakeBotListApi().apply { listed = listOf(homeChatBot()) }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1", name = "Release check"))
        viewModel.botsLoaded()

        var archived: ArchivedSession? = null
        val collector = launch { archived = viewModel.archived.first() }
        viewModel.archiveSession("s1")
        sessions.calls.first { "archive:s1" in it }
        collector.join()

        // The conversation is archived, its toast is said (web `handleQuickArchive`)…
        assertEquals(ArchivedSession("s1", "Release check"), archived)
        // …and the bot that lived in it is left for its own confirmation: the
        // one-click path never re-decides what the list already gated.
        assertTrue(botApi.archivedIds.value.isEmpty())
    }

    @Test
    fun `a bot that lands between the list's gate and the one-click archive still goes only through its own confirmation`() = runTest {
        // The list's gate read nobody (the bots list had not answered)…
        val botApi = FakeBotListApi().apply { listed = listOf(homeChatBot()) }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1", name = "Release check"))
        assertEquals(null, viewModel.botOwningSession("s1"))

        // …and the bot list landed a linked bot on its own before the click ran.
        viewModel.botsLoaded()
        assertEquals("b1", viewModel.botOwningSession("s1")?.id)

        var archived: ArchivedSession? = null
        val collector = launch { archived = viewModel.archived.first() }
        viewModel.archiveSession("s1")
        sessions.calls.first { "archive:s1" in it }
        collector.join()

        assertEquals(ArchivedSession("s1", "Release check"), archived)
        assertTrue(botApi.archivedIds.value.isEmpty(), "what the operator did not see named does not go")
    }

    @Test
    fun `a bot the hub would not archive is said in a toast and the removal that succeeded is not a failure`() = runTest {
        val botApi = FakeBotListApi().apply {
            listed = listOf(homeChatBot())
            archiveFailure = RuntimeException("bot is busy")
        }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1", name = "Release check"))
        viewModel.botsLoaded()

        val errors = mutableListOf<SessionListError>()
        val errorCollector = launch { viewModel.errors.collect { errors += it } }
        val archivedToasts = mutableListOf<ArchivedSession>()
        val toastCollector = launch { viewModel.archived.collect { archivedToasts += it } }
        var notice: SessionListNotice? = null
        val noticeCollector = launch { notice = viewModel.notices.first() }

        // The confirmation named the bot; its archive is refused after the
        // conversation's own removal already succeeded.
        viewModel.archiveSessionConfirmed("s1", viewModel.botOwningSession("s1"))
        noticeCollector.join()

        assertTrue("archive:s1" in sessions.calls.value)
        val botFailed = notice
        assertTrue(botFailed is SessionListNotice.BotArchiveFailed && botFailed.botName == "Release Manager")
        toastCollector.cancel()
        errorCollector.cancel()
        assertTrue(archivedToasts.isEmpty(), "the confirmed path says nothing of its own success")
        assertTrue(errors.isEmpty(), "a refused bot archive is never a failure of the session's")
    }

    @Test
    fun `the confirmed archive goes through the bot's request too and says nothing on success`() = runTest {
        val botApi = FakeBotListApi().apply { listed = listOf(homeChatBot()) }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1", name = "Release check"))
        viewModel.botsLoaded()

        val archivedToasts = mutableListOf<ArchivedSession>()
        val toastCollector = launch { viewModel.archived.collect { archivedToasts += it } }
        val errors = mutableListOf<SessionListError>()
        val errorCollector = launch { viewModel.errors.collect { errors += it } }
        val notices = mutableListOf<SessionListNotice>()
        val noticeCollector = launch { viewModel.notices.collect { notices += it } }

        // The bot the confirmation named, captured when it opened (web's
        // hook closure): the call holds until the bot is archived too.
        viewModel.archiveSessionConfirmed("s1", viewModel.botOwningSession("s1"))

        assertTrue("archive:s1" in sessions.calls.value)
        assertEquals(listOf("b1"), botApi.archivedIds.value)
        toastCollector.cancel()
        errorCollector.cancel()
        noticeCollector.cancel()
        // The web's dialog path has no toast: nothing offering to reopen what a bot lived in.
        assertTrue(archivedToasts.isEmpty())
        assertTrue(errors.isEmpty())
        assertTrue(notices.isEmpty())
    }

    @Test
    fun `a confirmed archive the hub refused is the failure dialog's to say and the bot stays with its conversation`() = runTest {
        val botApi = FakeBotListApi().apply { listed = listOf(homeChatBot()) }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1", name = "Release check"))
        viewModel.botsLoaded()
        sessions.archiveFailure = app.hapi.data.api.ApiError(500, body = """{"error":"archive cleanup failed"}""")

        var seen: SessionListError? = null
        val collector = launch { seen = viewModel.errors.first() }
        viewModel.archiveSessionConfirmed("s1", viewModel.botOwningSession("s1"))
        collector.join()

        val error = seen
        assertTrue(error is SessionListError.ArchiveFailed)
        assertEquals("s1", error.sessionId)
        assertEquals("archive cleanup failed", error.message)
        assertTrue(botApi.archivedIds.value.isEmpty(), "the conversation is still there; the bot stays in it")
        // The list is refetched too: the hub may have archived the session even
        // though its answer never came back (web invalidates on error).
        assertTrue("refresh" in sessions.calls.value)
    }

    @Test
    fun `deleting a bot's home chat archives the bot and still resolves when the hub refuses the bot`() = runTest {
        val botApi = FakeBotListApi().apply {
            listed = listOf(homeChatBot())
            archiveFailure = RuntimeException("bot is busy")
        }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1", name = "Release check"))
        viewModel.botsLoaded()

        val errors = mutableListOf<SessionListError>()
        val errorCollector = launch { viewModel.errors.collect { errors += it } }
        var notice: SessionListNotice? = null
        val noticeCollector = launch { notice = viewModel.notices.first() }

        val resolved = runCatching { viewModel.deleteSession("s1") }
        noticeCollector.join()

        assertTrue(resolved.isSuccess, "the delete that succeeded never becomes a failure")
        assertTrue("delete:s1" in sessions.calls.value)
        val botFailed = notice
        assertTrue(botFailed is SessionListNotice.BotArchiveFailed && botFailed.botName == "Release Manager")
        errorCollector.cancel()
        assertTrue(errors.isEmpty())
    }

    @Test
    fun `a delete the hub refused leaves the bot with its conversation`() = runTest {
        val botApi = FakeBotListApi().apply { listed = listOf(homeChatBot()) }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1", name = "Release check"))
        viewModel.botsLoaded()
        val refusal = app.hapi.data.api.ApiError(409, code = "session_active")
        sessions.deleteFailure = refusal

        val thrown = runCatching { viewModel.deleteSession("s1") }.exceptionOrNull()

        assertEquals(refusal, thrown)
        assertTrue(botApi.archivedIds.value.isEmpty())
    }

    @Test
    fun `an ordinary session, a failed bot's, and an unanswered bot list link to nothing`() = runTest {
        // The bot lives in another conversation; a failed one "lives" nowhere.
        val botApi = FakeBotListApi().apply {
            listed = listOf(homeChatBot(homeChatSessionId = "s9"), homeChatBot(id = "b2", homeChatSessionId = "s3", state = "failed"))
        }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1"), summary("s3"))
        viewModel.botsLoaded()

        viewModel.archiveSession("s1")
        sessions.calls.first { "archive:s1" in it }
        viewModel.deleteSession("s3")
        assertTrue(botApi.archivedIds.value.isEmpty())

        // And while the hub's bot list has never answered, nobody is linked either.
        val (fresh, freshSessions, _) = buildViewModel(botApi = FakeBotListApi().apply { listed = listOf(homeChatBot()) })
        freshSessions.set(summary("s1"))
        fresh.archiveSession("s1")
        freshSessions.calls.first { "archive:s1" in it }
        fresh.deleteSession("s1")
        Unit
    }

    @Test
    fun `a confirmation that named no bot cascades nothing even once the list lands`() = runTest {
        val botApi = FakeBotListApi().apply { listed = listOf(homeChatBot()) }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1", name = "Release check"))

        // The confirmation opened before the bot list answered: it said nobody
        // lives here, and that is what the operator confirmed.
        viewModel.archiveSessionConfirmed("s1", null)
        assertTrue("archive:s1" in sessions.calls.value)
        assertTrue(botApi.archivedIds.value.isEmpty(), "what the operator did not see named does not go")
    }

    @Test
    fun `archive-all counts and targets a failed bot's home chat like an ordinary session`() = runTest {
        val botApi = FakeBotListApi().apply {
            listed = listOf(
                homeChatBot(id = "b1", homeChatSessionId = "s1"),
                homeChatBot(id = "b2", name = "Broken", homeChatSessionId = "s3", state = "failed"),
            )
        }
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        viewModel.botsLoaded()
        sessions.set(summary("s1", active = true), summary("s2", active = true), summary("s3", active = true))
        val groupKey = SessionDirectoryGroups.keyOf(summary("s1", active = true))

        viewModel.uiState.first { it.archivableGroupCounts.isNotEmpty() }
        // s2 and the failed bot's s3: the live bot's s1 is the one conversation
        // that does not go with the group's archive-all (web `ProjectGroupRow`).
        assertEquals(2, viewModel.uiState.value.archivableGroupCounts[groupKey])

        viewModel.archiveDirectoryGroup(groupKey)
        // The group's archive runs as a fire-and-forget on the scope: wait for
        // both rows' requests before reading what the store recorded.
        sessions.calls.first { calls -> "archive:s2" in calls && "archive:s3" in calls }
        val archived = sessions.calls.value.filter { it.startsWith("archive:") }.map { it.removePrefix("archive:") }
        assertEquals(listOf("s2", "s3"), archived.sorted())
        assertTrue("archive:s1" !in sessions.calls.value, "the live bot's conversation stays")
        assertTrue(botApi.archivedIds.value.isEmpty(), "the group's archive-all never takes a bot with it")
    }

    @Test
    fun `an archive the hub refused refetches the list to reconcile what may have landed`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1", name = "Release check"))
        sessions.archiveFailure = app.hapi.data.api.ApiError(502, body = """{"error":"gateway ate the answer"}""")

        var seen: SessionListError? = null
        val collector = launch { seen = viewModel.errors.first() }
        viewModel.archiveSession("s1")
        // The row's optimistic restore may be stale — the refetch reconciles.
        sessions.calls.first { calls -> "archive:s1" in calls && "refresh" in calls }
        collector.join()

        val error = seen
        assertTrue(error is SessionListError.ArchiveFailed)
        assertEquals("gateway ate the answer", error.message)
    }

    @Test
    fun `a bots refresh alone re-derives the group's archive-all count`() = runTest {
        val botApi = FakeBotListApi()
        val (viewModel, sessions, _) = buildViewModel(botApi = botApi)
        sessions.set(summary("s1", active = true), summary("s2", active = true))
        val groupKey = SessionDirectoryGroups.keyOf(summary("s1", active = true))
        viewModel.uiState.first { it.archivableGroupCounts.isNotEmpty() }
        assertEquals(2, viewModel.uiState.value.archivableGroupCounts[groupKey])

        // The hub's bot list lands on its own (an SSE invalidation refreshes
        // it): no session moved, and the group's count still follows.
        botApi.listed = listOf(homeChatBot(homeChatSessionId = "s1"))
        viewModel.refreshBots()
        viewModel.uiState.first { it.archivableGroupCounts[groupKey] == 1 }
        assertEquals(1, viewModel.uiState.value.archivableGroupCounts[groupKey])

        // And the bot failing hands its conversation back to the group.
        botApi.listed = listOf(homeChatBot(homeChatSessionId = "s1", state = "failed"))
        viewModel.refreshBots()
        viewModel.uiState.first { it.archivableGroupCounts[groupKey] == 2 }
    }

    // --------------------------------------------- search / dedup / stubs --

    @Test
    fun `search filters rows, reports no results, and clears back to the full list`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("s1", updatedAt = 900, name = "Home Assistant setup"),
            summary("s2", updatedAt = 800, name = "Refactor parser"),
        )
        viewModel.uiState.first { it.rows.size == 2 }

        viewModel.setSearchQuery("home ass")
        var state = viewModel.uiState.first { it.isSearching }
        assertEquals(listOf("s1"), state.rows.map { it.id })

        viewModel.setSearchQuery("zzz")
        state = viewModel.uiState.first { it.isSearching && it.rows.isEmpty() }

        viewModel.setSearchQuery("")
        state = viewModel.uiState.first { !it.isSearching }
        assertEquals(2, state.rows.size)
    }

    @Test
    fun `search ranks a title boundary hit above a newer path-only match`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("path-hit", updatedAt = 900, name = "Unrelated", path = "/repo/home-lab"),
            summary("title-hit", updatedAt = 100, name = "Home Assistant setup"),
        )
        viewModel.setSearchQuery("home")
        val state = viewModel.uiState.first { it.isSearching && it.rows.size == 2 }
        // Recency alone would order [path-hit, title-hit]; the title weight +
        // boundary bonus must outrank it.
        assertEquals(listOf("title-hit", "path-hit"), state.rows.map { it.id })
    }

    @Test
    fun `duplicate agent-session views collapse to the newest view`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("stale", updatedAt = 500, agentSessionId = "agent-1", name = "Old view"),
            summary("fresh", updatedAt = 900, agentSessionId = "agent-1", name = "New view"),
            summary("other", updatedAt = 700, agentSessionId = "agent-2", name = "Other"),
        )
        val state = viewModel.uiState.first { it.rows.size == 2 }
        assertEquals(listOf("fresh", "other"), state.rows.map { it.id })
    }

    @Test
    fun `the active view wins dedup even when older`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("old-active", updatedAt = 100, active = true, agentSessionId = "agent-1", name = "Old"),
            summary("new-idle", updatedAt = 900, agentSessionId = "agent-1", name = "New"),
        )
        val state = viewModel.uiState.first { it.rows.size == 1 }
        assertEquals("old-active", state.rows.single().id)
    }

    @Test
    fun `same agent id across flavors stays two rows`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("claude-view", updatedAt = 900, flavor = "claude", agentSessionId = "shared-1", name = "Claude view"),
            summary("codex-view", updatedAt = 800, flavor = "codex", agentSessionId = "shared-1", name = "Codex view"),
        )
        val state = viewModel.uiState.first { it.rows.size == 2 }
        assertEquals(setOf("claude-view", "codex-view"), state.rows.map { it.id }.toSet())
    }

    @Test
    fun `fresh empty-session stubs hide until they gain a title signal`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("stub", hasConversationContent = false),
            summary("named-stub", hasConversationContent = false, name = "Named"),
            summary("content", hasConversationContent = true),
            summary("agent-stub", hasConversationContent = false, agentSessionId = "agent-9"),
        )
        val state = viewModel.uiState.first { it.rows.size == 3 }
        assertEquals(setOf("named-stub", "content", "agent-stub"), state.rows.map { it.id }.toSet())
    }

    // ------------------------------------------------------- unread system --

    @Test
    fun `unread lens hides seen rows keeps the open session and mark-all-read empties it`() = runTest {
        // Sessions preset BEFORE the ViewModel: the SSE collector's first
        // emission is the preset list, drop(1) skips it — no baseline seeding,
        // so every row starts unread deterministically.
        val sessions = FakeSessionStore().apply { set(summary("a", updatedAt = 100).copy(contentRevision = 100), summary("b", updatedAt = 100).copy(contentRevision = 100)) }
        val (viewModel) = buildViewModel(sessions)
        assertEquals(2, viewModel.uiState.first { it.rows.size == 2 }.unreadCount)

        viewModel.setUnreadOnly(true)
        assertEquals(setOf("a", "b"), viewModel.uiState.first { it.rows.size == 2 }.rows.map { it.id }.toSet())

        viewModel.onSessionOpened("a") // stamps a's watermark; stays visible as the open session
        val lensed = viewModel.uiState.first { it.unreadCount == 1 }
        assertEquals(setOf("a", "b"), lensed.rows.map { it.id }.toSet()) // a kept by selection, b by unread
        assertTrue(lensed.rows.first { it.id == "b" }.unread)

        viewModel.markAllSessionsRead()
        val emptied = viewModel.uiState.first { it.unreadCount == 0 }
        assertEquals(listOf("a"), emptied.rows.map { it.id }) // only the open session survives the lens
    }

    @Test
    fun `mark unread brings a read row back into the lens`() = runTest {
        val sessions = FakeSessionStore().apply { set(summary("a", updatedAt = 100).copy(contentRevision = 100), summary("b", updatedAt = 100).copy(contentRevision = 100)) }
        val lastSeen = LastSeenStore(backgroundScope).apply {
            markSeen("a", 100)
            markSeen("b", 100)
        }
        val (viewModel) = buildViewModel(sessions, lastSeenStore = lastSeen)
        assertEquals(0, viewModel.uiState.first { it.rows.size == 2 }.unreadCount)

        viewModel.setUnreadOnly(true)
        // Nothing unread — the lens keeps the list empty until a row is marked.
        viewModel.uiState.first { it.unreadCount == 0 }
        viewModel.markSessionUnread("a")
        val relit = viewModel.uiState.first { it.unreadCount == 1 }
        assertEquals(listOf("a"), relit.rows.map { it.id })
        assertTrue(relit.rows.single().unread)
    }

    @Test
    fun `unread count stays hub-wide under a machine filter`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(summary("a", updatedAt = 100, machineId = "m1").copy(contentRevision = 100), summary("b", updatedAt = 100, machineId = "m2").copy(contentRevision = 100))
        }
        val (viewModel) = buildViewModel(sessions)
        viewModel.uiState.first { it.rows.size == 2 }
        viewModel.setMachineFilter("m1")
        val state = viewModel.uiState.first { it.activeMachineFilter == "m1" }
        assertEquals(listOf("a"), state.rows.map { it.id })
        assertEquals(2, state.unreadCount) // count ignores the machine scope, like the toolbar action
        assertFalse(state.showUnreadOnly) // transient default off
    }

    // ------------------------------------------------------ active / buckets --

    @Test
    fun `active lens hides inactive rows keeps the open session and blocks search resurrection`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(
                summary("live", updatedAt = 900, active = true, name = "Live build"),
                summary("cold", updatedAt = 800, name = "Cold storage"),
            )
        }
        val (viewModel) = buildViewModel(sessions)
        viewModel.uiState.first { it.rows.size == 2 }

        viewModel.setActiveOnly(true)
        var state = viewModel.uiState.first { it.showActiveOnly }
        assertEquals(listOf("live"), state.rows.map { it.id })
        assertFalse(state.showUnreadOnly) // the lenses are independent

        // Search narrows further — it never resurrects a hidden inactive row.
        viewModel.setSearchQuery("cold")
        state = viewModel.uiState.first { it.isSearching }
        assertTrue(state.rows.isEmpty())

        // The open session stays visible even though inactive (web desc: "The
        // session you have open stays visible").
        viewModel.setSearchQuery("")
        viewModel.onSessionOpened("cold")
        state = viewModel.uiState.first { it.rows.size == 2 }
        assertEquals(setOf("live", "cold"), state.rows.map { it.id }.toSet())
    }

    @Test
    fun `pin in progress floats work into one in-progress section`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(
                summary("gone", updatedAt = 900),
                summary("quiet", updatedAt = 850, active = true),
                summary("pin", updatedAt = 800, active = true, pinned = true),
                summary("think", updatedAt = 700, active = true, thinking = true),
                summary("wait", updatedAt = 600, active = true, pending = 2),
                summary("zombie", updatedAt = 500, active = true, lifecycleState = "idle"),
            )
        }
        val (viewModel) = buildViewModel(sessions)

        // Grouped is the default layout; this test pins the flat contract.
        viewModel.setGrouped(false)
        // Off by default: the pinned prefix and one plain body section.
        val plain = viewModel.uiState.first { !it.grouped && it.rows.size == 6 }
        assertFalse(plain.pinInProgress)
        assertEquals(listOf(SessionSectionKind.PINNED, SessionSectionKind.RECENT), plain.sections.map { it.kind })
        assertEquals(listOf("pin"), plain.sections.first().rows.map { it.id })
        // The body is the list itself, in its order.
        assertEquals(listOf("quiet", "think", "wait", "zombie", "gone"), plain.sections[1].rows.map { it.id })

        viewModel.setPinInProgress(true)
        val floated = viewModel.uiState.first { it.pinInProgress }
        assertEquals(
            listOf(SessionSectionKind.PINNED, SessionSectionKind.IN_PROGRESS, SessionSectionKind.RECENT),
            floated.sections.map { it.kind },
        )
        assertEquals(listOf("pin"), floated.sections[0].rows.map { it.id })
        val inProgress = floated.sections[1]
        // Working, then pending — each bucket only when it has rows. A session
        // that is merely connected is not in progress: it stays in the body.
        assertEquals(listOf(RunningBucket.WORKING, RunningBucket.PENDING), inProgress.buckets.map { it.kind })
        assertEquals(listOf("think"), inProgress.buckets[0].rows.map { it.id })
        assertEquals(listOf("wait"), inProgress.buckets[1].rows.map { it.id })
        assertEquals(listOf("think", "wait"), inProgress.rows.map { it.id })
        assertEquals(listOf("quiet", "zombie", "gone"), floated.sections[2].rows.map { it.id }, "What does not float keeps its order")
        // Same rows, regrouped — sections are a view over `rows`.
        assertEquals(floated.rows.size, floated.sections.sumOf { it.rows.size })
    }

    @Test
    fun `a running job floats into the jobs bucket while its heartbeat is live`() = runTest {
        val minute = 60_000L
        var now = 100 * minute
        val sessions = FakeSessionStore().apply {
            set(
                summary("importing", updatedAt = 900, active = true).copy(
                    attachedJob = AttachedJob(
                        key = "import", label = "Import", status = "running", done = 12.0, total = 30.0,
                        heartbeatAt = now - minute, startedAt = now - 30 * minute, updatedAt = now,
                    ),
                ),
                summary("frozen", updatedAt = 800, active = true).copy(
                    attachedJob = AttachedJob(
                        key = "export", label = "Export", status = "running", done = 1.0, total = 9.0,
                        heartbeatAt = now - 40 * minute, startedAt = now - 60 * minute, updatedAt = now,
                    ),
                ),
            )
        }
        val (viewModel) = buildViewModel(sessions, nowMs = { now })
        viewModel.setPinInProgress(true)

        val state = viewModel.uiState.first { it.pinInProgress && it.rows.size == 2 }
        val inProgress = state.sections.single { it.kind == SessionSectionKind.IN_PROGRESS }
        assertEquals(listOf(RunningBucket.JOBS), inProgress.buckets.map { it.kind })
        assertEquals(listOf("importing"), inProgress.buckets.single().rows.map { it.id })
        // The job nobody has heard from for 40 minutes stays in its directory.
        assertEquals(listOf("frozen"), state.sections.single { it.kind == SessionSectionKind.DIRECTORY }.rows.map { it.id })

        // Three quarters of an hour later the live one is stale too: on the next evaluation nothing floats.
        now = 160 * minute
        viewModel.setPinInProgress(false)
        viewModel.setPinInProgress(true)
        val quiet = viewModel.uiState.first {
            it.pinInProgress && it.sections.none { section -> section.kind == SessionSectionKind.IN_PROGRESS }
        }
        assertEquals(listOf(SessionSectionKind.DIRECTORY), quiet.sections.map { it.kind })
    }

    // ------------------------------------------------- directory grouping --

    @Test
    fun `grouped layout is the default with directory sections over the plain body`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(
                summary("app-a", updatedAt = 900, path = "/repo/app"),
                summary("app-b", updatedAt = 500, path = "/repo/app"),
                summary("lib-x", updatedAt = 700, path = "/repo/lib"),
            )
        }
        val (viewModel) = buildViewModel(sessions)

        val state = viewModel.uiState.first { it.rows.size == 3 }
        assertTrue(state.grouped)
        // No pins anywhere: groups order by latest updatedAt — app(900) then lib(700).
        assertEquals(listOf(SessionSectionKind.DIRECTORY, SessionSectionKind.DIRECTORY), state.sections.map { it.kind })
        assertEquals(listOf("repo/app", "repo/lib"), state.sections.map { it.title })
        assertEquals(listOf("app-a", "app-b"), state.sections[0].rows.map { it.id })
        assertEquals(listOf("lib-x"), state.sections[1].rows.map { it.id })
    }

    @Test
    fun `global pins form the top section and local pins stay inside their directory`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(
                summary("global", updatedAt = 100, globalPinned = true, path = "/repo/old"),
                summary("local-pin", updatedAt = 50, pinned = true, path = "/repo/app"),
                summary("app-plain", updatedAt = 800, path = "/repo/app"),
            )
        }
        val (viewModel) = buildViewModel(sessions)

        val state = viewModel.uiState.first { it.rows.size == 3 }
        assertEquals(listOf(SessionSectionKind.PINNED, SessionSectionKind.DIRECTORY), state.sections.map { it.kind })
        assertEquals(listOf("global"), state.sections[0].rows.map { it.id })
        // Local pin leads its directory group despite being the oldest row.
        assertEquals(listOf("local-pin", "app-plain"), state.sections[1].rows.map { it.id })
        assertEquals("repo/app", state.sections[1].title)
    }

    @Test
    fun `pin in progress floats working rows out of directory groups in grouped mode`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(
                summary("think", updatedAt = 700, active = true, thinking = true, path = "/repo/app"),
                summary("quiet", updatedAt = 850, active = true, path = "/repo/lib"),
                summary("gone", updatedAt = 900, path = "/repo/lib"),
            )
        }
        val (viewModel) = buildViewModel(sessions)

        viewModel.setPinInProgress(true)
        val state = viewModel.uiState.first { it.pinInProgress && it.rows.size == 3 }
        assertEquals(
            listOf(SessionSectionKind.IN_PROGRESS, SessionSectionKind.DIRECTORY, SessionSectionKind.ACTION_ONLY),
            state.sections.map { it.kind },
        )
        assertEquals(listOf("think"), state.sections[0].rows.map { it.id })
        // The floated row leaves its group (which had nothing else) — and that
        // directory keeps a rowless header of its own (web `actionOnlyGroups`).
        // Lib keeps both its rows: the connected, quiet one is not in progress.
        assertEquals(listOf("quiet", "gone"), state.sections[1].rows.map { it.id })
        assertEquals("repo/lib", state.sections[1].title)
        assertTrue(state.sections[2].rows.isEmpty())
        assertEquals("repo/app", state.sections[2].displayName)
        assertEquals(state.rows.size, state.sections.sumOf { it.rows.size })
    }

    @Test
    fun `grouping toggle round-trips through display prefs and survives view-model rebuilds`() = runTest {
        val prefs = InMemorySessionDisplayPrefs(initial = SessionDisplayPrefs.DEFAULT_GROUPED)
        val sessions = FakeSessionStore().apply { set(summary("only", updatedAt = 10)) }
        val (first) = buildViewModel(sessions, displayPrefs = prefs)

        assertTrue(first.uiState.first { it.rows.size == 1 }.grouped)
        first.setGrouped(false)
        val flat = first.uiState.first { !it.grouped }
        assertEquals(listOf(SessionSectionKind.RECENT), flat.sections.map { it.kind })
        // The prefs store carries the choice to the next view model.
        assertEquals(false, prefs.grouped.first())
        val (second) = buildViewModel(sessions, displayPrefs = prefs)
        assertFalse(second.uiState.first { it.rows.size == 1 }.grouped)
    }

    @Test
    fun `searching keeps directory groups in relevance order instead of pinned first`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(
                // Title hit scores above a path hit even when much older —
                // so relevance order is the REVERSE of the non-search group
                // comparator (latest-updated first).
                summary("old-title", updatedAt = 100, name = "deploy fix", path = "/a/first"),
                summary("new-path", updatedAt = 900, name = "chore", path = "/z/deploy-work/x"),
                // Global pin stays its own top section even while searching.
                summary("glob", updatedAt = 50, name = "deploy global", globalPinned = true, path = "/g/pin"),
            )
        }
        val (viewModel) = buildViewModel(sessions)

        viewModel.setSearchQuery("deploy")
        val state = viewModel.uiState.first { it.isSearching && it.rows.size == 3 }
        assertEquals(
            listOf(SessionSectionKind.PINNED, SessionSectionKind.DIRECTORY, SessionSectionKind.DIRECTORY),
            state.sections.map { it.kind },
        )
        assertEquals(listOf("glob"), state.sections[0].rows.map { it.id })
        // Relevance wins over recency: the older title hit's group comes first.
        assertEquals(listOf("a/first", "deploy-work/x"), state.sections.drop(1).map { it.title })
        assertEquals(listOf("old-title"), state.sections[1].rows.map { it.id })
        assertEquals(listOf("new-path"), state.sections[2].rows.map { it.id })
    }

    // ---------------------------------------------- group collapse system --

    @Test
    fun `quiet groups default collapsed while active pinned or selected groups stay open`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(
                summary("quiet-a", updatedAt = 900, path = "/repo/quiet"),
                summary("live", updatedAt = 800, active = true, path = "/repo/live"),
                summary("pinned", updatedAt = 700, pinned = true, path = "/repo/pinned"),
                summary("opened", updatedAt = 600, path = "/repo/open"),
            )
        }
        val (viewModel) = buildViewModel(sessions)
        viewModel.uiState.first { it.rows.size == 4 }
        viewModel.onSessionOpened("opened")

        // Gate on the selected group opening so the assertion below cannot
        // race a pre-selection emission.
        val state = viewModel.uiState.first { s ->
            s.sections.any { it.key == "__unknown__::/repo/open" && !it.collapsed }
        }
        val collapsedByKey = state.sections.filter { it.kind == SessionSectionKind.DIRECTORY }.associateBy { it.key }
        // Web `isGroupCollapsed` default: no active, no pinned, not the open
        // session's group → collapsed; every live signal keeps a group open.
        assertEquals(true, collapsedByKey.getValue("__unknown__::/repo/quiet").collapsed)
        assertEquals(false, collapsedByKey.getValue("__unknown__::/repo/live").collapsed)
        assertEquals(false, collapsedByKey.getValue("__unknown__::/repo/pinned").collapsed)
        assertEquals(false, collapsedByKey.getValue("__unknown__::/repo/open").collapsed)
    }

    @Test
    fun `toggleDirectoryGroup flips the section and writes through the prefs store`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        val sessions = FakeSessionStore().apply {
            set(summary("a", updatedAt = 900, path = "/repo/app"), summary("b", updatedAt = 800, path = "/repo/lib"))
        }
        val (viewModel) = buildViewModel(sessions, groupCollapsePrefs = prefs)
        val before = viewModel.uiState.first { it.rows.size == 2 }
        val appKey = before.sections.first { it.title == "repo/app" }.key.orEmpty()
        assertTrue(before.sections.first { it.key == appKey }.collapsed)

        viewModel.toggleDirectoryGroup(appKey)
        val opened = viewModel.uiState.first { it.sections.first { it.key == appKey }.collapsed == false }
        // Rows survive the collapse state change — collapse is render-only.
        assertEquals(2, opened.sections.sumOf { it.rows.size })
        runCurrent() // flush the write-through coroutine before asserting on prefs
        assertEquals(mapOf(appKey to false), prefs.overrides("hub-test").first())

        viewModel.toggleDirectoryGroup(appKey)
        val recollapsed = viewModel.uiState.first { it.sections.first { it.key == appKey }.collapsed }
        runCurrent()
        assertEquals(mapOf(appKey to true), prefs.overrides("hub-test").first())
        assertEquals(2, recollapsed.sections.sumOf { it.rows.size })
    }

    @Test
    fun `searching forces every group open regardless of overrides`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        val sessions = FakeSessionStore().apply {
            set(summary("a", updatedAt = 900, name = "deploy fix", path = "/repo/app"))
        }
        val (viewModel) = buildViewModel(sessions, groupCollapsePrefs = prefs)
        val key = viewModel.uiState.first { it.rows.size == 1 }.sections.single().key.orEmpty()

        // Empty search: the heuristic applies (quiet group folds).
        val idle = viewModel.uiState.first { !it.isSearching }
        assertTrue(idle.sections.single().collapsed)

        // Non-empty search: everything renders open — a folded group would
        // hide the very rows the user is hunting for.
        viewModel.setSearchQuery("deploy")
        val searching = viewModel.uiState.first { it.isSearching }
        assertFalse(searching.sections.single { it.kind == SessionSectionKind.DIRECTORY }.collapsed)
    }

    // ------------------------- P6k: the lenses that force the groups open --

    @Test
    fun `the archived lens opens every group and writes no fold`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        val sessions = FakeSessionStore().apply {
            set(summary("quiet", updatedAt = 900, path = "/repo/quiet"))
        }
        val (viewModel) = buildViewModel(sessions, groupCollapsePrefs = prefs)
        val key = viewModel.uiState.first { it.rows.size == 1 }.sections.single().key.orEmpty()
        assertTrue(viewModel.uiState.value.sections.single().collapsed, "a quiet group folds by default")

        // Archived-only: no row has an active session, so the default fold would
        // hide exactly what the operator asked for (web `listView.status === 'archived'`).
        viewModel.setStatusFilter(SessionListStatus.Archived)
        val archived = viewModel.uiState.first { it.statusFilter == SessionListStatus.Archived }
        assertFalse(archived.sections.single { it.key == key }.collapsed, "the lens opens the group")
        runCurrent()
        assertTrue(prefs.overrides("hub-test").first().isEmpty(), "the lens's expansion is not persisted")

        // A fold under the lens is temporary too: it holds while the lens is on…
        viewModel.toggleDirectoryGroup(key)
        val foldedUnderLens = viewModel.uiState.first { s -> s.sections.single { it.key == key }.collapsed }
        assertTrue(prefs.overrides("hub-test").first().isEmpty(), "a fold under a lens is not written")

        // …and the saved folds are what the list shows again once it is off.
        viewModel.setStatusFilter(SessionListStatus.All)
        val clear = viewModel.uiState.first { it.statusFilter == SessionListStatus.All }
        assertTrue(clear.sections.single { it.key == key }.collapsed, "leaving the lens restores the saved fold")
        runCurrent()
        assertTrue(prefs.overrides("hub-test").first().isEmpty())
        assertTrue(foldedUnderLens.sections.isNotEmpty())
    }

    @Test
    fun `the unread lens opens every group too`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(summary("unread", updatedAt = 900, path = "/repo/quiet").copy(contentRevision = 1))
        }
        val (viewModel) = buildViewModel(sessions)
        val key = viewModel.uiState.first { it.rows.size == 1 }.sections.single().key.orEmpty()
        assertTrue(viewModel.uiState.value.sections.single().collapsed)

        viewModel.setUnreadOnly(true)
        val unread = viewModel.uiState.first { it.unreadOnly }
        assertEquals(listOf("unread"), unread.rows.map { it.id })
        // Unread rows would otherwise fold into a quiet group, hiding the very
        // rows the lens kept (web `listView.unreadOnly`).
        assertFalse(unread.sections.single { it.key == key }.collapsed)

        viewModel.setUnreadOnly(false)
        assertTrue(viewModel.uiState.first { !it.unreadOnly }.sections.single { it.key == key }.collapsed)
    }

    @Test
    fun `a saved fold still holds under a lens`() = runTest {
        // An explicit fold is the operator's own choice; the lens only lifts the
        // inferred fold, as the web's `savedFolds` do.
        val prefs = InMemorySessionGroupCollapsePrefs()
        val sessions = FakeSessionStore().apply {
            set(summary("quiet", updatedAt = 900, path = "/repo/quiet"))
        }
        val (viewModel) = buildViewModel(sessions, groupCollapsePrefs = prefs)
        val key = viewModel.uiState.first { it.rows.size == 1 }.sections.single().key.orEmpty()
        viewModel.toggleDirectoryGroup(key) // opens it, and records that
        runCurrent()
        assertEquals(mapOf(key to false), prefs.overrides("hub-test").first())
        viewModel.toggleDirectoryGroup(key) // folds it again: an explicit, saved fold
        runCurrent()
        assertEquals(mapOf(key to true), prefs.overrides("hub-test").first())

        // A lens that owns the fold opens the group without touching the saved one…
        viewModel.setStatusFilter(SessionListStatus.Archived)
        assertFalse(viewModel.uiState.first { it.statusFilter == SessionListStatus.Archived }.sections.single().collapsed)
        runCurrent()
        assertEquals(mapOf(key to true), prefs.overrides("hub-test").first())

        // …and leaving it restores exactly what the operator had folded.
        viewModel.setStatusFilter(SessionListStatus.All)
        assertTrue(viewModel.uiState.first { it.statusFilter == SessionListStatus.All }.sections.single().collapsed)
        assertEquals(mapOf(key to true), prefs.overrides("hub-test").first())
    }

    // -------------------------------------- P6k: a reopen the hub answers --

    @Test
    fun `a reopen spins its row, sends nothing twice, and clears with the id it started with`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(summary("s1", updatedAt = 900, lifecycleState = "archived"), summary("live", updatedAt = 800, active = true))
            reopenResult = app.hapi.protocol.wire.ReopenSessionResponse(sessionId = "s2", resumed = true)
        }
        val (viewModel) = buildViewModel(sessions)
        viewModel.uiState.first { it.rows.size == 2 }
        val gate = CompletableDeferred<Unit>()
        sessions.reopenGate = gate

        viewModel.reopenSession("s1")
        runCurrent()
        assertTrue(viewModel.uiState.value.rows.first { it.id == "s1" }.reopening, "the row says it is being reopened")

        // The second tap is not a second request: the row is already waiting.
        viewModel.reopenSession("s1")
        runCurrent()
        assertEquals(1, sessions.calls.value.count { it == "reopen:s1" })
        assertTrue(viewModel.uiState.value.rows.first { it.id == "s1" }.reopening)

        // The hub answers with a superseding id; the row's wait ends with the
        // id the reopen was started with, so nothing is left spinning.
        sessions.reopenGate = null
        gate.complete(Unit)
        runCurrent()
        assertTrue(viewModel.uiState.value.rows.none { it.reopening })
        assertEquals("s2" in viewModel.uiState.value.rows.map { it.id }, false, "the list is the store's, not the answer's")

        // And the row can be reopened again once the wait is over.
        sessions.reopenGate = null
        viewModel.reopenSession("s1")
        runCurrent()
        assertEquals(2, sessions.calls.value.count { it == "reopen:s1" })
    }

    @Test
    fun `a reopen clears its wait when the hub refuses`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(summary("s1", updatedAt = 900, lifecycleState = "archived"))
            reopenFailure = app.hapi.data.api.ApiError(status = 409, code = "resume_unavailable", body = "{}", message = "Runner is offline")
        }
        val (viewModel) = buildViewModel(sessions)
        viewModel.uiState.first { it.rows.size == 1 }
        val errors = mutableListOf<SessionListError>()
        val collector = launch { viewModel.errors.collect { errors += it } }

        viewModel.reopenSession("s1")
        runCurrent()
        assertTrue(viewModel.uiState.value.rows.none { it.reopening }, "a failure ends the wait")
        assertTrue(errors.any { it is SessionListError.ReopenFailed && it.sessionId == "s1" })
        collector.cancel()
    }

    @Test
    fun `a reopen in flight opens the row's quiet group, and folds it again on failure`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(summary("s1", updatedAt = 900, path = "/repo/quiet", lifecycleState = "archived"))
        }
        val (viewModel) = buildViewModel(sessions)
        val key = viewModel.uiState.first { it.rows.size == 1 }.sections.single().key.orEmpty()
        assertTrue(viewModel.uiState.value.sections.single().collapsed, "a group of one archived row folds")

        val gate = CompletableDeferred<Unit>()
        sessions.reopenGate = gate
        viewModel.reopenSession("s1")
        runCurrent()
        // Started from anywhere (here: not the row's own menu), the wait must
        // be visible — a folded group would hide the spinner (web
        // `reopeningSessionIds` in `isGroupCollapsed`).
        assertFalse(viewModel.uiState.value.sections.single { it.key == key }.collapsed)
        assertTrue(viewModel.uiState.value.rows.single().reopening)

        sessions.reopenFailure = app.hapi.data.api.ApiError(status = 409, code = "no_machine_online", body = "{}", message = "Machine is offline")
        gate.complete(Unit)
        runCurrent()
        assertTrue(viewModel.uiState.value.sections.single { it.key == key }.collapsed, "the wait is over: the group folds again")
    }

    @Test
    fun `a renamed group says its name and a pinned one floats to the top`() = runTest {
        val prefs = InMemorySessionGroupDisplayPrefs()
        val sessions = FakeSessionStore().apply {
            set(
                summary("a", updatedAt = 900, path = "/repo/alpha"),
                summary("b", updatedAt = 800, path = "/repo/beta"),
            )
        }
        val (viewModel) = buildViewModel(sessions, groupDisplayPrefs = prefs)
        val before = viewModel.uiState.first { it.rows.size == 2 }
        val alphaKey = before.sections.first { it.title == "repo/alpha" }.key.orEmpty()
        val betaKey = before.sections.first { it.title == "repo/beta" }.key.orEmpty()
        // Latest-updated first by default.
        assertEquals(listOf("alpha", "beta"), before.sections.map { it.key?.substringAfterLast('/') })

        // Renamed: the header says the new name at once (written locally, then through the store).
        viewModel.renameDirectoryGroup(alphaKey, "Maru")
        val renamed = viewModel.uiState.first { s -> s.sections.any { it.title == "Maru" } }
        assertEquals("Maru", renamed.sections.first { it.key == alphaKey }.title)
        assertEquals(betaKey, renamed.sections.last().key)
        runCurrent()
        assertEquals(mapOf(alphaKey to "Maru"), prefs.settings("hub-test").first().names)
        assertTrue(renamed.groupPinnedKeys.isEmpty())

        // Pinned: floats above the rest, and the menu can say so.
        viewModel.setDirectoryGroupPinned(betaKey, true)
        val pinned = viewModel.uiState.first { s -> s.groupPinnedKeys.contains(betaKey) }
        assertEquals(betaKey, pinned.sections.first().key)
        runCurrent()
        assertEquals(setOf(betaKey), prefs.settings("hub-test").first().pinned)

        // Cleared: back to the directory's own name, and no longer pinned on top.
        viewModel.renameDirectoryGroup(alphaKey, "  ")
        viewModel.setDirectoryGroupPinned(betaKey, false)
        val cleared = viewModel.uiState.first { s -> s.sections.any { it.title == "repo/alpha" } && s.groupPinnedKeys.isEmpty() }
        assertEquals("repo/alpha", cleared.sections.first { it.key == alphaKey }.title)
        runCurrent()
        assertEquals(GroupDisplaySettings(), prefs.settings("hub-test").first())
    }

    @Test
    fun `collapsed sections keep their rows intact for counts`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(
                summary("a1", updatedAt = 900, path = "/repo/app"),
                summary("a2", updatedAt = 800, path = "/repo/app"),
                summary("a3", updatedAt = 700, path = "/repo/app"),
            )
        }
        val (viewModel) = buildViewModel(sessions)
        val state = viewModel.uiState.first { it.rows.size == 3 }
        val section = state.sections.single { it.kind == SessionSectionKind.DIRECTORY }
        assertTrue(section.collapsed)
        assertEquals(3, section.rows.size)
        // The header count and the flat rows view stay in lockstep.
        assertEquals(state.rows.size, state.sections.sumOf { it.rows.size })
    }

    @Test
    fun `multi machine groups suffix the machine label and single machine stays bare`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(
                summary("one", updatedAt = 900, machineId = "m1", path = "/repo/app"),
                summary("two", updatedAt = 800, machineId = "m2", path = "/repo/app"),
            )
        }
        val machines = FakeMachineStore().apply {
            backing.value = listOf(machine("m1", host = "one.local", displayName = "Devbox"), machine("m2", host = "two.local", displayName = "Laptop"))
        }
        val (viewModel) = buildViewModel(sessions, machines)
        val multi = viewModel.uiState.first { it.rows.size == 2 }
        assertEquals(
            setOf("repo/app · Devbox", "repo/app · Laptop"),
            multi.sections.filter { it.kind == SessionSectionKind.DIRECTORY }.map { it.title }.toSet(),
        )
        // Rows still carry the machine for flat mode; the grouped header owns
        // the disambiguation, so the group rows' meta line is not rendered.
        assertEquals("Devbox", multi.rows.first { it.id == "one" }.machine?.label)

        // Same list collapsed to one machine: the suffix disappears.
        val single = FakeSessionStore().apply { set(summary("one", updatedAt = 900, machineId = "m1", path = "/repo/app")) }
        val (bare) = buildViewModel(single)
        val bareState = bare.uiState.first { it.rows.size == 1 }
        assertEquals("repo/app", bareState.sections.single { it.kind == SessionSectionKind.DIRECTORY }.title)
    }

    // -------------------------------------------------- date-range lens --

    /** Epoch days: 2026-10-05 = 20731 (see SessionDateRangeFilterTest's ladder). */
    private val day = 20_731L
    private val dayMillis get() = day * 86_400_000L

    @Test
    fun `date range scopes rows to the selected activity window and clears back`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("in-range", updatedAt = dayMillis + 3_600_000L),
            summary("day-before", updatedAt = dayMillis - 86_400_000L),
            summary("day-after", updatedAt = dayMillis + 86_400_000L),
        )
        viewModel.uiState.first { it.rows.size == 3 }

        viewModel.setDateRange(day, day)
        val scoped = viewModel.uiState.first { it.rows.size == 1 }
        assertEquals(listOf("in-range"), scoped.rows.map { it.id })
        assertEquals(SessionDateRange(day, day), scoped.dateRange)

        viewModel.clearDateRange()
        val cleared = viewModel.uiState.first { it.dateRange == null }
        assertEquals(3, cleared.rows.size)
    }

    @Test
    fun `setDateRange normalizes reversed picks like the web picker's two clicks`() = runTest {
        val (viewModel, _, _) = buildViewModel()
        viewModel.setDateRange(day + 2, day)
        assertEquals(SessionDateRange(day, day + 2), viewModel.uiState.first { it.dateRange != null }.dateRange)
    }

    @Test
    fun `date range combines with machine filter and machine choices stay unfiltered`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("m1-old", machineId = "m1", updatedAt = 20_000L * 86_400_000L),
            summary("m1-new", machineId = "m1", updatedAt = dayMillis),
            summary("m2-new", machineId = "m2", updatedAt = dayMillis),
        )
        viewModel.uiState.first { it.rows.size == 3 }

        viewModel.setDateRange(day, day)
        viewModel.setMachineFilter("m1")
        val state = viewModel.uiState.first { it.activeMachineFilter == "m1" && it.rows.size == 1 }
        assertEquals(listOf("m1-new"), state.rows.map { it.id })
        // Choices derive from the unfiltered list (web: machineFilters from allSessions).
        assertEquals(listOf("m1", "m2"), state.machineFilters.map { it.id })
        assertEquals(1, state.machineFilters.first { it.id == "m2" }.sessionCount)
    }

    @Test
    fun `activity days derive before date and machine filtering`() = runTest {
        // 2026-10-05T20:00Z = day 20731 in UTC but day 20732 in Shanghai.
        val (viewModel, sessions, _) = buildViewModel(zoneProvider = { ZoneId.of("Asia/Shanghai") })
        sessions.set(
            summary("utc-day", updatedAt = dayMillis),
            summary("shanghai-next-day", updatedAt = 1_791_230_400_000L),
            summary("old", updatedAt = 20_600L * 86_400_000L),
        )
        viewModel.uiState.first { it.rows.size == 3 }

        viewModel.setDateRange(day, day)
        val state = viewModel.uiState.first { it.dateRange != null }
        // Only the UTC-midnight session survives the Shanghai-window filter…
        assertEquals(listOf("utc-day"), state.rows.map { it.id })
        // …but the activity set still marks every pre-filter day (web
        // sessionActivityDates keeps full-activity marking while filtering).
        assertEquals(setOf(20_600L, day, day + 1), state.dateActivityEpochDays)
    }

    // ---------------------------------- slice C: cursor reopen gate ------

    private fun cursorSummary(id: String = "cu-sess", active: Boolean = false): SessionSummary =
        summary(id = id, active = active).copy(
            metadata = SessionSummaryMetadata(
                name = null,
                path = "/repo/app",
                machineId = null,
                summary = null,
                flavor = "cursor",
                worktree = null,
                agentSessionId = "cu-1",
            ),
        )

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `long-press on an applicable cursor row probes and a missing store gates reopen`() = runTest {
        val probeCalls = MutableStateFlow(0)
        val (viewModel, sessions, machines) = buildViewModel(
            cursorProbe = {
                probeCalls.value += 1
                app.hapi.protocol.wire.CursorChatStoreStatus(onDisk = false, store = null)
            },
            nowMs = { testScheduler.currentTime },
        )
        sessions.set(cursorSummary())
        viewModel.uiState.first { it.rows.size == 1 }

        viewModel.beginCursorReopenProbe(sessions.backing.value.first())
        viewModel.cursorReopenGate.first { it.sessionId == "cu-sess" }
        viewModel.cursorReopenGate.first { it.gate.disabledReason == CursorReopenGateReason.Missing }
        assertEquals(1, probeCalls.value)
        assertFalse(viewModel.cursorReopenGate.value.gate.probeUnverified)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `probe errors soft-allow reopen with the unverified hint`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel(
            cursorProbe = { throw RuntimeException("rpc handler missing") },
        )
        sessions.set(cursorSummary())
        viewModel.uiState.first { it.rows.size == 1 }

        viewModel.beginCursorReopenProbe(sessions.backing.value.first())
        viewModel.cursorReopenGate.first { it.gate.probeUnverified }
        assertNull(viewModel.cursorReopenGate.value.gate.disabledReason)
        assertEquals("cu-sess", viewModel.cursorReopenGate.value.sessionId)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `non-applicable rows clear the gate and never probe`() = runTest {
        var probeCalls = 0
        val (viewModel, sessions, machines) = buildViewModel(
            cursorProbe = {
                probeCalls++
                app.hapi.protocol.wire.CursorChatStoreStatus(onDisk = true, store = "acp")
            },
        )
        sessions.set(summary("plain-claude"))
        viewModel.uiState.first { it.rows.size == 1 }

        viewModel.beginCursorReopenProbe(sessions.backing.value.first())
        runCurrent()
        assertNull(viewModel.cursorReopenGate.value.sessionId)
        assertEquals(0, probeCalls)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `a row that activates clears the gate while its sheet is open`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel(
            cursorProbe = { app.hapi.protocol.wire.CursorChatStoreStatus(onDisk = false, store = null) },
            nowMs = { testScheduler.currentTime },
        )
        sessions.set(cursorSummary())
        viewModel.uiState.first { it.rows.size == 1 }
        viewModel.beginCursorReopenProbe(sessions.backing.value.first())
        viewModel.cursorReopenGate.first { it.gate.disabledReason == CursorReopenGateReason.Missing }

        // The session activates (e.g. another client resumed it): applicability
        // is re-derived from the live list, and the gate must open even with
        // the sheet still on screen.
        sessions.set(cursorSummary(active = true))
        viewModel.cursorReopenGate.first { it.gate.disabledReason == null }
        assertEquals("cu-sess", viewModel.cursorReopenGate.value.sessionId)
        assertFalse(viewModel.cursorReopenGate.value.gate.probeUnverified)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `repeated long-presses reuse a fresh probe and re-probe after the staleness window`() = runTest {
        val probeCalls = MutableStateFlow(0)
        val (viewModel, sessions, machines) = buildViewModel(
            cursorProbe = {
                probeCalls.value += 1
                app.hapi.protocol.wire.CursorChatStoreStatus(onDisk = true, store = "legacy")
            },
            nowMs = { testScheduler.currentTime },
        )
        sessions.set(cursorSummary())
        viewModel.uiState.first { it.rows.size == 1 }
        val row = sessions.backing.value.first()

        viewModel.beginCursorReopenProbe(row)
        // The gate's open state is also its initial value (sessionId null);
        // sequence on the probe side effect instead of the gate predicate.
        probeCalls.first { it == 1 }
        assertEquals("cu-sess", viewModel.cursorReopenGate.value.sessionId)

        // Inside the 5s window (web `staleTime: 5_000`): no duplicate probe.
        testScheduler.advanceTimeBy(2_000)
        viewModel.beginCursorReopenProbe(row)
        runCurrent()
        assertEquals(1, probeCalls.value)

        // Past it: the next long-press probes again.
        testScheduler.advanceTimeBy(3_100)
        viewModel.beginCursorReopenProbe(row)
        probeCalls.first { it == 2 }
        // …and the gate stays settled-open through the reload.
        viewModel.cursorReopenGate.first {
            it.sessionId == "cu-sess" && it.gate.disabledReason == null && !it.gate.probeUnverified
        }
    }

    // ----------------------------------- P2 display: active-only lens --

    @Test
    fun `active sessions only hides inactive rows but keeps the selected one`() = runTest {
        val (viewModel, sessions, _) = buildViewModel(showActiveSessionsOnly = MutableStateFlow(true))
        sessions.set(
            summary("live", active = true, updatedAt = dayMillis),
            summary("dead", updatedAt = dayMillis - 86_400_000L),
            summary("selected-dead", updatedAt = dayMillis - 2 * 86_400_000L),
        )
        viewModel.onSessionOpened("selected-dead")

        val state = viewModel.uiState.first { it.rows.isNotEmpty() }
        // Web `filterActiveSessionsOnly`: active rows plus the open session —
        // the lens must never yank the selection out from under the operator.
        assertEquals(setOf("live", "selected-dead"), state.rows.map { it.id }.toSet())
        // The activity marks follow the lensed corpus (web derives
        // `sessionActivityDates` from `allSessions`, post active-only).
        assertEquals(setOf(day, day - 2), state.dateActivityEpochDays)
    }

    @Test
    fun `active sessions only defaults to the full list`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("live", active = true, updatedAt = dayMillis),
            summary("dead", updatedAt = dayMillis - 86_400_000L),
        )
        val state = viewModel.uiState.first { it.rows.size == 2 }
        assertEquals(setOf("live", "dead"), state.rows.map { it.id }.toSet())
        assertEquals(setOf(day, day - 1), state.dateActivityEpochDays)
    }

    @Test
    fun `toggling the active-only lens re-hides and re-shows rows`() = runTest {
        val lens = MutableStateFlow(false)
        val (viewModel, sessions, _) = buildViewModel(showActiveSessionsOnly = lens)
        sessions.set(summary("live", active = true, updatedAt = dayMillis), summary("dead", updatedAt = dayMillis))

        val full = viewModel.uiState.first { it.rows.size == 2 }
        assertEquals(setOf("live", "dead"), full.rows.map { it.id }.toSet())

        lens.value = true
        val activeOnly = viewModel.uiState.first { it.rows.size == 1 }
        assertEquals(listOf("live"), activeOnly.rows.map { it.id })

        lens.value = false
        viewModel.uiState.first { it.rows.size == 2 }
    }

    // ---------------------------------------------------------------- P6h --

    @Test
    fun `machine filters carry the disk load and uptime of the menu detail`() = runTest {
        val (viewModel, sessions, machines) = buildViewModel()
        machines.backing.value = listOf(
            machine(
                "full", "full", "Fullbox",
                health = MachineHealth(
                    collectedAt = 1,
                    cpuCount = 8,
                    load1m = 9.0,
                    cpuPercent = 12.0,
                    memoryPercent = 40.0,
                    uptimeSeconds = 6_840.0,
                    diskTotalBytes = 197.0 * GIB,
                    diskUsedBytes = 163.0 * GIB,
                    diskAvailableBytes = 26.0 * GIB,
                ),
            ),
            // A runner from before the disk read: no disk fields at all, and
            // nothing about the row breaks.
            machine("old", "old", "Oldbox", health = MachineHealth(collectedAt = 1, cpuPercent = 3.0)),
        )
        sessions.set(summary("f1", machineId = "full"), summary("o1", machineId = "old"))
        val filters = viewModel.uiState.first { it.rows.size == 2 }.machineFilters.associateBy { it.id }

        val full = filters.getValue("full").health!!
        assertEquals("CPU 12% · Mem 40%", full.label)
        // 9.0 on 8 cores is over the web's ratio-1 warn line.
        assertEquals("9.0/8", full.loadDetail)
        assertEquals(MachineHealthUi.Tone.WARN, full.tone)
        assertEquals("1h 54m", full.uptimeDetail)
        assertEquals(87, full.disk!!.percent)
        assertEquals(MachineHealthUi.Tone.WARN, full.disk!!.tone)

        val old = filters.getValue("old").health!!
        assertEquals("CPU 3%", old.label)
        assertNull(old.disk)
        assertNull(old.loadDetail)
    }

    @Test
    fun `exclude mode drops the rows a metadata query names and keeps the rest in list order`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("keep-new", updatedAt = 300, name = "Release train"),
            summary("drop", updatedAt = 200, name = "Deploy the deploy"),
            summary("keep-old", updatedAt = 100, name = "Notes"),
        )
        viewModel.uiState.first { it.rows.size == 3 }

        // Default mode: the rows the words name, ranked.
        viewModel.setSearchQuery("deploy")
        val included = viewModel.uiState.first { it.rows.size == 1 }
        assertEquals(listOf("drop"), included.rows.map { it.id })
        assertFalse(included.isExcluding)

        // Exclusion: everything else, in the list's own order — the web builds
        // no relevance index for it, so nothing is re-ranked.
        viewModel.setSearchMatchMode(SessionSearchMatchMode.EXCLUDE)
        val excluded = viewModel.uiState.first { it.rows.size == 2 }
        assertEquals(listOf("keep-new", "keep-old"), excluded.rows.map { it.id })
        assertTrue(excluded.isExcluding)
        assertEquals(SessionSearchMatchMode.EXCLUDE, excluded.searchMatchMode)

        // A blank query excludes nothing, exactly as on web.
        viewModel.setSearchQuery("")
        assertEquals(3, viewModel.uiState.first { it.rows.size == 3 }.rows.size)

        // Back to the default mode: the same words search the old way again.
        viewModel.setSearchQuery("deploy")
        viewModel.setSearchMatchMode(SessionSearchMatchMode.DEFAULT)
        assertEquals(listOf("drop"), viewModel.uiState.first { it.rows.size == 1 }.rows.map { it.id })
    }

    @Test
    fun `exclude mode keeps pinned rows ahead of ordinary ones`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(
            summary("ordinary", updatedAt = 300, name = "Release train"),
            summary("pinned", updatedAt = 100, name = "Release notes", globalPinned = true),
            summary("named", updatedAt = 200, name = "Deploy"),
        )
        viewModel.setSearchQuery("deploy")
        viewModel.setSearchMatchMode(SessionSearchMatchMode.EXCLUDE)
        val excluded = viewModel.uiState.first { it.rows.size == 2 }
        assertEquals(listOf("pinned", "ordinary"), excluded.rows.map { it.id })
        // The exclusion never resurrects what the pinned section already holds:
        // its one row stays the section's, like any other lens leaves it.
        assertEquals(listOf("pinned"), excluded.sections.first { it.kind == SessionSectionKind.PINNED }.rows.map { it.id })
    }

    @Test
    fun `the scratchlist lens reads through loading ready and failed and resets when switched off`() = runTest {
        val gate = CompletableDeferred<Unit>()
        var failing = false
        var calls = 0
        val (viewModel, sessions, _) = buildViewModel(
            fetchScratchlistSessionIds = {
                calls += 1
                gate.await()
                if (failing) error("hub is down") else listOf("s1")
            },
        )
        sessions.set(summary("s1", updatedAt = 10), summary("s2", updatedAt = 5))
        viewModel.uiState.first { it.rows.size == 2 }
        // The lens is off: nothing is read, nothing is said.
        assertEquals(ScratchlistStatus.Idle, viewModel.uiState.value.scratchlistStatus)
        assertEquals(0, calls)

        viewModel.setScratchlistOnly(true)
        runCurrent()
        val loading = viewModel.uiState.first { it.scratchlistOnly && it.scratchlistStatus == ScratchlistStatus.Loading }
        assertEquals(ScratchlistStatus.Loading, loading.scratchlistStatus)
        assertTrue(loading.scratchlistPending)
        assertTrue(loading.rows.isEmpty(), "no rows while the ids are unknown — the web returns none")

        gate.complete(Unit)
        val ready = viewModel.uiState.first { it.scratchlistStatus is ScratchlistStatus.Ready }
        assertEquals(listOf("s1"), ready.rows.map { it.id })
        assertFalse(ready.scratchlistPending)
        assertEquals(setOf("s1"), ready.scratchlistStatus.ids)

        // A failed read: still no rows (nothing may claim "no matches"), and the
        // screen has a retry to offer.
        failing = true
        viewModel.retryScratchlistStatus()
        val failed = viewModel.uiState.first { it.scratchlistStatus == ScratchlistStatus.Failed }
        assertTrue(failed.scratchlistPending)
        assertTrue(failed.rows.isEmpty())
        assertEquals(2, calls)

        // Switching the lens off drops the read, and the list comes back whole.
        failing = false
        viewModel.setScratchlistOnly(false)
        val off = viewModel.uiState.first { !it.scratchlistOnly }
        assertEquals(ScratchlistStatus.Idle, off.scratchlistStatus)
        assertEquals(listOf("s1", "s2"), off.rows.map { it.id })

        // Switching it back on reads again rather than trusting the old answer.
        viewModel.setScratchlistOnly(true)
        runCurrent()
        assertEquals(3, calls)
        assertEquals(ScratchlistStatus.Ready(setOf("s1")), viewModel.uiState.value.scratchlistStatus)
    }

    @Test
    fun `the smooth-indicator switch rides the list state`() = runTest {
        val smooth = MutableStateFlow(true)
        val (viewModel, _, _) = buildViewModel(smoothIndicators = smooth)
        assertTrue(viewModel.uiState.first { true }.smoothIndicators)
        smooth.value = false
        assertFalse(viewModel.uiState.first { !it.smoothIndicators }.smoothIndicators)
    }

    // ------------------------------------------------ P6p: batch + in flight --

    @Test
    fun `a group archive that only partly lands says how many of how many`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1", active = true), summary("s2", active = true), summary("s3", active = true))
        val groupKey = SessionDirectoryGroups.keyOf(summary("s1", active = true))
        viewModel.uiState.first { it.archivableGroupCounts.isNotEmpty() }
        // Two of the three rows the group's Archive all takes the hub refuses.
        sessions.archiveFailIds = setOf("s2", "s3")

        var seen: SessionListError? = null
        val collector = launch { seen = viewModel.errors.first() }
        viewModel.archiveDirectoryGroup(groupKey)
        collector.join()

        // Web `dialog.archiveAll.failed`: one sentence about the batch, not one
        // row's refusal standing in for the rest.
        val error = seen
        assertTrue(error is SessionListError.ArchiveAllFailed)
        assertEquals(2, (error as SessionListError.ArchiveAllFailed).failed)
        assertEquals(3, error.total)
        assertTrue("archive:s1" in sessions.calls.value, "the row that landed was still asked for")
        // Every mark is dropped once the batch settled, so no delete prompt stays held.
        viewModel.archivingSessionIds.first { it.isEmpty() }
    }

    @Test
    fun `a session's archive is in flight until its own answer lands`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))
        val gate = CompletableDeferred<Unit>()
        sessions.archiveGate = gate

        viewModel.archiveSession("s1")
        // The delete prompt of that row reads this before the hub has answered.
        assertEquals(setOf("s1"), viewModel.archivingSessionIds.first { it.isNotEmpty() })

        gate.complete(Unit)
        viewModel.archivingSessionIds.first { it.isEmpty() }
        sessions.archiveGate = null
    }

    @Test
    fun `a refused archive drops the mark with its own answer`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        sessions.set(summary("s1"))
        sessions.archiveFailIds = setOf("s1")

        var seen: SessionListError? = null
        val collector = launch { seen = viewModel.errors.first() }
        viewModel.archiveSession("s1")
        collector.join()

        // The refusal is the answer: it is said, and it drops the mark, so the
        // delete prompt can be confirmed again.
        assertTrue(seen is SessionListError.ArchiveFailed)
        assertTrue("archive:s1" in sessions.calls.value)
        viewModel.archivingSessionIds.first { it.isEmpty() }
    }

    // ------------------------------------------- P6q: the archive in place --

    @Test
    fun `a row whose archive is in flight reads as archived instead of leaving the list`() = runTest {
        val (viewModel, sessions, _) = buildViewModel()
        // Both rows still belong to a CLI (`isLiveLifecycleState`), so both are
        // archivable before the archive leaves.
        sessions.set(
            summary("live", active = true, updatedAt = 900, lifecycleState = "running"),
            summary("gone", active = false, updatedAt = 500, name = "Old chat", lifecycleState = "running"),
        )
        val groupKey = SessionDirectoryGroups.keyOf(summary("live"))
        val before = viewModel.uiState.first { it.rows.size == 2 }
        assertEquals(2, before.archivableGroupCounts[groupKey])

        // What the store writes the moment the archive leaves (`archivedLook`):
        // the row stays, now inactive, `archived` and the most recent by clock.
        sessions.set(
            summary("live", active = true, updatedAt = 900, lifecycleState = "running"),
            summary("gone", active = false, updatedAt = 1_000, name = "Old chat", lifecycleState = "archived"),
        )

        val state = viewModel.uiState.first { state -> state.rows.any { it.id == "gone" && it.summary.metadata?.lifecycleState == "archived" } }
        assertEquals(listOf("live", "gone"), state.rows.map { it.id }, "the row is still there")
        // In its directory group the archived row is last, whatever its time.
        val group = state.sections.first { it.key == groupKey }
        assertEquals(listOf("live", "gone"), group.rows.map { it.id })
        // And it no longer offers the archive: only the live row counts.
        assertEquals(1, state.archivableGroupCounts[groupKey])

        // The Archived lens shows it, the Active lens does not — server truth
        // never needs to remove a row for the filters to agree.
        viewModel.setStatusFilter(SessionListStatus.Archived)
        assertEquals(listOf("gone"), viewModel.uiState.first { rows -> rows.rows.map { it.id } == listOf("gone") }.rows.map { it.id })

        viewModel.setStatusFilter(SessionListStatus.Active)
        assertEquals(listOf("live"), viewModel.uiState.first { rows -> rows.rows.map { it.id } == listOf("live") }.rows.map { it.id })
    }

    // ------------------------------------------------- P6s B: SSE fallback --

    /** How many times the list has asked its store for a REST snapshot (the initial entry read included). */
    private fun FakeSessionStore.refreshes(): Int = calls.value.count { it == "refresh" }

    @Test
    fun `a stream that stays down has the list ask for itself, fast while a session is up to something`() = runTest {
        val connection = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected))
        val (viewModel, sessions) = buildViewModel(connection = connection, nowMs = { testScheduler.currentTime })
        runCurrent()
        sessions.set(summary("s1", active = true))
        viewModel.start()
        runCurrent()
        val entryRead = sessions.refreshes()
        assertEquals(1, entryRead, "the entry reads the list once")

        // The stream drops: nothing is asked while the outage could still be a blink. The stamp is the *engine's*
        // (its own monotonic clock) and only its presence is read: the page takes its own instant from `nowMs`
        // (`outageStartedHereMs`), which is why this value no longer has to be on the scheduler's timeline — see
        // `the fallback's grace is measured on the page's clock, not the engine's`.
        connection.value = ConnectionState(
            ConnectionState.Phase.Backoff,
            outageStartedAtUptimeMs = testScheduler.currentTime,
        )
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_AFTER_MS - 1)
        runCurrent()
        assertEquals(entryRead, sessions.refreshes(), "no ask inside the 30 s grace")

        // Past the grace the list asks by itself, and keeps asking on the fast cadence: a session is active, and a
        // spinner that stale reads as a wrong answer rather than a late one.
        advanceTimeBy(1)
        runCurrent()
        assertEquals(entryRead + 1, sessions.refreshes())
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_ACTIVE_POLL_MS)
        runCurrent()
        assertEquals(entryRead + 2, sessions.refreshes())

        // The stream comes back: the fallback stops there and then.
        connection.value = ConnectionState(ConnectionState.Phase.Connected)
        runCurrent()
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_ACTIVE_POLL_MS * 4)
        runCurrent()
        assertEquals(entryRead + 2, sessions.refreshes(), "a connected stream is the live source; nothing else asks")
    }

    @Test
    fun `the fallback's grace is measured on the page's clock, not the engine's`() = runTest {
        // Two clocks, six orders of magnitude apart, and both of them real: the engine stamps its outage on the
        // monotonic boot uptime (`elapsedRealtime`, a few hundred thousand ms after a boot), while this page draws
        // every age with the hub's epoch (`HubClock`, ~1.76e12). Subtracting one from the other is not a duration —
        // `now - startedAt` came out ~1.76e12 ms, so the grace read as decades past and the fallback asked the hub
        // immediately, inside the 30 s blink it exists to wait out. The page has to stamp the outage on its own
        // clock (2026-12-12 audit, C); the engine's number only says *that* an outage started.
        val bootUptime = 1_234_567L
        val hubEpoch = 1_760_000_000_000L
        val connection = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected))
        val (viewModel, sessions) = buildViewModel(connection = connection, nowMs = { hubEpoch + testScheduler.currentTime })
        runCurrent()
        sessions.set(summary("s1", active = true))
        viewModel.start()
        runCurrent()
        // The page has been up for a while before anything goes wrong: an instant taken at construction, or a
        // comparison between the two origins, is what would make the grace look already spent.
        advanceTimeBy(5_000)
        runCurrent()
        assertEquals(1, sessions.refreshes(), "the entry reads the list once")

        connection.value = ConnectionState(ConnectionState.Phase.Backoff, outageStartedAtUptimeMs = bootUptime)
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_AFTER_MS - 1)
        runCurrent()
        assertEquals(1, sessions.refreshes(), "30 s on the page's clock is the grace, not a difference between two origins")

        advanceTimeBy(1)
        runCurrent()
        assertEquals(2, sessions.refreshes())
    }

    @Test
    fun `a quiet list waits fifteen seconds between asks`() = runTest {
        val connection = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected))
        val (viewModel, sessions) = buildViewModel(connection = connection, nowMs = { testScheduler.currentTime })
        runCurrent()
        sessions.set(summary("s1", active = false))
        viewModel.start()
        runCurrent()
        val entryRead = sessions.refreshes()

        connection.value = ConnectionState(ConnectionState.Phase.Backoff, outageStartedAtUptimeMs = testScheduler.currentTime)
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_AFTER_MS)
        runCurrent()
        assertEquals(entryRead + 1, sessions.refreshes())
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_ACTIVE_POLL_MS)
        runCurrent()
        assertEquals(entryRead + 1, sessions.refreshes(), "an idle list is a freshness floor, not a fast poll")
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_IDLE_POLL_MS - SessionListFallbackPoll.LIST_FALLBACK_ACTIVE_POLL_MS)
        runCurrent()
        assertEquals(entryRead + 2, sessions.refreshes())
    }

    @Test
    fun `nothing polls while the page is behind something else, and coming back reads once`() = runTest {
        val connection = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected))
        val (viewModel, sessions) = buildViewModel(connection = connection, nowMs = { testScheduler.currentTime })
        runCurrent()
        sessions.set(summary("s1", active = true))
        viewModel.start()
        runCurrent()
        val entryRead = sessions.refreshes()

        viewModel.onBackground()
        connection.value = ConnectionState(ConnectionState.Phase.Backoff, outageStartedAtUptimeMs = testScheduler.currentTime)
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_AFTER_MS * 3)
        runCurrent()
        assertEquals(entryRead, sessions.refreshes(), "a page nobody is looking at does not poll")

        // Back in front: one silent catch-up read, and the fallback's grace counts from the wake — the read that just
        // happened is the answer, and the hub is not asked the same question again a moment later.
        viewModel.onForeground()
        runCurrent()
        assertEquals(entryRead + 1, sessions.refreshes())
        assertTrue(viewModel.uiState.value.isRefreshing.not(), "a catch-up is silent: no indicator")
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_AFTER_MS - 1)
        runCurrent()
        assertEquals(entryRead + 1, sessions.refreshes())
        // A stream that is still down is still polled once the grace from the wake is over.
        advanceTimeBy(1)
        runCurrent()
        assertEquals(entryRead + 2, sessions.refreshes())
    }

    @Test
    fun `leaving the page ends its polling`() = runTest {
        val connection = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected))
        val (viewModel, sessions) = buildViewModel(connection = connection, nowMs = { testScheduler.currentTime })
        runCurrent()
        sessions.set(summary("s1", active = true))
        viewModel.start()
        runCurrent()
        connection.value = ConnectionState(ConnectionState.Phase.Backoff, outageStartedAtUptimeMs = testScheduler.currentTime)
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_AFTER_MS)
        runCurrent()
        val afterGrace = sessions.refreshes()
        assertEquals(2, afterGrace)

        viewModel.stop()
        advanceTimeBy(SessionListFallbackPoll.LIST_FALLBACK_ACTIVE_POLL_MS * 4)
        runCurrent()
        assertEquals(afterGrace, sessions.refreshes(), "a screen that is gone has nobody to answer")
    }

    // ------------------- P6x: the section folds are saved per account --

    private fun pinnedSection(state: app.hapi.companion.feature.sessions.SessionListUiState): SessionSectionUi? =
        state.sections.firstOrNull { it.kind == SessionSectionKind.PINNED }

    private fun inProgressSection(state: SessionListUiState): SessionSectionUi? =
        state.sections.firstOrNull { it.kind == SessionSectionKind.IN_PROGRESS }

    @Test
    fun `a section fold is restored from the account's store and written back on a tap`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        prefs.setSectionCollapsed("hub-test", SessionSectionFold.PINNED, true)
        val sessions = FakeSessionStore().apply {
            set(summary("pinned", updatedAt = 900, globalPinned = true, path = "/repo/app"))
        }
        val (viewModel) = buildViewModel(
            sessions,
            groupCollapsePrefs = prefs,
            orderStore = InMemorySessionListOrderStore(),
        )
        // The stored fold comes back as the section's own state — no
        // rememberSaveable, nothing the composition has to remember.
        val restored = viewModel.uiState.first { pinnedSection(it) != null && pinnedSection(it)!!.collapsed }
        assertEquals(1, pinnedSection(restored)!!.rows.size)

        viewModel.setSectionCollapsed(SessionSectionKind.PINNED, false)
        val opened = viewModel.uiState.first { pinnedSection(it)?.collapsed == false }
        assertEquals(1, pinnedSection(opened)!!.rows.size, "the rows are never dropped by a fold")
        runCurrent()
        assertEquals(mapOf("pinned" to false), prefs.sections("hub-test").first())

        viewModel.setSectionCollapsed(SessionSectionKind.PINNED, true)
        viewModel.uiState.first { pinnedSection(it)?.collapsed == true }
        runCurrent()
        assertEquals(mapOf("pinned" to true), prefs.sections("hub-test").first())
    }

    @Test
    fun `the two sections keep their own folds`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        val sessions = FakeSessionStore().apply {
            set(
                summary("pinned", updatedAt = 900, globalPinned = true, path = "/repo/app"),
                summary("working", updatedAt = 800, active = true, thinking = true, path = "/repo/lib"),
            )
        }
        val (viewModel) = buildViewModel(sessions, groupCollapsePrefs = prefs)
        viewModel.setPinInProgress(true)
        viewModel.uiState.first { inProgressSection(it) != null && pinnedSection(it) != null }

        viewModel.setSectionCollapsed(SessionSectionKind.IN_PROGRESS, true)
        val folded = viewModel.uiState.first { inProgressSection(it)?.collapsed == true }
        // The pinned section is a different key: folding one never folds the other.
        assertFalse(pinnedSection(folded)?.collapsed == true)
        runCurrent()
        assertEquals(mapOf("in-progress" to true), prefs.sections("hub-test").first())
    }

    @Test
    fun `any filter forces both sections open and records no tap`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        prefs.setSectionCollapsed("hub-test", SessionSectionFold.PINNED, true)
        prefs.setSectionCollapsed("hub-test", SessionSectionFold.IN_PROGRESS, true)
        val sessions = FakeSessionStore().apply {
            set(
                summary("pinned", updatedAt = 900, globalPinned = true, name = "deploy fix", path = "/repo/app"),
                summary("working", updatedAt = 800, active = true, thinking = true, path = "/repo/lib"),
            )
        }
        val (viewModel) = buildViewModel(sessions, groupCollapsePrefs = prefs)
        viewModel.setPinInProgress(true)
        val folded = viewModel.uiState.first { inProgressSection(it) != null && pinnedSection(it) != null }
        assertTrue(pinnedSection(folded)!!.collapsed, "a stored fold is what the unfiltered list shows")
        assertTrue(inProgressSection(folded)!!.collapsed)

        // A query in either scope is the web's `isFiltering`: nothing folds.
        viewModel.setSearchQuery("deploy")
        val searching = viewModel.uiState.first { it.isFiltering }
        assertFalse(pinnedSection(searching)?.collapsed == true)
        assertFalse(inProgressSection(searching)?.collapsed == true)

        // A tap under the filter is the filter's, not the operator's: it holds
        // nothing down and, above all, writes nothing.
        viewModel.setSectionCollapsed(SessionSectionKind.PINNED, true)
        val stillOpen = viewModel.uiState.first { it.isFiltering }
        assertFalse(pinnedSection(stillOpen)?.collapsed == true)
        runCurrent()
        assertEquals(
            mapOf("pinned" to true, "in-progress" to true),
            prefs.sections("hub-test").first(),
            "a click while filtering is not an opinion",
        )

        // Turning the filter off brings the remembered folds back.
        viewModel.setSearchQuery("")
        val cleared = viewModel.uiState.first { !it.isFiltering }
        assertTrue(pinnedSection(cleared)!!.collapsed)
        assertTrue(inProgressSection(cleared)!!.collapsed)
    }

    @Test
    fun `every filter is isFiltering, not just the search box`() = runTest {
        val sessions = FakeSessionStore().apply {
            set(summary("a", updatedAt = 900, active = true, path = "/repo/quiet"))
        }
        val (viewModel) = buildViewModel(sessions)
        viewModel.uiState.first { it.rows.size == 1 }
        assertFalse(viewModel.uiState.value.isFiltering)

        val lenses: List<Pair<String, suspend () -> Unit>> = listOf(
            "working" to { viewModel.setWorkingOnly(true) },
            "scratchlist" to { viewModel.setScratchlistOnly(true) },
            "active" to { viewModel.setActiveOnly(true) },
            "unread" to { viewModel.setUnreadOnly(true) },
            "status" to { viewModel.setStatusFilter(SessionListStatus.Archived) },
            "range" to { viewModel.setDateRange(0L, 10L) },
        )
        for ((name, lens) in lenses) {
            lens()
            assertTrue(viewModel.uiState.first { it.isFiltering }.isFiltering, "$name is a filter")
            viewModel.resetView()
            assertFalse(viewModel.uiState.first { !it.isFiltering }.isFiltering, "$name resets")
        }
    }

    // --------------- P6x: opening a session unfolds the group it lives in --

    @Test
    fun `opening a session unfolds its group in memory without touching the store`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        val key = "__unknown__::/repo/app"
        prefs.setOverride("hub-test", key, true)
        val sessions = FakeSessionStore().apply {
            set(summary("s1", updatedAt = 900, active = true, path = "/repo/app"))
        }
        val (viewModel) = buildViewModel(sessions, groupCollapsePrefs = prefs)
        val folded = viewModel.uiState.first { s -> s.sections.firstOrNull { it.key == key }?.collapsed == true }
        assertTrue(folded.sections.first { it.key == key }.collapsed)

        // A notification, a deep link, the search results — the list only sees
        // the selection land, and the row must be in sight.
        viewModel.onSessionOpened("s1")
        val opened = viewModel.uiState.first { s -> s.sections.firstOrNull { it.key == key }?.collapsed == false }
        assertFalse(opened.sections.first { it.key == key }.collapsed)
        runCurrent()
        // The operator's own fold is untouched: the auto-expand is not theirs.
        assertEquals(mapOf(key to true), prefs.overrides("hub-test").first())
    }

    @Test
    fun `a row that re-groups without navigation keeps the fold`() = runTest {
        val prefs = InMemorySessionGroupCollapsePrefs()
        val openedKey = "__unknown__::/repo/app"
        val movedKey = "__unknown__::/repo/other"
        prefs.setOverride("hub-test", movedKey, true)
        val sessions = FakeSessionStore().apply {
            set(summary("s1", updatedAt = 900, active = true, path = "/repo/app"))
        }
        val (viewModel) = buildViewModel(sessions, groupCollapsePrefs = prefs)
        viewModel.onSessionOpened("s1")
        viewModel.uiState.first { s -> s.sections.firstOrNull { it.key == openedKey }?.collapsed == false }

        // The same session reappears under another directory (its worktree
        // moved, a resume handed back a new path). The selection did not
        // change, so this is not navigation and the fold stands.
        sessions.set(summary("s1", updatedAt = 901, active = true, path = "/repo/other"))
        val moved = viewModel.uiState.first { s -> s.sections.any { it.key == movedKey } && s.selectedSessionId == "s1" }
        assertTrue(moved.sections.first { it.key == movedKey }.collapsed, "the saved fold outlives the move")
    }
}
