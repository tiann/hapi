package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.NativeIdDedup
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata

/**
 * Sidebar visibility rules — port of `prepareSidebarSessions` and friends from
 * `web/src/components/SessionList.tsx` (session dedup by agent id plus
 * empty-stub hiding). Pure Kotlin so JVM tests cover the semantics without
 * Compose.
 */
object SessionListFilters {

    private const val CLAUDE_SESSION_ID_FIELD = "claudeSessionId"

    /**
     * Dedup key from the hub-resolved identity (`nativeIdDedup`), compared
     * exactly as the hub compares it ([NativeIdDedup.key]). The flattened
     * `agentSessionId` loses which field it came from, so it cannot tell
     * whether a row is eligible; null when the row never collapses.
     */
    fun getSessionDedupKey(session: SessionSummary): String? =
        NativeIdDedup.key(session.metadata?.nativeIdDedup)

    /**
     * Collapse rows that are multiple views of one agent session (resume
     * chains, reopen supersessions). The winner per dedup key: active session
     * (it is the live connection) → selected one → explicit pin → recency,
     * skipping members the sidebar would hide while a visible one remains.
     * Keyless sessions pass through untouched.
     */
    fun deduplicateSessionsByAgentId(
        sessions: List<SessionSummary>,
        selectedSessionId: String? = null,
    ): List<SessionSummary> {
        val byAgentId = LinkedHashMap<String, MutableList<SessionSummary>>()
        val passthrough = mutableListOf<SessionSummary>()
        for (session in sessions) {
            val key = getSessionDedupKey(session)
            if (key == null) {
                passthrough += session
            } else {
                byAgentId.getOrPut(key) { mutableListOf() } += session
            }
        }
        // A preferred inactive row the sidebar would hide as an empty stub must
        // not hide a visible member of its group: the hub keeps both rows, and
        // the list would otherwise show neither.
        val result = mutableListOf<SessionSummary>()
        for (group in byAgentId.values) {
            val sorted = group.sortedWith(winnerOrder(selectedSessionId))
            val winner = sorted.firstOrNull { shouldShowSessionInSidebar(it, selectedSessionId) } ?: sorted.first()
            result += winner
            // The hub does not merge two live Claude sessions. Keep the active
            // loser reachable, including a flavorless row whose resolved id
            // still came from the Claude field.
            // A group that pairs a labeled row with a legacy one holds two live
            // processes the hub keeps apart: keep every live row of such a
            // group reachable.
            val mixesLabeledAndLegacy = sorted.any { NativeIdDedup.isKnownFlavor(it.metadata?.flavor) } &&
                sorted.any { !NativeIdDedup.isKnownFlavor(it.metadata?.flavor) }
            for (duplicate in sorted) {
                if (duplicate === winner) continue
                val liveClaude = duplicate.metadata?.nativeIdDedup?.field == CLAUDE_SESSION_ID_FIELD
                if (duplicate.active && (liveClaude || mixesLabeledAndLegacy)) {
                    result += duplicate
                }
            }
        }
        return passthrough + result
    }

    private fun winnerOrder(selectedSessionId: String?): Comparator<SessionSummary> = compareBy(
        // Active session always wins — it's the live connection.
        { !it.active },
        // Among inactive duplicates, keep the selected one visible.
        { it.id != selectedSessionId },
        // Preserve an explicit pin when otherwise choosing by recency.
        { it.globalPinned != true },
        { it.pinned != true },
        { -it.updatedAt },
    )

    /**
     * An inactive, conversation-less session with no title signal and no agent
     * id — the auto-created "New session" stub the sidebar hides.
     */
    fun isSidebarEmptySessionStub(session: SessionSummary): Boolean {
        if (session.active || session.hasConversationContent) return false
        val meta = session.metadata ?: return true
        if (!meta.agentSessionId.isNullOrBlank()) return false
        if (hasSessionTitleSignal(meta)) return false
        return true
    }

    private fun hasSessionTitleSignal(meta: SessionSummaryMetadata): Boolean {
        if (!meta.name.isNullOrBlank()) return true
        if (!meta.summary?.text.isNullOrBlank()) return true
        return false
    }

    fun shouldShowSessionInSidebar(session: SessionSummary, selectedSessionId: String? = null): Boolean {
        if (session.id == selectedSessionId) return true
        if (session.active || session.pinned == true || session.globalPinned == true) return true
        return !isSidebarEmptySessionStub(session)
    }

    /** Dedup first, then hide empty stubs — the web sidebar's list body. */
    fun prepareSidebarSessions(
        sessions: List<SessionSummary>,
        selectedSessionId: String? = null,
    ): List<SessionSummary> =
        deduplicateSessionsByAgentId(sessions, selectedSessionId)
            .filter { shouldShowSessionInSidebar(it, selectedSessionId) }
}
