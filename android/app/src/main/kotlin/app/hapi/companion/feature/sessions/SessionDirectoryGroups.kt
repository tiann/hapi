package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.sessionSortKey

/**
 * Directory grouping for the session list (web `groupSessionsByDirectory`,
 * `SessionList.tsx`). The web sidebar is ALWAYS grouped by working
 * directory; on Android grouping is a display toggle ([SessionDisplayPrefs])
 * — grouped is the default (web parity), flat list the alternative.
 *
 * Group key: `machineId::directory` where directory =
 * `metadata.worktree.basePath ?? metadata.path ?? "Other"` — sessions on
 * different machines never merge even when paths coincide.
 */
object SessionDirectoryGroups {

    /** One directory bucket as rendered by the list. */
    data class GroupUi(
        /** `machineId::directory` — stable across recompositions. */
        val key: String,
        /** Display name (`pathDisplayName`); the raw path stays in the title. */
        val title: String,
        val rows: List<SessionRowUi>,
    )

    /** Directory bucket for a session (web lines: worktree basePath → path → "Other"). */
    fun directoryOf(summary: SessionSummary): String =
        summary.metadata?.worktree?.basePath
            ?: summary.metadata?.path
            ?: "Other"

    /** Group key; machines are never merged (`__unknown__` when absent). */
    fun keyOf(summary: SessionSummary): String {
        val machineId = summary.metadata?.machineId
        return "${machineId ?: UNKNOWN_MACHINE_ID}::${directoryOf(summary)}"
    }

    /**
     * Compact display name (web `getPathDisplayName`, `utils/path.ts`):
     * "Other" stays as-is; a bare name stays; deeper paths show the last
     * two segments (`…/parent/leaf` → `parent/leaf`).
     */
    fun pathDisplayName(path: String): String {
        if (path == "Other") return path
        val parts = path.split(Regex("[\\\\/]+")).filter { it.isNotEmpty() }
        if (parts.isEmpty()) return path
        if (parts.size == 1) return parts[0]
        return "${parts[parts.size - 2]}/${parts[parts.lastIndex]}"
    }

    /**
     * Group rows by directory in the web's display order
     * (`groupSessionsByDirectory`, `sortPinnedGroupsFirst`): groups holding a
     * pinned session first, then — with "Active first" on — groups with a
     * connected session, then the latest sort key descending. In a group:
     * its pinned session first, archived ones last, then the list's own order
     * (`createSessionComparator`) — connected before stopped, and with
     * "Active first" on, the one stopped most recently first.
     *
     * [order] is the list's sort key + Active first. (A session that carries
     * no creation time on the wire has no sort key; it is placed by its last
     * update instead, so that nothing collapses onto one place.)
     */
    fun groupRows(rows: List<SessionRowUi>, order: SessionListOrder = SessionListOrder.Default): List<GroupUi> {
        // stdlib groupBy preserves encounter order; sorting happens below.
        val grouped = rows.groupBy { keyOf(it.summary) }
        return grouped.values
            .map { rowsInGroup -> rowsInGroup.sortedWith(inGroupComparator(order)) }
            .map { sorted -> GroupUi(keyOf(sorted.first().summary), titleOf(sorted), sorted) }
            .sortedWith(groupComparator(order))
    }

    /**
     * Group rows keeping first-encounter order — used while searching, where
     * the incoming rows already carry relevance order (web ranks groups by
     * search relevance instead of pinned-first).
     */
    fun groupRowsInEncounterOrder(rows: List<SessionRowUi>): List<GroupUi> =
        rows.groupBy { keyOf(it.summary) }
            .map { (key, rowsInGroup) -> GroupUi(key, titleOf(rowsInGroup), rowsInGroup) }

    private fun titleOf(rowsInGroup: List<SessionRowUi>): String =
        pathDisplayName(directoryOf(rowsInGroup.first().summary))

    /** `SESSION_LIFECYCLE_ARCHIVED` (`shared/src/sessionLifecycle.ts`). */
    private const val LIFECYCLE_ARCHIVED: String = "archived"

    /** `STOPPED_AT_BUCKET_MS`: stopped sessions are ranked by the minute they stopped. */
    private const val STOPPED_AT_MINUTE_MS: Long = 60_000L

    /** Web in-group sort: pinned → not archived → the list's comparator. */
    private fun inGroupComparator(order: SessionListOrder): Comparator<SessionRowUi> =
        compareBy<SessionRowUi> { it.summary.pinned != true }
            .thenBy { it.summary.metadata?.lifecycleState == LIFECYCLE_ARCHIVED }
            .then(listComparator(order))

    /**
     * `createSessionComparator`, minus its pins (ranked above): with "Active
     * first", connected before stopped and — among the stopped — the one
     * that stopped most recently first; then the sort key, the creation time,
     * the id.
     */
    private fun listComparator(order: SessionListOrder): Comparator<SessionRowUi> = Comparator { a, b ->
        val x = a.summary
        val y = b.summary
        if (order.activeFirst) {
            if (x.active != y.active) return@Comparator if (x.active) -1 else 1
            if (!x.active) {
                // Stopping is not a user message: the sort key alone would leave it mid-block.
                val stopped = stoppedMinute(y).compareTo(stoppedMinute(x))
                if (stopped != 0) return@Comparator stopped
            }
        }
        val byKey = orderKey(y, order.sort).compareTo(orderKey(x, order.sort))
        if (byKey != 0) return@Comparator byKey
        val byCreated = (y.createdAt ?: 0L).compareTo(x.createdAt ?: 0L)
        if (byCreated != 0) return@Comparator byCreated
        x.id.compareTo(y.id)
    }

    /** When the session stopped: its last time connected or its last update after that, whichever is later (web `getStoppedSessionTime`). */
    private fun stoppedMinute(summary: SessionSummary): Long =
        maxOf(summary.activeAt, summary.updatedAt) / STOPPED_AT_MINUTE_MS

    /** `getSessionSortKey` (`lastUserMessageAt`, else `createdAt`); with neither on the wire, the last update. */
    private fun orderKey(summary: SessionSummary, sort: SessionListSort): Long {
        val key = sessionSortKey(summary, sort)
        return if (key != 0L) key else summary.updatedAt
    }

    /** Web group sort: has-pinned → (Active first:) has-connected → latest sort key desc. */
    private fun groupComparator(order: SessionListOrder): Comparator<GroupUi> =
        compareBy<GroupUi>(
            { group -> group.rows.none { it.summary.pinned == true } },
            { group -> order.activeFirst && group.rows.none { it.summary.active } },
        ).thenByDescending { group -> group.rows.maxOf { orderKey(it.summary, order.sort) } }
}
