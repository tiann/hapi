package app.hapi.companion.feature.sessions

import app.hapi.data.store.LastSeenState
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.SessionListRefreshState
import app.hapi.protocol.wire.SessionReadState
import app.hapi.protocol.wire.NativeIdDedup
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.test.runTest

class SessionBadgeCounterTest {
    @Test
    fun `only actionable canonical sessions contribute and the shared mark all set clears them`() = runTest {
        val stub = row("stub", visible = false).copy(readState = SessionReadState(manualUnread = true))
        val pinnedStub = stub.copy(id = "pinned-stub", pinned = true)
        val oldView = row("old-duplicate", agentId = "agent")
        val liveView = row("live", active = true, agentId = "agent")
        val alreadyRead = row("read").copy(readState = SessionReadState(readRevision = 10))
        val manual = row("manual").copy(readState = SessionReadState(readRevision = 10, manualUnread = true, version = 2))
        val rows = listOf(stub, pinnedStub, oldView, liveView, alreadyRead, manual, liveView, row(""))
        val store = LastSeenStore(backgroundScope)
        val eligible = SessionBadgeCounter.eligibleSessions(rows)
        assertEquals(setOf("live", "read", "manual"), eligible.map { it.id }.toSet())
        assertEquals(2, SessionBadgeCounter.count(rows, store.state.value))
        store.markAllSeen(eligible)
        assertEquals(0, SessionBadgeCounter.count(rows, store.state.value))
    }

    @Test
    fun `badge stays during loading or a failed refresh and clears immediately when disabled or unpaired`() {
        for (refresh in listOf(SessionListRefreshState.NOT_LOADED, SessionListRefreshState.REFRESHING, SessionListRefreshState.FAILED)) {
            assertEquals(SessionBadgeUpdate.Hold, SessionBadgeCounter.update(true, true, refresh, emptyList(), LastSeenState()))
            assertEquals(SessionBadgeUpdate.Clear, SessionBadgeCounter.update(false, true, refresh, listOf(row("unread")), LastSeenState()))
            assertEquals(SessionBadgeUpdate.Clear, SessionBadgeCounter.update(true, false, refresh, listOf(row("unread")), LastSeenState()))
        }
        assertEquals(SessionBadgeUpdate.Count(1), SessionBadgeCounter.update(true, true, SessionListRefreshState.READY, listOf(row("unread")), LastSeenState()))
        assertEquals(SessionBadgeUpdate.Clear, SessionBadgeCounter.update(true, true, SessionListRefreshState.READY, emptyList(), LastSeenState()))
    }

    private fun row(id: String, active: Boolean = false, agentId: String? = null, visible: Boolean = true) = SessionSummary(
        id = id, active = active, updatedAt = 10, contentRevision = 10, hasConversationContent = visible,
        metadata = agentId?.let {
            SessionSummaryMetadata(
                path = "/workspace",
                flavor = "claude",
                agentSessionId = it,
                nativeIdDedup = NativeIdDedup.resolve(
                    SessionMetadata(path = "/workspace", host = "h", flavor = "claude", machineId = "m1").copy(claudeSessionId = it),
                ),
            )
        },
    )
}
