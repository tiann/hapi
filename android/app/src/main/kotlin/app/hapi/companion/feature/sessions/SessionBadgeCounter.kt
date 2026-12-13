package app.hapi.companion.feature.sessions

import app.hapi.data.store.LastSeenState
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.SessionListRefreshState
import app.hapi.protocol.wire.SessionSummary

internal sealed interface SessionBadgeUpdate {
    data object Hold : SessionBadgeUpdate
    data object Clear : SessionBadgeUpdate
    data class Count(val value: Int) : SessionBadgeUpdate
}

/** Shared eligibility for the app icon and the list's Mark all as read action. */
internal object SessionBadgeCounter {
    fun eligibleSessions(sessions: List<SessionSummary>): List<SessionSummary> =
        SessionListFilters.prepareSidebarSessions(sessions)
            .filter { it.id.isNotBlank() && !SessionListFilters.isSidebarEmptySessionStub(it) }
            .distinctBy { it.id }

    fun count(sessions: List<SessionSummary>, lastSeen: LastSeenState): Int =
        eligibleSessions(sessions).count { LastSeenStore.isUnread(it, lastSeen) }

    fun update(
        enabled: Boolean,
        hasActiveHub: Boolean,
        refresh: SessionListRefreshState,
        sessions: List<SessionSummary>,
        lastSeen: LastSeenState,
    ): SessionBadgeUpdate = when {
        !enabled || !hasActiveHub -> SessionBadgeUpdate.Clear
        refresh != SessionListRefreshState.READY -> SessionBadgeUpdate.Hold
        else -> count(sessions, lastSeen).let { if (it > 0) SessionBadgeUpdate.Count(it) else SessionBadgeUpdate.Clear }
    }
}
