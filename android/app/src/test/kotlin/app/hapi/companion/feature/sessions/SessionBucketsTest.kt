package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.hasStaleAttachedJob
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * JVM tests for the in-progress rules — semantics pinned to
 * `bucketRunningSessions` / `isPinnedInProgressSession` in
 * `web/src/components/SessionList.tsx` and to `lib/sessionInProgress.ts`.
 */
class SessionBucketsTest {
    private val minute = 60_000L
    private val now = 1_000 * minute

    private fun summary(
        id: String,
        active: Boolean = false,
        thinking: Boolean = false,
        backgroundTasks: Int = 0,
        pending: Int = 0,
        lifecycleState: String? = null,
        pinned: Boolean? = null,
        globalPinned: Boolean? = null,
        job: AttachedJob? = null,
    ): SessionSummary = SessionSummary(
        id = id,
        active = active,
        thinking = thinking,
        backgroundTaskCount = backgroundTasks,
        pendingRequestsCount = pending,
        pinned = pinned,
        globalPinned = globalPinned,
        attachedJob = job,
        metadata = SessionSummaryMetadata(path = "/repo/app", flavor = "claude", lifecycleState = lifecycleState),
    )

    /** A running job whose last heartbeat was [minutesAgo]. */
    private fun job(minutesAgo: Long) = AttachedJob(
        key = "import", label = "Import", status = AttachedJob.STATUS_RUNNING, done = 12.0, total = 30.0,
        heartbeatAt = now - minutesAgo * minute, startedAt = now - 60 * minute, updatedAt = 0,
    )

    private fun row(summary: SessionSummary) = SessionRowUi(
        summary = summary,
        title = summary.id,
        projectLabel = null,
        worktreeLabel = null,
        flavor = null,
        unread = false,
    )

    // -------------------------------------------------------- predicates --

    @Test
    fun `bucket chain resolves working before pending before jobs`() {
        // Operator action outranks running: a session that waits is Pending, whatever `thinking` says.
        assertEquals(RunningBucket.PENDING, SessionBuckets.bucketOf(summary("w1", active = true, thinking = true, pending = 3), now))
        // A background task alone is working too.
        assertEquals(RunningBucket.WORKING, SessionBuckets.bucketOf(summary("w2", active = true, backgroundTasks = 2), now))
        assertEquals(RunningBucket.PENDING, SessionBuckets.bucketOf(summary("p1", active = true, pending = 1), now))
        // A job while the agent is idle: not "Running", its own bucket.
        assertEquals(RunningBucket.JOBS, SessionBuckets.bucketOf(summary("j1", active = true, job = job(1)), now))
        assertEquals(RunningBucket.JOBS, SessionBuckets.bucketOf(summary("j0", job = job(1)), now), "A job outlives the agent that started it")
        // Work the hub sees in the tail moves the row's mark, not its bucket (web `hasAgentForegroundWork`).
        assertEquals(RunningBucket.JOBS, SessionBuckets.bucketOf(summary("w3", active = true, job = job(1)).copy(derivedToolWork = true), now))
        // Quiet connected never floats: that is not in-progress work.
        assertNull(SessionBuckets.bucketOf(summary("a1", active = true), now))
        assertNull(SessionBuckets.bucketOf(summary("i1", active = true, lifecycleState = "idle"), now))
    }

    @Test
    fun `pinned and disconnected sessions never float`() {
        assertNull(SessionBuckets.bucketOf(summary("inactive", pending = 2), now)) // disconnected despite pending data
        assertNull(SessionBuckets.bucketOf(summary("pinned", active = true, thinking = true, pinned = true), now))
        assertNull(SessionBuckets.bucketOf(summary("global", active = true, thinking = true, globalPinned = true), now))
        assertNull(SessionBuckets.bucketOf(summary("pin-job", pinned = true, job = job(1)), now))
    }

    @Test
    fun `isPinnedInProgressSession is a live job or an agent at work or waiting`() {
        assertTrue(SessionBuckets.isPinnedInProgressSession(summary("think", active = true, thinking = true), now))
        assertTrue(SessionBuckets.isPinnedInProgressSession(summary("wait", active = true, pending = 1), now))
        assertTrue(SessionBuckets.isPinnedInProgressSession(summary("job", job = job(14)), now))
        assertFalse(SessionBuckets.isPinnedInProgressSession(summary("quiet", active = true), now), "Merely connected")
        // A job nobody hears from for a quarter of an hour is not in progress any more.
        assertTrue(SessionBuckets.isPinnedInProgressSession(summary("live", job = job(15)), now), "15 minutes to the minute is still live")
        assertFalse(SessionBuckets.isPinnedInProgressSession(summary("stale", job = job(16)), now))
        // Nor one on an archived conversation.
        assertFalse(SessionBuckets.isPinnedInProgressSession(summary("archived", job = job(1), lifecycleState = "archived"), now))
    }

    @Test
    fun `hasLiveAttachedJob splits the job the hub refuses over from the leftover it passes on`() {
        // The delete prompt warns with this one (2026-12-11 audit): only a job that is still
        // reporting keeps the session on the hub, so only that one earns the copy — and the
        // clearing the confirm may ask for is a separate question (`hasRunningAttachedJob`).
        assertTrue(SessionBuckets.hasLiveAttachedJob(summary("live", job = job(1)), now))
        assertTrue(SessionBuckets.hasLiveAttachedJob(summary("edge", job = job(15)), now), "15 minutes is still live")
        assertFalse(SessionBuckets.hasLiveAttachedJob(summary("stale", job = job(16)), now), "a zombie row blocks nothing")
        assertFalse(SessionBuckets.hasLiveAttachedJob(summary("done", job = job(1).copy(status = "completed")), now))
        assertFalse(SessionBuckets.hasLiveAttachedJob(summary("none"), now))
        // The leftover still counts as a running job: the store may erase its record.
        assertTrue(SessionBuckets.hasRunningAttachedJob(summary("stale", job = job(16))))
        assertFalse(SessionBuckets.hasRunningAttachedJob(summary("done", job = job(1).copy(status = "completed"))))
        // No hub sample (`HubClock.hubNowMs`): no claim at all — `null` is not `live` *and*
        // not `stale`, so nothing floats as work and nothing is offered for erasure.
        assertFalse(SessionBuckets.hasLiveAttachedJob(summary("live", job = job(1)), null))
        assertFalse(SessionBuckets.hasLiveUnarchivedJob(summary("live", job = job(1)), null))
        assertFalse(SessionBuckets.hasInProgressJobSession(summary("live", job = job(1)), null))
        assertFalse(SessionBuckets.isPinnedInProgressSession(summary("live", job = job(1)), null))
        assertNull(SessionBuckets.bucketOf(summary("live", job = job(1)), null))
    }

    @Test
    fun `hasLiveUnarchivedJob is the list's exception, read live`() {
        // The row a stub test or the Active lens keeps: reporting work that the
        // hub has not let go of, on a conversation nobody archived.
        assertTrue(SessionBuckets.hasLiveUnarchivedJob(summary("live", job = job(1)), now))
        assertTrue(SessionBuckets.hasLiveUnarchivedJob(summary("edge", job = job(15)), now), "15 minutes is still live")
        // A leftover past the stale window keeps nothing on the list.
        assertFalse(SessionBuckets.hasLiveUnarchivedJob(summary("stale", job = job(16)), now))
        // Nor does an archived conversation's meter bring the row back.
        assertFalse(SessionBuckets.hasLiveUnarchivedJob(summary("archived", job = job(1), lifecycleState = "archived"), now))
        assertFalse(SessionBuckets.hasLiveUnarchivedJob(summary("none"), now))
        // The raw question the delete dialog asks keeps its own answer.
        assertTrue(SessionBuckets.hasUnarchivedJob(summary("stale", job = job(16))))
    }

    /**
     * The hub's own verdict (`?jobStates=true`) answers "busy?" and
     * "clearable?" — not this client's arithmetic over a heartbeat. A phone
     * whose clock is minutes off, or a hub whose window differs, cannot move a
     * live meter into a zombie (or the reverse) any more: the verdict is the
     * hub's, and the only thing a client does with it is age it on the hub's
     * clock (2026-12-11 audit, A).
     */
    @Test
    fun `the row's verdict answers busy and clearable, not its heartbeat`() {
        val liveUntil = now + 15 * minute
        // A fresh heartbeat the hub still calls a record: the hub is the answer.
        val staleByVerdict = summary("stale-verdict", job = job(1))
            .copy(attachedJobState = "stale", attachedJobLiveUntil = null)
        assertFalse(SessionBuckets.hasLiveAttachedJob(staleByVerdict, now))
        assertTrue(staleByVerdict.hasStaleAttachedJob(now))
        assertFalse(SessionBuckets.isPinnedInProgressSession(staleByVerdict, now), "a record does not float")
        // The meter itself is still shown: a leftover keeps its progress line.
        assertTrue(SessionBuckets.hasRunningAttachedJob(staleByVerdict))

        // An old heartbeat the hub still calls work: also the hub's answer, and
        // one that keeps floating and keeps the row in the list's job exception.
        val liveByVerdict = summary("live-verdict", job = job(60))
            .copy(attachedJobState = "live", attachedJobLiveUntil = liveUntil)
        assertTrue(SessionBuckets.hasLiveAttachedJob(liveByVerdict, now))
        assertFalse(liveByVerdict.hasStaleAttachedJob(now))
        assertTrue(SessionBuckets.isPinnedInProgressSession(liveByVerdict, now))
        assertTrue(SessionBuckets.hasLiveUnarchivedJob(liveByVerdict, now))
        // The verdict expires at the deadline the hub sent, and not before: at it,
        // still a report; one millisecond past it, a record.
        assertTrue(SessionBuckets.hasLiveAttachedJob(liveByVerdict, liveUntil))
        assertFalse(SessionBuckets.hasLiveAttachedJob(liveByVerdict, liveUntil + 1))
        assertTrue(liveByVerdict.hasStaleAttachedJob(liveUntil + 1))
    }

    // --------------------------------------------------------- splitting --
    @Test
    fun `bucketSessionRows splits the pinned prefix buckets and rest in order`() {
        val rows = listOf(
            row(summary("pin", active = true, thinking = true, globalPinned = true)), // stays pinned
            row(summary("think", active = true, thinking = true)),
            row(summary("wait", active = true, pending = 1)),
            row(summary("job", active = true, job = job(1))),
            row(summary("zombie", active = true, lifecycleState = "idle")),
            row(summary("quiet", active = true)),
            row(summary("gone")),
            row(summary("live-again", active = true)), // a second quiet-active row, after the rest row
        )
        val buckets = SessionBuckets.bucketSessionRows(rows) { now }
        assertEquals(listOf("pin"), buckets.pinned.map { it.id })
        assertEquals(listOf("job"), buckets.jobs.map { it.id })
        assertEquals(listOf("think"), buckets.working.map { it.id })
        assertEquals(listOf("wait"), buckets.pending.map { it.id })
        assertEquals(listOf("zombie", "quiet", "gone", "live-again"), buckets.rest.map { it.id }) // order-preserving
        // A partition: every row lands exactly once.
        assertEquals(rows.size, buckets.pinned.size + buckets.jobs.size + buckets.working.size + buckets.pending.size + buckets.rest.size)
    }

    @Test
    fun `bucketSessionRows with no pinned prefix buckets everything`() {
        val rows = listOf(row(summary("work", active = true, thinking = true)), row(summary("off")))
        val buckets = SessionBuckets.bucketSessionRows(rows) { now }
        assertTrue(buckets.pinned.isEmpty())
        assertEquals(listOf("work"), buckets.working.map { it.id })
        assertEquals(listOf("off"), buckets.rest.map { it.id })
    }

    // ----------------------------------------------------- action-only --

    @Test
    fun `actionOnlyGroups keeps the groups the list no longer draws`() {
        val alpha = SessionDirectoryGroups.GroupUi("m1::/repo/alpha", "repo/alpha", listOf(row(summary("a1"))))
        val beta = SessionDirectoryGroups.GroupUi("m1::/repo/beta", "repo/beta", listOf(row(summary("b1"))))
        val gamma = SessionDirectoryGroups.GroupUi("m1::/repo/gamma", "repo/gamma", listOf(row(summary("g1"))))

        // Beta still has a row of its own; alpha and gamma lost theirs to the pinned sections.
        val leftovers = SessionBuckets.actionOnlyGroups(listOf(alpha, beta, gamma), setOf(beta.key))
        assertEquals(listOf(alpha.key, gamma.key), leftovers.map { it.key })
        // Nothing floated: nothing is left over.
        assertTrue(SessionBuckets.actionOnlyGroups(listOf(alpha, beta), setOf(alpha.key, beta.key)).isEmpty())
    }
}
