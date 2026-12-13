package app.hapi.companion.feature.sessions

import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.GithubPrExternalRef
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SyncEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest

private class FakeGroupSessionListStore(initial: List<SessionSummary>) : SessionListStore {
    override val sessions: StateFlow<List<SessionSummary>> = MutableStateFlow(initial)
    val archivedIds = mutableListOf<String>()

    override suspend fun refresh() = Unit
    override fun scheduleRefresh() = Unit
    override suspend fun fullResync() = Unit
    override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) = Unit
    override suspend fun setPinMode(sessionId: String, mode: String) = Unit
    override suspend fun renameSession(sessionId: String, name: String) = Unit
    override suspend fun updateSessionSummary(sessionId: String, text: String) = Unit
    override suspend fun suggestSessionTitle(sessionId: String): String = ""
    override suspend fun titleSuggestionAvailable(): Boolean = false
    override suspend fun upsertExternalRef(sessionId: String, ref: GithubPrExternalRef) = Unit
    override suspend fun removePrimaryExternalRef(sessionId: String) = Unit
    override suspend fun archiveSession(sessionId: String) {
        archivedIds += sessionId
    }
    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) = Unit
    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse = ReopenSessionResponse(sessionId = sessionId, resumed = true)
}

private class FakeGroupMachineListStore : MachineListStore {
    override val machines: StateFlow<List<Machine>> = MutableStateFlow(
        listOf(
            Machine(
                id = "m1",
                namespace = "default",
                seq = 1,
                createdAt = 1,
                updatedAt = 1,
                active = true,
                activeAt = 1,
                metadata = MachineMetadata(host = "box", platform = "linux", happyCliVersion = "1.0.0"),
                metadataVersion = 1,
                runnerState = null,
                runnerStateVersion = 1,
            ),
        ),
    )

    override suspend fun refresh() = Unit
    override fun scheduleRefresh() = Unit
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) = Unit
}

class SessionListGroupArchiveAndFilterTest {

    private fun s(id: String, active: Boolean, thinking: Boolean, updatedAt: Long, path: String) = SessionSummary(
        id = id,
        createdAt = 1,
        updatedAt = updatedAt,
        active = active,
        thinking = thinking,
        activeAt = 1,
        hasConversationContent = true,
        metadata = SessionSummaryMetadata(machineId = "m1", path = path),
        metadataVersion = 1,
        agentStateVersion = 1,
        todosUpdatedAt = 0,
    )

    @Test
    fun `workingOnly scratchlistOnly and archiveDirectoryGroup behave like web`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val list = listOf(
            s("s1", active = true, thinking = true, updatedAt = 300, path = "/repo"),
            s("s2", active = true, thinking = false, updatedAt = 200, path = "/repo"),
            s("s3", active = false, thinking = false, updatedAt = 100, path = "/other"),
        )
        val store = FakeGroupSessionListStore(list)
        val vm = SessionListViewModel(
            sessionStore = store,
            machineStore = FakeGroupMachineListStore(),
            lastSeenStore = LastSeenStore(backgroundScope),
            scope = backgroundScope,
            hubKey = "h1",
            orderStore = InMemorySessionListOrderStore(),
            fetchScratchlistSessionIds = { listOf("s2") },
        )

        assertEquals(3, vm.uiState.value.rows.size)
        val groupKey = SessionDirectoryGroups.keyOf(list.first())
        assertEquals(2, vm.uiState.value.archivableGroupCounts[groupKey])

        vm.setWorkingOnly(true)
        assertEquals(listOf("s1"), vm.uiState.value.rows.map { it.id })

        vm.setWorkingOnly(false)
        vm.setScratchlistOnly(true)
        assertEquals(listOf("s2"), vm.uiState.value.rows.map { it.id })

        vm.resetView()
        assertEquals(3, vm.uiState.value.rows.size)
        assertFalse(vm.uiState.value.hasActiveFilters)

        vm.archiveDirectoryGroup(groupKey)
        assertEquals(listOf("s1", "s2"), store.archivedIds.sorted())
        Unit
    }
}
