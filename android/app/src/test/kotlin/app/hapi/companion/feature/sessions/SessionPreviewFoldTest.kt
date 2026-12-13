package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import kotlin.test.Test
import kotlin.test.assertEquals

/** A directory's fold: the web's `getVisibleSessionPreview` and the step of its buttons. */
class SessionPreviewFoldTest {
    private fun row(
        id: String,
        unread: Boolean = false,
        active: Boolean = false,
        pending: Int = 0,
    ) = SessionRowUi(
        summary = SessionSummary(
            id = id,
            active = active,
            pendingRequestsCount = pending,
            metadata = SessionSummaryMetadata(path = "/repo/app", flavor = "claude"),
        ),
        title = id,
        projectLabel = "repo/app",
        worktreeLabel = null,
        flavor = "claude",
        unread = unread,
    )

    private fun ids(rows: List<SessionRowUi>) = rows.map { it.id }.toString()

    @Test
    fun `rows that fit are all shown`() {
        val rows = listOf(row("a"), row("b"), row("c"))
        assertEquals(rows, SessionPreviewFold.visible(rows, limit = 3, selectedSessionId = null))
        assertEquals(rows, SessionPreviewFold.visible(rows, limit = 8, selectedSessionId = null))
    }

    @Test
    fun `beyond the limit what must stay visible takes the place of the last rows`() {
        val rows = ('a'..'j').map { row(it.toString()) }
        assertEquals("[a, b, c, d]", ids(SessionPreviewFold.visible(rows, limit = 4, selectedSessionId = null)))
        // An unread row is cut from the end last when keepUnread is true.
        val withUnread = rows.map { if (it.id == "e") row("e", unread = true) else it }
        assertEquals("[a, b, c, e]", ids(SessionPreviewFold.visible(withUnread, limit = 4, selectedSessionId = null)))
        // With keepUnread = false, unread rows beyond the limit do not bump ordinary rows.
        assertEquals("[a, b, c, d]", ids(SessionPreviewFold.visible(withUnread, limit = 4, selectedSessionId = null, keepUnread = false)))
        // So is the open one.
        assertEquals("[a, b, e, h]", ids(SessionPreviewFold.visible(withUnread, limit = 4, selectedSessionId = "h")))
        // And a session waiting on the operator, read or not.
        assertEquals("[a, b, c, g]", ids(SessionPreviewFold.visible(rows.map { if (it.id == "g") row("g", active = true, pending = 1) else it }, limit = 4, selectedSessionId = null)))
        // More of them than the limit: none is hidden for another.
        val allUnread = rows.map { row(it.id, unread = true) }
        assertEquals(10, SessionPreviewFold.visible(allUnread, limit = 4, selectedSessionId = null).size)
    }

    @Test
    fun `each press moves one step within the directory`() {
        assertEquals(8, SessionPreviewFold.next(current = 4, step = 4, total = 17))
        assertEquals(17, SessionPreviewFold.next(current = 16, step = 4, total = 17), "Never past the last row")
        assertEquals(4, SessionPreviewFold.previous(current = 8, step = 4))
        assertEquals(12, SessionPreviewFold.previous(current = 16, step = 4))
        assertEquals(4, SessionPreviewFold.previous(current = 5, step = 4), "Never under the first step")
        assertEquals(5, SessionPreviewFold.next(current = 4, step = 0, total = 17), "A step of one at least")
    }
}
