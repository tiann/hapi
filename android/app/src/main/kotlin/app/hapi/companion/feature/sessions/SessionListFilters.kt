package app.hapi.companion.feature.sessions

import app.hapi.data.store.LastSeenState
import app.hapi.data.store.LastSeenStore
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata

/**
 * How the metadata search treats a row its words match (web
 * `SessionSearchMode`, `SessionList.tsx:231`): keep the matching rows
 * ([DEFAULT]) or every row but those ([EXCLUDE]). Orthogonal to the scope of
 * the search box — the content scope's rows come from the hub, so the web
 * hides this control there and so does Android.
 */
enum class SessionSearchMatchMode { DEFAULT, EXCLUDE }

/**
 * Sidebar visibility rules — port of `prepareSidebarSessions` and friends from
 * `web/src/components/SessionList.tsx` (session dedup by agent id plus
 * empty-stub hiding). Pure Kotlin so JVM tests cover the semantics without
 * Compose.
 */
object SessionListFilters {

    /**
     * Web `sessionMatchesSearchMode` (`SessionList.tsx:948`): a blank query
     * matches everything either way, and [SessionSearchMatchMode.EXCLUDE] is
     * simply the negation of the metadata match. No ranking is implied — the
     * web's relevance index exists only for the default mode, so exclusion
     * keeps the list's own order.
     */
    fun sessionMatchesSearchMode(
        session: SessionSummary,
        query: String,
        machineLabel: String,
        mode: SessionSearchMatchMode = SessionSearchMatchMode.DEFAULT,
    ): Boolean {
        if (query.isEmpty()) return true
        val matches = SessionListSearch.sessionMatchesQuery(session, query, machineLabel)
        return if (mode == SessionSearchMatchMode.EXCLUDE) !matches else matches
    }

    /**
     * Flavors whose `agentSessionId` is a name in *one machine's* local store
     * (web `MACHINE_LOCAL_AGENT_FLAVORS`): the same id on two machines is two
     * sessions, not one seen twice.
     */
    val MACHINE_LOCAL_AGENT_FLAVORS: Set<String> = setOf("codex", "claude", "pi", "opencode")

    /**
     * Dedup identity: `flavor:agentSessionId`, or null when the session has no
     * agent id. Scoped by flavor — `agentSessionId` is flattened from native
     * ids and can retain a stale cross-flavor value
     * (`codexSessionId ?? claudeSessionId ?? …`), and scoped by machine for the
     * flavors whose ids are local to one machine ([MACHINE_LOCAL_AGENT_FLAVORS]):
     * `codex:m-1:thread-1` is not `codex:m-2:thread-1`, because the hub keeps
     * sessions recorded on different machines apart — hiding one behind the
     * other would make an imported session look deleted (web, same key).
     */
    fun getSessionDedupKey(session: SessionSummary): String? {
        val agentId = session.metadata?.agentSessionId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val flavor = session.metadata?.flavor?.takeIf { it.isNotEmpty() } ?: "unknown"
        val machineId = session.metadata?.machineId
            ?.takeIf { it.isNotEmpty() && flavor in MACHINE_LOCAL_AGENT_FLAVORS }
        return if (machineId != null) "$flavor:$machineId:$agentId" else "$flavor:$agentId"
    }

    /**
     * Collapse rows that are multiple views of one agent session (resume
     * chains, reopen supersessions). The winner per dedup key: active session
     * (it is the live connection) → selected one → explicit pin → recency.
     * Keyless sessions pass through untouched.
     *
     * Losing views are dropped — except the ones the operator could not reach
     * anywhere else: a row whose attached job is still reporting keeps its
     * meter on the list even when a jobless duplicate wins (that work outlives
     * the session, #1404), and a second *active* Claude row is a real process
     * the hub will not merge (hiding it would leave no way to reach or stop it).
     * A meter on an archived session does not count: it must not pull a
     * conversation the operator put away back among the ones in use.
     * [nowMs] is the list's clock — the heartbeat is judged against it.
     */
    fun deduplicateSessionsByAgentId(
        sessions: List<SessionSummary>,
        selectedSessionId: String? = null,
        nowMs: Long = System.currentTimeMillis(),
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
        val result = passthrough
        for (group in byAgentId.values) {
            val ordered = group.sortedWith(winnerOrder(selectedSessionId))
            result += ordered.first()
            for (duplicate in ordered.drop(1)) {
                if (keepsDuplicateRow(duplicate, nowMs)) result += duplicate
            }
        }
        return result
    }

    /** `hasRunningAttachedJob(duplicate) || (duplicate.active && flavor === 'claude')`, read live (see [deduplicateSessionsByAgentId]). */
    private fun keepsDuplicateRow(duplicate: SessionSummary, nowMs: Long): Boolean =
        SessionBuckets.hasLiveUnarchivedJob(duplicate, nowMs) ||
            (duplicate.active && duplicate.metadata?.flavor == "claude")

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
        // Web `hasSessionTitleSignal` reads the prompt title too: a session named
        // only by its first prompt is not the auto-created "New session" stub.
        if (!meta.promptTitle.isNullOrBlank()) return true
        return false
    }

    /**
     * A row the list must show, whatever the stub test says: the open session,
     * a connected one, an explicit pin — and one carrying work that outlives
     * the agent. That last one has to be decided before the stub test: a job
     * can register before `agentSessionId` / name / summary land, and an idle
     * agent's meter still belongs on the list. [nowMs] is the list's clock.
     */
    fun shouldShowSessionInSidebar(
        session: SessionSummary,
        selectedSessionId: String? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        if (session.id == selectedSessionId) return true
        if (session.active || session.pinned == true || session.globalPinned == true) return true
        if (SessionBuckets.hasLiveUnarchivedJob(session, nowMs)) return true
        return !isSidebarEmptySessionStub(session)
    }

    /** Dedup first, then hide empty stubs — the web sidebar's list body. */
    fun prepareSidebarSessions(
        sessions: List<SessionSummary>,
        selectedSessionId: String? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): List<SessionSummary> =
        deduplicateSessionsByAgentId(sessions, selectedSessionId, nowMs)
            .filter { shouldShowSessionInSidebar(it, selectedSessionId, nowMs) }

    /**
     * Active-only lens (`filterActiveSessionsOnly`): hide inactive sessions;
     * the open session stays visible. Applied to the prepared list BEFORE
     * search, like the reference — the search box narrows further and never
     * resurrects a hidden row.
     *
     * Work that outlives the agent keeps its row here too (web
     * `hasUnarchivedJob`): an idle session driving a job is the headline case
     * for session jobs, and a lens called "active" that hid it would answer the
     * wrong question. Archived rows stay out — a leftover meter is not a reason
     * to pull a closed conversation back. [nowMs] is the list's clock.
     */
    fun filterActiveSessionsOnly(
        sessions: List<SessionSummary>,
        selectedSessionId: String?,
        nowMs: Long = System.currentTimeMillis(),
    ): List<SessionSummary> = sessions.filter { session ->
        session.active || session.id == selectedSessionId || SessionBuckets.hasLiveUnarchivedJob(session, nowMs)
    }

    /**
     * "Working only" lens (web `filterWorkingSessionsOnly`, #2002): keep the
     * sessions whose agent is mid-turn or driving a background task — the same
     * predicate the in-progress "working" bucket floats by
     * ([SessionBuckets.hasAgentForegroundWork]), not raw `thinking`. Reading the
     * raw flag kept a session that is waiting on the operator (a permission ask
     * sets `thinking` with `pendingRequestsCount > 0`) in a lens called
     * "working", and hid an active one that is only driving a background task.
     * The open session stays visible, like every other transient lens: changing
     * the lens never removes the conversation on screen.
     */
    fun filterWorkingSessionsOnly(
        sessions: List<SessionSummary>,
        selectedSessionId: String?,
    ): List<SessionSummary> = sessions.filter { session ->
        session.id == selectedSessionId || SessionBuckets.hasAgentForegroundWork(session)
    }

    /**
     * Transient unread lens (`filterUnreadSessionsOnly`): hide sessions the
     * operator has already seen. The open session stays visible. Not "needs
     * attention" — just unread. Plain watermark comparison, exactly like the
     * reference: an explicit mark-unread parks the watermark one tick behind
     * the activity, so manually-marked rows pass this filter too.
     */
    fun filterUnreadSessionsOnly(
        sessions: List<SessionSummary>,
        selectedSessionId: String?,
        lastSeen: LastSeenState,
    ): List<SessionSummary> = sessions.filter { session ->
        session.id == selectedSessionId || LastSeenStore.isUnread(session, lastSeen)
    }
}
