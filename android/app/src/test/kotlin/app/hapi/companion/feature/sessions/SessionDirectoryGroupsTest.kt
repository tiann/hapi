package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.WorktreeMetadata
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * JVM tests for directory grouping — cases mirror the web sidebar's
 * `groupSessionsByDirectory` (`web/src/components/SessionList.tsx`) and
 * `getPathDisplayName` (`web/src/utils/path.ts`) so the two clients
 * cannot drift apart.
 */
class SessionDirectoryGroupsTest {
    private fun summary(
        id: String,
        updatedAt: Long = 0,
        active: Boolean = false,
        pending: Int = 0,
        pinned: Boolean? = null,
        globalPinned: Boolean? = null,
        machineId: String? = "m1",
        path: String? = "/repo/app",
        worktree: WorktreeMetadata? = null,
    ): SessionSummary = SessionSummary(
        id = id,
        active = active,
        pendingRequestsCount = pending,
        pinned = pinned,
        globalPinned = globalPinned,
        updatedAt = updatedAt,
        metadata = if (path == null) {
            // "Other" arises when the session carries no metadata at all
            // (path itself is required whenever metadata exists).
            null
        } else {
            SessionSummaryMetadata(
                path = path,
                machineId = machineId,
                flavor = "claude",
                worktree = worktree,
            )
        },
    )

    private fun row(summary: SessionSummary): SessionRowUi =
        SessionRowUi(summary = summary, title = summary.id, projectLabel = null, worktreeLabel = null, flavor = null, unread = false)

    // ----------------------------------------------------------- directory --

    @Test
    fun `directory prefers worktree base path then session path then Other`() {
        assertEquals("/wt/base", SessionDirectoryGroups.directoryOf(summary("a", worktree = WorktreeMetadata("/wt/base", "main", "wt"))))
        assertEquals("/repo/app", SessionDirectoryGroups.directoryOf(summary("b")))
        assertEquals("Other", SessionDirectoryGroups.directoryOf(summary("c", path = null)))
    }

    @Test
    fun `group key namespaces by machine so same paths never merge`() {
        val a = SessionDirectoryGroups.keyOf(summary("a", machineId = "m1", path = "/repo/app"))
        val b = SessionDirectoryGroups.keyOf(summary("b", machineId = "m2", path = "/repo/app"))
        assertEquals("m1::/repo/app", a)
        assertEquals("m2::/repo/app", b)
        // Absent machine id gets the unknown sentinel.
        assertEquals("__unknown__::/repo/app", SessionDirectoryGroups.keyOf(summary("c", machineId = null)))
    }

    // ------------------------------------------------------- display names --

    @Test
    fun `display name keeps Other and bare names, compacts deeper paths to last two segments`() {
        assertEquals("Other", SessionDirectoryGroups.pathDisplayName("Other"))
        assertEquals("app", SessionDirectoryGroups.pathDisplayName("app"))
        assertEquals("repo/app", SessionDirectoryGroups.pathDisplayName("/repo/app"))
        assertEquals("hapi/android", SessionDirectoryGroups.pathDisplayName("/Users/me/code/hapi/android"))
        // Mixed and trailing separators collapse; empty segments drop.
        assertEquals("repo/app", SessionDirectoryGroups.pathDisplayName("\\repo\\app\\"))
        assertEquals("repo/app", SessionDirectoryGroups.pathDisplayName("/repo//app"))
    }

    private fun archivedMetadata() = SessionSummaryMetadata(path = "/repo/app", machineId = "m1", lifecycleState = "archived")

    // ---------------------------------------------------------- group order --

    @Test
    fun `groups sort pinned first then active then latest updated`() {
        val rows = listOf(
            row(summary("cold", updatedAt = 900)),
            row(summary("hot", updatedAt = 500, active = true)),
            row(summary("oldpin", updatedAt = 100, pinned = true, path = "/repo/old")),
            row(summary("newpin", updatedAt = 800, pinned = true, path = "/repo/new")),
        )
        val groups = SessionDirectoryGroups.groupRows(rows)
        // Pinned groups first (latest-updated among them), then the plain
        // groups by latest updatedAt. hot and cold share /repo/app — the
        // active row leads inside the group.
        assertEquals(listOf("repo/new", "repo/old", "repo/app"), groups.map { it.title })
        assertEquals(listOf("newpin"), groups[0].rows.map { it.id })
        assertEquals(listOf("oldpin"), groups[1].rows.map { it.id })
        assertEquals(listOf("hot", "cold"), groups[2].rows.map { it.id })
    }

    @Test
    fun `in-group rows sort pinned then connected by recency then the rest`() {
        val rows = listOf(
            row(summary("plain-new", updatedAt = 900)),
            row(summary("plain-old", updatedAt = 100)),
            row(summary("active", updatedAt = 300, active = true)),
            row(summary("blocked", updatedAt = 200, active = true, pending = 1)),
            row(summary("pinned", updatedAt = 50, pinned = true)),
        )
        val groups = SessionDirectoryGroups.groupRows(rows)
        assertEquals(1, groups.size)
        // A pending request does not lift a row on the web: connected rows by recency, then the rest.
        assertEquals(listOf("pinned", "active", "blocked", "plain-new", "plain-old"), groups[0].rows.map { it.id })
    }

    @Test
    fun `with Active first off a group keeps the sort key and sinks only its archived rows`() {
        val rows = listOf(
            row(summary("stopped", updatedAt = 300)),
            row(summary("live", updatedAt = 100, active = true)),
            row(summary("done", updatedAt = 900, active = false).copy(metadata = archivedMetadata())),
            row(summary("archived-pin", updatedAt = 50, pinned = true).copy(metadata = archivedMetadata())),
        )
        val groups = SessionDirectoryGroups.groupRows(rows, SessionListOrder(SessionListSort.Created, activeFirst = false))
        // Pinned outranks archived; archived goes last whatever its time; the rest by their sort key.
        assertEquals(listOf("archived-pin", "stopped", "live", "done"), groups[0].rows.map { it.id })
    }

    @Test
    fun `stopped sessions go by when they stopped and rows by the user's last message`() {
        val minute = 60_000L
        val rows = listOf(
            // Stopped at minute 10, but touched at 500: "when it stopped" is whichever is later.
            row(summary("touched-after", updatedAt = 500 * minute, active = false).copy(activeAt = 10 * minute)),
            row(summary("stopped-late", updatedAt = 400 * minute, active = false).copy(activeAt = 400 * minute)),
            row(summary("stopped-early", updatedAt = 390 * minute, active = false).copy(activeAt = 20 * minute)),
        )
        val groups = SessionDirectoryGroups.groupRows(rows)
        assertEquals(listOf("touched-after", "stopped-late", "stopped-early"), groups[0].rows.map { it.id })
    }

    @Test
    fun `groups order by the user's last message once the sessions carry one`() {
        fun keyed(id: String, path: String, lastUserMessageAt: Long, updatedAt: Long) =
            row(summary(id, updatedAt = updatedAt, path = path).copy(lastUserMessageAt = lastUserMessageAt))
        val rows = listOf(
            // Touched last, but the user's last prompt there is older.
            keyed("a", "/repo/a", lastUserMessageAt = 100, updatedAt = 900),
            keyed("b", "/repo/b", lastUserMessageAt = 800, updatedAt = 500),
        )
        val groups = SessionDirectoryGroups.groupRows(rows)
        assertEquals(listOf("repo/b", "repo/a"), groups.map { it.title })
        // In a group too: by the user's last prompt, not by the last touch.
        val three = SessionDirectoryGroups.groupRows(rows + keyed("c", "/repo/a", lastUserMessageAt = 300, updatedAt = 950))
        assertEquals(listOf("c", "a"), three[1].rows.map { it.id })
    }

    @Test
    fun `encounter order keeps first-seen group order and row order while searching`() {
        val rows = listOf(
            row(summary("z-last-dir", updatedAt = 900, path = "/z/last")),
            row(summary("a-first-dir", updatedAt = 100, path = "/a/first")),
            row(summary("z-again", updatedAt = 800, path = "/z/last")),
            row(summary("a-pinned", updatedAt = 50, pinned = true, path = "/a/first")),
        )
        val groups = SessionDirectoryGroups.groupRowsInEncounterOrder(rows)
        // No pinned-first or recency resorting: groups and rows stay as met.
        assertEquals(listOf("z/last", "a/first"), groups.map { it.title })
        assertEquals(listOf("z-last-dir", "z-again"), groups[0].rows.map { it.id })
        assertEquals(listOf("a-first-dir", "a-pinned"), groups[1].rows.map { it.id })
    }
}
