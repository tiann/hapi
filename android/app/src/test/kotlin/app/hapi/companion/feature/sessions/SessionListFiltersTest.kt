package app.hapi.companion.feature.sessions

import app.hapi.data.store.LastSeenState
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SummaryText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * JVM tests for the sidebar visibility rules — semantics pinned to
 * `prepareSidebarSessions` / `getSessionDedupKey` / `isSidebarEmptySessionStub`
 * in `web/src/components/SessionList.tsx`.
 */
class SessionListFiltersTest {
    private fun summary(
        id: String,
        updatedAt: Long = 0,
        active: Boolean = false,
        name: String? = null,
        summaryText: String? = null,
        flavor: String? = "claude",
        agentSessionId: String? = null,
        pinned: Boolean? = null,
        globalPinned: Boolean? = null,
        hasConversationContent: Boolean = true,
        machineId: String? = null,
        lifecycleState: String? = null,
        attachedJob: AttachedJob? = null,
    ): SessionSummary = SessionSummary(
        id = id,
        active = active,
        updatedAt = updatedAt,
        hasConversationContent = hasConversationContent,
        pinned = pinned,
        globalPinned = globalPinned,
        attachedJob = attachedJob,
        metadata = SessionSummaryMetadata(
            name = name,
            path = "/repo/app",
            summary = summaryText?.let { SummaryText(it) },
            flavor = flavor,
            agentSessionId = agentSessionId,
            machineId = machineId,
            lifecycleState = lifecycleState,
        ),
    )

    /** The list's clock for every staleness reading below: `AttachedJob.STALE_AFTER_MS` is measured against it. */
    private val now = 1_797_000_000_000L

    /** A meter that reported [agoMs] before [now]. */
    private fun job(agoMs: Long = 1_000L, status: String = AttachedJob.STATUS_RUNNING): AttachedJob {
        val heartbeat = now - agoMs
        return AttachedJob(
            key = "beets",
            label = "beets import",
            status = status,
            heartbeatAt = heartbeat,
            startedAt = heartbeat,
            updatedAt = heartbeat,
        )
    }

    // ------------------------------------------------------------ dedup key --

    @Test
    fun `dedup key scopes by flavor and trims the agent id`() {
        assertEquals("claude:agent-1", SessionListFilters.getSessionDedupKey(summary("s", agentSessionId = "agent-1")))
        assertEquals("codex:agent-1", SessionListFilters.getSessionDedupKey(summary("s", flavor = "codex", agentSessionId = "agent-1")))
        assertEquals("unknown:agent-1", SessionListFilters.getSessionDedupKey(summary("s", flavor = null, agentSessionId = "agent-1")))
        // Blank agent id — even after trim — is not a dedup identity.
        assertNull(SessionListFilters.getSessionDedupKey(summary("s", agentSessionId = "   ")))
        assertNull(SessionListFilters.getSessionDedupKey(summary("s", agentSessionId = null)))
    }

    @Test
    fun `dedup keeps the newest view and passes keyless sessions through`() {
        val stale = summary("stale", updatedAt = 500, agentSessionId = "agent-1", name = "Old")
        val fresh = summary("fresh", updatedAt = 900, agentSessionId = "agent-1", name = "New")
        val keyless = summary("keyless", updatedAt = 700, name = "Keyless")
        val result = SessionListFilters.deduplicateSessionsByAgentId(listOf(stale, fresh, keyless))
        assertEquals(listOf("keyless", "fresh"), result.map { it.id })
    }

    @Test
    fun `dedup winner prefers active over recency and selection over pins`() {
        // Active beats newer.
        val oldActive = summary("old-active", updatedAt = 100, active = true, agentSessionId = "a-1")
        val newIdle = summary("new-idle", updatedAt = 900, agentSessionId = "a-1")
        assertEquals(
            "old-active",
            SessionListFilters.deduplicateSessionsByAgentId(listOf(newIdle, oldActive)).single().id,
        )

        // Selection keeps the user's open row visible.
        val selected = summary("selected", updatedAt = 100, agentSessionId = "a-1")
        val other = summary("other", updatedAt = 900, agentSessionId = "a-1")
        assertEquals(
            "selected",
            SessionListFilters.deduplicateSessionsByAgentId(listOf(other, selected), selectedSessionId = "selected").single().id,
        )

        // An explicit pin survives when recency would otherwise choose.
        val pinned = summary("pinned", updatedAt = 100, agentSessionId = "a-1", pinned = true)
        val newer = summary("newer", updatedAt = 900, agentSessionId = "a-1")
        assertEquals(
            "pinned",
            SessionListFilters.deduplicateSessionsByAgentId(listOf(newer, pinned)).single().id,
        )
    }

    @Test
    fun `same agent id under different flavors does not collapse`() {
        val claudeView = summary("claude", updatedAt = 900, flavor = "claude", agentSessionId = "shared")
        val codexView = summary("codex", updatedAt = 800, flavor = "codex", agentSessionId = "shared")
        assertEquals(
            setOf("claude", "codex"),
            SessionListFilters.deduplicateSessionsByAgentId(listOf(claudeView, codexView)).map { it.id }.toSet(),
        )
    }

    @Test
    fun `machine-local agent ids are kept apart per machine`() {
        // Web `MACHINE_LOCAL_AGENT_FLAVORS`: the ids these four agents write are
        // names in one machine's local store, and the hub keeps sessions recorded
        // on different machines apart — so the same id on two machines is two
        // sessions, and only the same machine's duplicates collapse.
        for (flavor in listOf("codex", "claude", "pi", "opencode")) {
            val onA = summary("$flavor-a", updatedAt = 100, flavor = flavor, agentSessionId = "native-1", machineId = "machine-a")
            val onB = summary("$flavor-b", updatedAt = 200, flavor = flavor, agentSessionId = "native-1", machineId = "machine-b")
            val newerOnB = summary("$flavor-b2", updatedAt = 300, flavor = flavor, agentSessionId = "native-1", machineId = "machine-b")
            assertEquals("$flavor:machine-a:native-1", SessionListFilters.getSessionDedupKey(onA))
            assertEquals(
                listOf("$flavor-a", "$flavor-b2"),
                SessionListFilters.deduplicateSessionsByAgentId(listOf(onA, onB, newerOnB), nowMs = now).map { it.id },
            )
        }
        // A flavor whose id is not local to a machine keeps flavor and id alone (web).
        val cursor = summary("c", flavor = "cursor", agentSessionId = "acp-1", machineId = "machine-a")
        assertEquals("cursor:acp-1", SessionListFilters.getSessionDedupKey(cursor))
        // A machine-local flavor with no machine id has nothing else to go on.
        assertEquals(
            "codex:native-1",
            SessionListFilters.getSessionDedupKey(summary("x", flavor = "codex", agentSessionId = "native-1")),
        )
    }

    @Test
    fun `a duplicate that still drives a live job keeps its row`() {
        val winner = summary("winner-active", updatedAt = 300, active = true, flavor = "codex", agentSessionId = "thread-1")
        val jobLoser = summary(
            "job-loser",
            updatedAt = 100,
            flavor = "codex",
            agentSessionId = "thread-1",
            attachedJob = job(),
        )
        // The hub skips the merge while a job is running: hiding the losing view
        // would hide the outliving meter behind a jobless duplicate.
        assertEquals(
            listOf("winner-active", "job-loser"),
            SessionListFilters.deduplicateSessionsByAgentId(listOf(winner, jobLoser), nowMs = now).map { it.id },
        )
        // A meter past the stale window is a leftover the hub cascades over, not
        // work in progress: it does not keep the row.
        val staleLoser = summary(
            "stale-loser",
            updatedAt = 100,
            flavor = "codex",
            agentSessionId = "thread-1",
            attachedJob = job(agoMs = AttachedJob.STALE_AFTER_MS + 1),
        )
        assertEquals(
            listOf("winner-active"),
            SessionListFilters.deduplicateSessionsByAgentId(listOf(winner, staleLoser), nowMs = now).map { it.id },
        )
        // Nor does an archived conversation's leftover meter pull it back.
        val archivedLoser = summary(
            "archived-loser",
            updatedAt = 100,
            flavor = "codex",
            agentSessionId = "thread-1",
            attachedJob = job(),
            lifecycleState = "archived",
        )
        assertEquals(
            listOf("winner-active"),
            SessionListFilters.deduplicateSessionsByAgentId(listOf(winner, archivedLoser), nowMs = now).map { it.id },
        )
    }

    @Test
    fun `a second live claude row survives the dedup, a live codex one does not`() {
        // The hub does not merge two live Claude rows: both are real processes,
        // and hiding one would leave no way to reach or stop it.
        val runner = summary("runner", updatedAt = 100, active = true, agentSessionId = "claude-1")
        val terminal = summary("terminal", updatedAt = 200, active = true, agentSessionId = "claude-1")
        val old = summary("old", updatedAt = 300, agentSessionId = "claude-1")
        assertEquals(
            listOf("terminal", "runner"),
            SessionListFilters.deduplicateSessionsByAgentId(listOf(runner, terminal, old), nowMs = now).map { it.id },
        )
        // Codex is the one flavor whose duplicates the hub does merge.
        val codexA = summary("a", updatedAt = 100, active = true, flavor = "codex", agentSessionId = "thread-1")
        val codexB = summary("b", updatedAt = 200, active = true, flavor = "codex", agentSessionId = "thread-1")
        assertEquals(
            listOf("b"),
            SessionListFilters.deduplicateSessionsByAgentId(listOf(codexA, codexB), nowMs = now).map { it.id },
        )
    }

    // ---------------------------------------------------------- stub rules --

    @Test
    fun `stub = inactive, conversation-less, no title signal, no agent id`() {
        assertTrue(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = false)))
        // Conversation content beats every other signal.
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = true)))
        // Active sessions are never stubs (hub's live "new session" view).
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", active = true, hasConversationContent = false)))
        // A name or summary text is a title signal.
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = false, name = "Named")))
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = false, summaryText = "Started")))
        // An agent session id means the agent side already exists.
        assertFalse(SessionListFilters.isSidebarEmptySessionStub(summary("s", hasConversationContent = false, agentSessionId = "agent-9")))
        // No metadata at all → stub.
        assertTrue(
            SessionListFilters.isSidebarEmptySessionStub(
                SessionSummary(id = "s", active = false, hasConversationContent = false),
            ),
        )
    }

    @Test
    fun `an idle stub with a live job is shown, and a stale one is not`() {
        // A job registers before agentSessionId / name / summary land: the row is
        // still a stub by every other test, and it still belongs on the list.
        val jobStub = summary("job-stub", hasConversationContent = false, attachedJob = job())
        assertTrue(SessionListFilters.isSidebarEmptySessionStub(jobStub))
        assertTrue(SessionListFilters.shouldShowSessionInSidebar(jobStub, nowMs = now))
        assertEquals(
            listOf("job-stub"),
            SessionListFilters.prepareSidebarSessions(listOf(jobStub), nowMs = now).map { it.id },
        )

        // A leftover meter is not a reason to show a stub nobody asked for.
        val staleStub = summary(
            "stale-stub",
            hasConversationContent = false,
            attachedJob = job(agoMs = AttachedJob.STALE_AFTER_MS + 1),
        )
        assertFalse(SessionListFilters.shouldShowSessionInSidebar(staleStub, nowMs = now))
        assertTrue(SessionListFilters.prepareSidebarSessions(listOf(staleStub), nowMs = now).isEmpty())

        // An archived conversation stays where it was put.
        val archivedStub = summary(
            "archived-stub",
            hasConversationContent = false,
            attachedJob = job(),
            lifecycleState = "archived",
        )
        assertFalse(SessionListFilters.shouldShowSessionInSidebar(archivedStub, nowMs = now))
    }

    @Test
    fun `selected active and pinned rows are never hidden`() {
        val stub = summary("stub", hasConversationContent = false)
        assertTrue(SessionListFilters.shouldShowSessionInSidebar(stub, selectedSessionId = "stub"))
        assertTrue(SessionListFilters.shouldShowSessionInSidebar(summary("a", active = true, hasConversationContent = false)))
        assertTrue(SessionListFilters.shouldShowSessionInSidebar(summary("p", pinned = true, hasConversationContent = false)))
        assertTrue(SessionListFilters.shouldShowSessionInSidebar(summary("g", globalPinned = true, hasConversationContent = false)))
        // Same stub with no protecting state stays hidden.
        assertFalse(SessionListFilters.shouldShowSessionInSidebar(stub))
    }

    @Test
    fun `prepareSidebarSessions dedups first then hides stubs`() {
        val result = SessionListFilters.prepareSidebarSessions(
            listOf(
                summary("stub", hasConversationContent = false),
                summary("stale", updatedAt = 500, agentSessionId = "a-1", name = "Old"),
                summary("fresh", updatedAt = 900, agentSessionId = "a-1", name = "New"),
                summary("plain", updatedAt = 100, name = "Plain"),
            ),
        )
        // Keyless rows keep their input order ahead of the dedup winners; the
        // caller re-applies the canonical sort afterwards.
        assertEquals(listOf("plain", "fresh"), result.map { it.id })
    }

    // ------------------------------------------------------------ unread lens --

    @Test
    fun `unread lens drops seen rows and keeps the selected session`() {
        val sessions = listOf(
            summary("seen", updatedAt = 100).copy(contentRevision = 100),
            summary("unread", updatedAt = 200).copy(contentRevision = 200),
            summary("stale", updatedAt = 50).copy(contentRevision = 50),
        )
        val lastSeen = LastSeenState(lastSeen = mapOf("seen" to 100L, "unread" to 150L, "stale" to 900L))
        // Order-preserving filter: the selected row keeps its input position.
        assertEquals(
            listOf("seen", "unread"),
            SessionListFilters.filterUnreadSessionsOnly(sessions, "seen", lastSeen).map { it.id },
        )
    }

    @Test
    fun `unread lens shows a manually marked row via the parked watermark`() {
        // markUnread parks the watermark one tick behind the activity, so the
        // plain comparison in the lens is enough — no manual map consulted.
        val sessions = listOf(summary("marked", updatedAt = 300).copy(contentRevision = 300))
        assertEquals(
            listOf("marked"),
            SessionListFilters.filterUnreadSessionsOnly(sessions, null, LastSeenState(lastSeen = mapOf("marked" to 299L))).map { it.id },
        )
        assertEquals(
            emptyList(),
            SessionListFilters.filterUnreadSessionsOnly(sessions, null, LastSeenState(lastSeen = mapOf("marked" to 300L))).map { it.id },
        )
    }

    // ---------------------------------------------------------- active lens --

    @Test
    fun `active lens drops inactive rows and keeps the selected session`() {
        val sessions = listOf(
            summary("live", updatedAt = 900, active = true),
            summary("cold", updatedAt = 800),
            summary("open", updatedAt = 700),
        )
        // Order-preserving filter; the open (inactive) row keeps its position.
        assertEquals(
            listOf("live", "open"),
            SessionListFilters.filterActiveSessionsOnly(sessions, "open").map { it.id },
        )
        assertEquals(
            listOf("live"),
            SessionListFilters.filterActiveSessionsOnly(sessions, null).map { it.id },
        )
    }

    @Test
    fun `active lens keeps an idle session that drives an unarchived live job`() {
        val sessions = listOf(
            summary("live", updatedAt = 500, active = true),
            summary("job", updatedAt = 400, attachedJob = job()),
            summary("stale-job", updatedAt = 300, attachedJob = job(agoMs = AttachedJob.STALE_AFTER_MS + 1)),
            summary("archived-job", updatedAt = 200, attachedJob = job(), lifecycleState = "archived"),
            summary("cold", updatedAt = 100),
            summary("open", updatedAt = 50),
        )
        // An idle session driving a job is the headline case for session jobs:
        // a lens called "active" that hid it would answer the wrong question.
        // Archived rows and leftovers stay out, and order is preserved.
        assertEquals(
            listOf("live", "job", "open"),
            SessionListFilters.filterActiveSessionsOnly(sessions, "open", nowMs = now).map { it.id },
        )
        assertEquals(
            listOf("live", "job"),
            SessionListFilters.filterActiveSessionsOnly(sessions, null, nowMs = now).map { it.id },
        )
    }

    // --------------------------------------------------------- working lens --

    /**
     * The "working" lens reads the *running bucket's* predicate, not raw
     * `thinking` (web `filterWorkingSessionsOnly`, #2002): a session waiting on
     * the operator is not working (that is the Pending bucket), and an active one
     * driving a background task is — even with `thinking` false.
     */
    @Test
    fun `working lens keeps a turn under way and a background task, not a session waiting on the operator`() {
        val sessions = listOf(
            summary("turn", updatedAt = 500, active = true).copy(thinking = true),
            summary("background", updatedAt = 400, active = true).copy(backgroundTaskCount = 2),
            summary("waiting", updatedAt = 300, active = true).copy(thinking = true, pendingRequestsCount = 1),
            summary("connected", updatedAt = 200, active = true),
            summary("cold", updatedAt = 100),
        )

        assertEquals(
            listOf("turn", "background"),
            SessionListFilters.filterWorkingSessionsOnly(sessions, null).map { it.id },
            "only work keeps a row: waiting on the operator and a quiet connection are not work",
        )
    }

    @Test
    fun `working lens keeps the open session visible, like every other lens`() {
        val sessions = listOf(
            summary("turn", updatedAt = 500, active = true).copy(thinking = true),
            summary("waiting", updatedAt = 400, active = true).copy(thinking = true, pendingRequestsCount = 1),
            summary("cold", updatedAt = 100),
        )

        assertEquals(
            listOf("turn", "waiting"),
            SessionListFilters.filterWorkingSessionsOnly(sessions, "waiting").map { it.id },
        )
        // A connected session is not work, but the one on screen never disappears — next to the work that is.
        assertEquals(
            listOf("turn", "cold"),
            SessionListFilters.filterWorkingSessionsOnly(sessions, "cold").map { it.id },
        )
    }
}
