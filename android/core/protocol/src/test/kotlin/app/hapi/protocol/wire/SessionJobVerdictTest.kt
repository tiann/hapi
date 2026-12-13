package app.hapi.protocol.wire

import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The list's job verdict (`?jobStates=true`, hub v29.258+): the hub's
 * `attachedJobState` / `attachedJobLiveUntil`, aged on the hub's clock by
 * [jobState], and the rules that keep both keys alive across every rebuild path
 * (web `sessionJobState` / `upsertSessionSummary` / `patchSessionSummary`; iOS
 * `SessionJobVerdictTests`, same test names — 2026-12-11 audit, A).
 *
 * The liveness *predicate* is pinned to `shared/src/sessionJobs.fixtures.json`
 * by [SessionJobLivenessFixtureTest]; this suite pins what a client is allowed
 * to do with the answer, and that the answer and the predicate can never
 * disagree.
 */
class SessionJobVerdictTest {
    private val window = AttachedJob.STALE_AFTER_MS
    private val heartbeat = 1_700_000_000_000L
    private val liveUntil = heartbeat + window

    private fun job(
        status: String = AttachedJob.STATUS_RUNNING,
        latestRunningHeartbeatAt: Long? = null,
    ): AttachedJob = AttachedJob(
        key = "build",
        label = "build the docs",
        status = status,
        runId = "run-1",
        heartbeatAt = heartbeat,
        latestRunningHeartbeatAt = latestRunningHeartbeatAt,
        startedAt = heartbeat - 60_000,
        updatedAt = heartbeat,
    )

    private fun row(
        state: String? = "live",
        until: Long? = liveUntil,
        attachedJob: AttachedJob? = job(),
        attachedJobUpdatedAt: Long = 7,
    ): SessionSummary = SessionSummary(
        id = "s1",
        attachedJob = attachedJob,
        attachedJobUpdatedAt = attachedJobUpdatedAt,
        attachedJobState = state,
        attachedJobLiveUntil = until,
    )

    // ------------------------------------------------- the one predicate --

    /**
     * [attachedJobPrimaryState] is the shared predicate: only a `running` row
     * can be `live` or `stale`, and `live` is the *session* reading (the newest
     * running heartbeat the projection names).
     */
    @Test
    fun `the word is derived from the shared predicate`() {
        assertEquals("live", attachedJobPrimaryState(job(), liveUntil), "at the window is still a report")
        assertEquals("stale", attachedJobPrimaryState(job(), liveUntil + 1))
        assertEquals("live", attachedJobPrimaryState(job(), heartbeat + 1), "this row is fresh")
        assertEquals("none", attachedJobPrimaryState(job(status = "completed"), heartbeat))
        assertEquals("none", attachedJobPrimaryState(job(status = "failed"), heartbeat))
        // A fresh sibling keeps the session busy even though the projected row stopped reporting.
        assertEquals("live", attachedJobPrimaryState(job(latestRunningHeartbeatAt = liveUntil), liveUntil))
        // …and the enum form is the same answer, not a second one.
        assertEquals(AttachedJobPrimaryState.LIVE, attachedJobVerdict(job(latestRunningHeartbeatAt = liveUntil), liveUntil))
    }

    // ------------------------------------------- ageing the hub's answer --

    /**
     * The hub's answer is aged, never re-derived: `live` holds until the
     * deadline it sent and the deadline is **exclusive** (`now > until`), the
     * same boundary `isAttachedJobStale` measures.
     */
    @Test
    fun `the deadline is exclusive`() {
        assertEquals(AttachedJobPrimaryState.LIVE, row().jobState(liveUntil - 1))
        assertEquals(AttachedJobPrimaryState.LIVE, row().jobState(liveUntil), "exactly at the deadline is still a report")
        assertEquals(AttachedJobPrimaryState.STALE, row().jobState(liveUntil + 1))
    }

    /**
     * `stale`/`none` never move by themselves: a heartbeat that stopped does not
     * start again, and a supervisor that comes back sends a patch that replaces
     * the projection (and with it this answer).
     */
    @Test
    fun `only live expires`() {
        assertEquals(AttachedJobPrimaryState.STALE, row(state = "stale", until = null).jobState(0))
        assertEquals(AttachedJobPrimaryState.STALE, row(state = "stale", until = null).jobState(liveUntil * 4))
        assertEquals(AttachedJobPrimaryState.NONE, row(state = "none", until = null, attachedJob = null).jobState(liveUntil))
        // A `live` with no deadline is an unconditional statement, not a deadline of zero.
        assertEquals(AttachedJobPrimaryState.LIVE, row(state = "live", until = null).jobState(0))
    }

    /**
     * A row that carries no verdict — an older hub, a snapshot from before the
     * switch, a patch that replaced the projection — answers from the same
     * predicate the hub used: a second caller, never a second opinion.
     */
    @Test
    fun `without a verdict the shared predicate answers`() {
        val legacy = row(state = null, until = null)
        assertNull(legacy.attachedJobState)
        assertEquals(AttachedJobPrimaryState.LIVE, legacy.jobState(liveUntil))
        assertEquals(AttachedJobPrimaryState.STALE, legacy.jobState(liveUntil + 1))
        assertEquals(AttachedJobPrimaryState.NONE, row(state = null, until = null, attachedJob = null).jobState(0))
    }

    /** The two presence answers every surface reads. */
    @Test
    fun `busy and clearable are the same verdict`() {
        val live = row()
        assertTrue(live.hasLiveAttachedJob(liveUntil))
        assertFalse(live.hasStaleAttachedJob(liveUntil))
        assertFalse(live.hasLiveAttachedJob(liveUntil + 1))
        assertTrue(live.hasStaleAttachedJob(liveUntil + 1))
        val none = row(state = "none", until = null, attachedJob = null)
        assertFalse(none.hasLiveAttachedJob(liveUntil))
        assertFalse(none.hasStaleAttachedJob(liveUntil))
    }

    // ---------------------------------------------------- wire decoding --

    /**
     * Both keys are optional on the wire, and an unknown state word degrades to
     * `none` instead of failing the whole list.
     */
    @Test
    fun `both keys decode leniently`() {
        fun decode(extra: String): SessionSummary = HapiJson.decodeFromString(
            SessionSummary.serializer(),
            """{"id":"s1","active":false,"thinking":false,"activeAt":0,"updatedAt":0,""" +
                """"metadataVersion":0,"agentStateVersion":0,"todosUpdatedAt":0,""" +
                """"pendingRequestsCount":0,"pendingRequestKinds":[],"pendingRequests":[],""" +
                """"backgroundTaskCount":0,"futureScheduledMessageCount":0$extra}""",
        )

        val opted = decode(""","attachedJobState":"live","attachedJobLiveUntil":1700000900000""")
        assertEquals("live", opted.attachedJobState)
        assertEquals(1_700_000_900_000L, opted.attachedJobLiveUntil)

        val nulled = decode(""","attachedJobState":"stale","attachedJobLiveUntil":null""")
        assertEquals("stale", nulled.attachedJobState)
        assertNull(nulled.attachedJobLiveUntil)

        // A request that did not opt in gets exactly the bytes it got before.
        val absent = decode("")
        assertNull(absent.attachedJobState)
        assertNull(absent.attachedJobLiveUntil)

        // A newer hub's word must read as "promises nothing", not throw.
        val unknown = decode(""","attachedJobState":"quiescing","attachedJobLiveUntil":null""")
        assertEquals(AttachedJobPrimaryState.NONE, unknown.jobState(liveUntil))
        assertNull(unknown.attachedJobLiveUntil)
    }

    // --------------------------------------------------- rebuild paths --

    /**
     * A patch that leaves the projection alone keeps both keys — the row's copy
     * carries them, and nothing in the patch path removes them.
     */
    @Test
    fun `a patch keeps both keys`() {
        val current = row()
        // `SessionPatch` is not itself `@Serializable` (its wire shape is parsed by
        // `SessionPatches.parse`), which is also how the store learns a patch.
        val patch = requireNotNull(SessionPatches.parse(HapiJson.parseToJsonElement("""{"thinking":true}""")))
        val next = SummaryPatching.applySessionSummaryPatch(current, patch)
        assertTrue(next.thinking)
        assertEquals("live", next.attachedJobState)
        assertEquals(liveUntil, next.attachedJobLiveUntil)
        assertFalse(SummaryPatching.isRenderIrrelevantPatch(current, next))
    }

    /**
     * A patch that *replaces* the projection drops the verdict with it — the row
     * falls back to the shared predicate until a read answers again (keeping it
     * would say "not busy" about a job that just started).
     */
    @Test
    fun `a replaced projection drops the verdict`() {
        val current = row()
        val cleared = requireNotNull(
            SessionPatches.parse(HapiJson.parseToJsonElement("""{"attachedJob":{"version":8,"value":null}}""")),
        )
        val next = SummaryPatching.applySessionSummaryPatch(current, cleared)
        assertNull(next.attachedJob)
        assertNull(next.attachedJobState)
        assertNull(next.attachedJobLiveUntil)
        assertEquals(AttachedJobPrimaryState.NONE, next.jobState(liveUntil))

        // A lagged replay (equal version) replaces nothing, so the verdict stays
        // exactly as it was.
        val replay = requireNotNull(
            SessionPatches.parse(
                HapiJson.parseToJsonElement(
                    """{"attachedJob":{"version":7,"value":{"key":"build","label":"build the docs",""" +
                        """"status":"running","heartbeatAt":$heartbeat,"startedAt":${heartbeat - 60_000},"updatedAt":$heartbeat}}}""",
                ),
            ),
        )
        val replayed = SummaryPatching.applySessionSummaryPatch(current, replay)
        assertEquals("live", replayed.attachedJobState)
        assertEquals(liveUntil, replayed.attachedJobLiveUntil)
    }

    /**
     * A verdict change alone is a render-relevant change: the row's job line and
     * its "clearable" answer move with it, without any other field moving. Miss
     * this and the keep-alive suppression would silently keep the old word.
     */
    @Test
    fun `a verdict change is render relevant`() {
        val current = row()
        val flipped = current.copy(attachedJobState = "stale", attachedJobLiveUntil = null)
        assertFalse(SummaryPatching.isRenderIrrelevantPatch(current, flipped))
        assertTrue(SummaryPatching.isRenderIrrelevantPatch(current, current))
    }
}
