@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.sessions

import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionSummary
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * The two persisted view filters (web `hapi-session-list-status` /
 * `hapi-session-list-unread-only`): a store that reports them seeds the
 * ViewModel, local writes persist, and a fresh ViewModel restores them —
 * the web's cross-tab `useSyncExternalStore` twin, minus the tabs.
 */
class SessionListFilterPersistenceTest {

    private class RecordingOrderStore : SessionListOrderStore {
        override val order = MutableStateFlow(SessionListOrder.Default)
        override suspend fun setSort(sort: app.hapi.protocol.wire.SessionListSort) = Unit
        override suspend fun setActiveFirst(enabled: Boolean) = Unit

        val statusFlow = MutableStateFlow<SessionListStatus?>(null)
        val unreadFlow = MutableStateFlow<Boolean?>(null)
        val statusWrites = mutableListOf<SessionListStatus?>()
        val unreadWrites = mutableListOf<Boolean>()

        override val status get() = statusFlow
        override val unreadOnly get() = unreadFlow
        override suspend fun setStatus(status: SessionListStatus?) {
            statusWrites += status
            statusFlow.value = status
        }

        override suspend fun setUnreadOnly(enabled: Boolean) {
            unreadWrites += enabled
            unreadFlow.value = enabled
        }

        val machineFlow = MutableStateFlow<String?>(null)
        val machineWrites = mutableListOf<String?>()

        override val machineFilter get() = machineFlow
        override suspend fun setMachineFilter(machineId: String?) {
            machineWrites += machineId
            machineFlow.value = machineId
        }
    }

    private class BareSessionStore : SessionListStore {
        override val sessions = MutableStateFlow<List<SessionSummary>>(emptyList())
        override suspend fun refresh() = Unit
        override fun scheduleRefresh() = Unit
        override suspend fun fullResync() = Unit
        override fun applySessionEvent(scope: app.hapi.data.sse.SseSubscriptionKey, event: app.hapi.protocol.wire.SyncEvent) = Unit
        override suspend fun setPinMode(sessionId: String, mode: String) = Unit
        override suspend fun archiveSession(sessionId: String) = Unit
        override suspend fun renameSession(sessionId: String, name: String) = Unit
        override suspend fun updateSessionSummary(sessionId: String, text: String) = Unit
        override suspend fun suggestSessionTitle(sessionId: String): String = ""
        override suspend fun titleSuggestionAvailable(): Boolean = false
        override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) = Unit
        override suspend fun reopenSession(sessionId: String): app.hapi.protocol.wire.ReopenSessionResponse =
            app.hapi.protocol.wire.ReopenSessionResponse(sessionId = sessionId, resumed = true)
    }

    private class BareMachineStore : MachineListStore {
        override val machines = MutableStateFlow<List<Machine>>(emptyList())
        override suspend fun refresh() = Unit
        override fun scheduleRefresh() = Unit
        override fun applyMachineEvent(event: app.hapi.protocol.wire.SyncEvent.MachineUpdated) = Unit
    }

    private fun TestScope.buildViewModel(
        orderStore: SessionListOrderStore,
        sessions: BareSessionStore = BareSessionStore(),
    ): SessionListViewModel =
        SessionListViewModel(
            sessionStore = sessions,
            machineStore = BareMachineStore(),
            lastSeenStore = LastSeenStore(backgroundScope),
            scope = backgroundScope,
            hubKey = "hub-test",
            orderStore = orderStore,
        )

    /** A row of [machineId], quiet and with a conversation, so the list keeps it. */
    private fun session(id: String, machineId: String?, updatedAt: Long = 0): SessionSummary = SessionSummary(
        id = id,
        active = false,
        thinking = false,
        activeAt = 0,
        updatedAt = updatedAt,
        hasConversationContent = true,
        pinned = null,
        globalPinned = null,
        backgroundTaskCount = 0,
        pendingRequestsCount = 0,
        metadata = app.hapi.protocol.wire.SessionSummaryMetadata(
            name = id,
            path = "/repo/$id",
            machineId = machineId,
            flavor = "claude",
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

    @Test
    fun `stored filters seed the view model`() = runTest {
        val store = RecordingOrderStore().apply {
            statusFlow.value = SessionListStatus.Archived
            unreadFlow.value = true
        }
        val viewModel = buildViewModel(store)
        runCurrent()

        assertEquals(SessionListStatus.Archived, viewModel.uiState.value.statusFilter)
        assertEquals(true, viewModel.uiState.value.unreadOnly)
    }

    @Test
    fun `local filter writes persist through the store`() = runTest {
        val store = RecordingOrderStore()
        val viewModel = buildViewModel(store)
        runCurrent()

        viewModel.setStatusFilter(SessionListStatus.Active)
        viewModel.setUnreadOnly(true)
        runCurrent()

        assertEquals(listOf<SessionListStatus?>(SessionListStatus.Active), store.statusWrites)
        assertEquals(listOf(true), store.unreadWrites)
        assertEquals(SessionListStatus.Active, viewModel.uiState.value.statusFilter)
        assertEquals(true, viewModel.uiState.value.unreadOnly)
    }

    @Test
    fun `reset to default persists the reset`() = runTest {
        val store = RecordingOrderStore().apply {
            statusFlow.value = SessionListStatus.Archived
            unreadFlow.value = true
        }
        val viewModel = buildViewModel(store)
        runCurrent()
        assertEquals(SessionListStatus.Archived, viewModel.uiState.value.statusFilter)

        viewModel.resetView()
        runCurrent()

        assertEquals(listOf<SessionListStatus?>(null), store.statusWrites)
        assertEquals(listOf(false), store.unreadWrites)
        assertEquals(SessionListStatus.All, viewModel.uiState.value.statusFilter)
        assertEquals(false, viewModel.uiState.value.unreadOnly)
        // Absent status key again; the unread-only default is written as false
        // (the real prefs store maps that to an absent key).
        assertNull(store.statusFlow.value)
        assertEquals(false, store.unreadFlow.value)
    }

    @Test
    fun `replacement with default filters updates an already open view model`() = runTest {
        val store = RecordingOrderStore().apply {
            statusFlow.value = SessionListStatus.Archived
            unreadFlow.value = true
        }
        val viewModel = buildViewModel(store)
        runCurrent()
        assertEquals(SessionListStatus.Archived, viewModel.uiState.value.statusFilter)
        assertEquals(true, viewModel.uiState.value.unreadOnly)

        // Real DataStore emits these values when a backup removes the stored keys.
        store.statusFlow.value = SessionListStatus.All
        store.unreadFlow.value = false
        runCurrent()
        assertEquals(SessionListStatus.All, viewModel.uiState.value.statusFilter)
        assertEquals(false, viewModel.uiState.value.unreadOnly)
    }

    // ------------------------------------- machine pick (P6k, web
    // `hapi-session-list-machine-filter`): restored on launch, and a machine
    // that no longer answers falls back to All for good.

    @Test
    fun `a stored machine pick narrows the first list a fresh view model builds`() = runTest {
        val store = RecordingOrderStore().apply { machineFlow.value = "m2" }
        val sessions = BareSessionStore().apply {
            sessions.value = listOf(session("a", "m1", 2_000), session("b", "m2", 1_000))
        }
        // Before the first list is drawn the pick is already the one the store holds.
        val viewModel = buildViewModel(store, sessions)
        runCurrent()
        assertEquals("m2", viewModel.uiState.value.activeMachineFilter)

        // And the chips are derived from every session, so the other machine is still offered.
        val state = viewModel.uiState.first { it.rows.isNotEmpty() }
        assertEquals(listOf("b"), state.rows.map { it.id })
        assertEquals(setOf("m1", "m2"), state.machineFilters.map { it.id }.toSet())
        assertTrue(state.hasActiveFilters)
    }

    @Test
    fun `a stale machine pick falls back to All and is cleared in the store`() = runTest {
        val store = RecordingOrderStore().apply { machineFlow.value = "gone" }
        val sessions = BareSessionStore().apply {
            sessions.value = listOf(session("a", "m1", 2_000), session("b", "m2", 1_000))
        }
        val viewModel = buildViewModel(store, sessions)
        runCurrent()

        // The list is All: a pick nothing answers is not a filter.
        assertEquals(null, viewModel.uiState.value.activeMachineFilter)
        assertEquals(listOf("a", "b"), viewModel.uiState.value.rows.map { it.id })
        // Nothing is written back as a filter, and the stale key is gone — the
        // next launch starts at All instead of trying the same dead id again.
        assertTrue(null in store.machineWrites, "the stale pick is cleared through the store")
        assertNull(store.machineFlow.value)
    }

    @Test
    fun `a pick with a single machine in the list is All`() = runTest {
        val store = RecordingOrderStore().apply { machineFlow.value = "m1" }
        val sessions = BareSessionStore().apply { sessions.value = listOf(session("a", "m1")) }
        val viewModel = buildViewModel(store, sessions)
        runCurrent()

        // One machine is no choice at all (web `showMachineFilterBar` needs two).
        assertEquals(null, viewModel.uiState.value.activeMachineFilter)
        assertNull(store.machineFlow.value, "the pick is dropped rather than kept for a later list")
    }

    @Test
    fun `an empty snapshot is not a reason to drop the restored pick`() = runTest {
        val store = RecordingOrderStore().apply { machineFlow.value = "m2" }
        val sessions = BareSessionStore()
        val viewModel = buildViewModel(store, sessions)
        runCurrent()
        // The list has not arrived: nothing is decided about the pick yet.
        assertTrue(store.machineWrites.isEmpty(), "an empty list says nothing about the machine")

        sessions.sessions.value = listOf(session("a", "m1", 2_000), session("b", "m2", 1_000))
        runCurrent()
        assertEquals("m2", viewModel.uiState.value.activeMachineFilter)
        assertEquals(listOf("b"), viewModel.uiState.value.rows.map { it.id })
    }

    @Test
    fun `a fresh view model restores the machine pick the previous one made`() = runTest {
        val store = RecordingOrderStore()
        val sessions = BareSessionStore().apply {
            sessions.value = listOf(session("a", "m1", 2_000), session("b", "m2", 1_000))
        }
        val first = buildViewModel(store, sessions)
        runCurrent()
        first.setMachineFilter("m2")
        runCurrent()
        assertEquals(listOf<String?>("m2"), store.machineWrites)

        val second = buildViewModel(store, sessions)
        runCurrent()
        assertEquals("m2", second.uiState.value.activeMachineFilter)
        assertEquals(listOf("b"), second.uiState.value.rows.map { it.id })

        // Clearing the filters clears the pick too — the chips' "Clear" means every lens.
        second.clearFilters()
        runCurrent()
        assertNull(store.machineFlow.value)
        assertEquals(null, second.uiState.value.activeMachineFilter)
    }

    @Test
    fun `an in-memory order store keeps filters available without DataStore`() = runTest {
        val viewModel = buildViewModel(InMemorySessionListOrderStore())
        runCurrent()

        // In-memory default; no persistent writes.
        assertEquals(SessionListStatus.All, viewModel.uiState.value.statusFilter)
        assertEquals(false, viewModel.uiState.value.unreadOnly)

        viewModel.setStatusFilter(SessionListStatus.Archived)
        runCurrent()
        assertEquals(SessionListStatus.Archived, viewModel.uiState.value.statusFilter)
    }

    @Test
    fun `a fresh view model restores what the previous one persisted`() = runTest {
        val store = RecordingOrderStore()
        val first = buildViewModel(store)
        runCurrent()
        first.setStatusFilter(SessionListStatus.Archived)
        first.setUnreadOnly(true)
        runCurrent()

        // A new ViewModel (process death / fresh holder) reads the store.
        val second = buildViewModel(store)
        runCurrent()
        assertEquals(SessionListStatus.Archived, second.uiState.value.statusFilter)
        assertEquals(true, second.uiState.value.unreadOnly)
        assertTrue(store.statusWrites.isNotEmpty())
    }
}
