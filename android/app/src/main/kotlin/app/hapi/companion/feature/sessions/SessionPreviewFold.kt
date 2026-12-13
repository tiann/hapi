package app.hapi.companion.feature.sessions

/**
 * How many of a directory's sessions the list shows before it folds — a port
 * of `getVisibleSessionPreview`, `getNextSessionVisibleCount` and
 * `getPreviousSessionVisibleCount` (`components/SessionList.tsx`). A long
 * directory shows its first [SessionListUiState.sessionPreviewLimit] rows
 * and an "Expand n" button; each press shows one more step, "Collapse n"
 * one less. Pure Kotlin so JVM tests pin the rules.
 */
object SessionPreviewFold {

    /**
     * The rows a directory shows at a [limit]: all of them when they fit.
     * Beyond it, the rows that must stay visible — a session waiting on the
     * operator, an unread one, the open one — take the place of the last
     * ordinary ones, cut from the end until the count fits again.
     */
    fun visible(
        rows: List<SessionRowUi>,
        limit: Int,
        selectedSessionId: String?,
        keepUnread: Boolean = true,
    ): List<SessionRowUi> {
        if (rows.size <= limit) return rows
        val required = rows.filter { row ->
            (row.summary.active && row.summary.pendingRequestsCount > 0) ||
                (keepUnread && row.unread) ||
                row.id == selectedSessionId
        }.mapTo(HashSet()) { it.id }
        val visible = rows.filterIndexed { index, row -> index < limit || row.id in required }.toMutableList()
        var index = visible.lastIndex
        while (visible.size > limit && index >= 0) {
            if (visible[index].id !in required) visible.removeAt(index)
            index--
        }
        return visible
    }

    /** After "Expand n": one step more, never past the last row. */
    fun next(current: Int, step: Int, total: Int): Int = minOf(current + maxOf(1, step), total)

    /** After "Collapse n": one step less, never under the first step. */
    fun previous(current: Int, step: Int): Int = maxOf(maxOf(1, step), current - maxOf(1, step))
}
