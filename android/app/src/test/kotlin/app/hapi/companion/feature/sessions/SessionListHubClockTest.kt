package app.hapi.companion.feature.sessions

import app.hapi.data.clock.HubClock
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.AttachedJobPrimaryState
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.jobClaim
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6t A: the list's grouping, its relative times and its stale-job judgement
 * read the hub's clock (`HubClock`), not the phone's wall clock.
 *
 * A device in another time zone, an NTP step, or a hand-set clock puts the
 * phone hours away from the hub. Every moment on a row was written by the hub,
 * so comparing them with the phone's "now" is comparing two clocks: a job that
 * is being worked on would read as a leaked keepalive zombie (tiann/hapi#1820),
 * and a dead run as live for as long as the skew lasts.
 */
class SessionListHubClockTest {

    private val minute = 60_000L
    private val hubNow = 1_700_000_000_000L

    private var wall = hubNow - 5 * 60 * minute
    private var monotonic = 100L

    private val clock = HubClock(wallMs = { wall }, monotonicMs = { monotonic })

    private fun job(heartbeatAt: Long) = AttachedJob(
        key = "import",
        label = "Import",
        status = AttachedJob.STATUS_RUNNING,
        heartbeatAt = heartbeatAt,
        startedAt = heartbeatAt - 60 * minute,
        updatedAt = heartbeatAt,
    )

    private fun summary(job: AttachedJob?, updatedAt: Long = hubNow - 3 * minute) = SessionSummary(
        id = "s",
        active = true,
        activeAt = hubNow,
        updatedAt = updatedAt,
        attachedJob = job,
        metadata = SessionSummaryMetadata(path = "/repo/app", flavor = "claude"),
    )

    @Test
    fun `a row's age is read against the hub, whatever the phone's clock says`() {
        clock.observe(hubNow)
        assertEquals(hubNow, clock.now())

        // Three minutes before the hub's now — the phone's clock is five hours behind and does not matter.
        assertEquals(
            SessionListTime.Ago(RelativeMoment.MinutesAgo(3)),
            sessionListTime(summary(job = null), clock.now(), showStoppedTime = false),
        )

        // Five minutes later on the monotonic clock (the phone's wall clock has not moved): six minutes ago.
        monotonic += 5 * minute
        assertEquals(
            SessionListTime.Ago(RelativeMoment.MinutesAgo(8)),
            sessionListTime(summary(job = null), clock.now(), showStoppedTime = false),
        )
    }

    @Test
    fun `a job with a fresh hub heartbeat stays in the running section under a skewed wall clock`() {
        clock.observe(hubNow)
        val fresh = summary(job(heartbeatAt = hubNow))

        assertTrue(SessionBuckets.hasInProgressJobSession(fresh, clock.now()))
        assertFalse(fresh.attachedJob!!.isStale(clock.now()))

        // Sixteen minutes of the hub's own time later it is stale — no more, no less.
        monotonic += 16 * minute
        assertFalse(SessionBuckets.hasInProgressJobSession(fresh, clock.now()))
        assertTrue(fresh.attachedJob!!.isStale(clock.now()))
    }

    /**
     * The fallback is for **ages** only. An age that is off by the skew is a lesser
     * evil than a blank one and nothing acts on it; a *claim* is acted on (a live
     * meter declared a record, an erase offered), so with no sample there is no
     * claim — `hubNowMs` is null — and the same clock keeps drawing the ages.
     */
    @Test
    fun `without a sample the list ages on a monotonic wall clock and claims nothing`() {
        // No REST answer and no heartbeat yet: the phone's reading, anchored once, is what there is.
        val start = clock.now()
        assertEquals(start, wall)
        assertFalse(clock.hasSample)
        // …and that reading is never a claim (`HubClock.hubNowMs`, 2026-12-12).
        assertNull(clock.hubNowMs)

        // The wall clock steps back an hour; the list's clock does not follow it back.
        wall -= 60 * minute
        monotonic += 1_000L
        assertEquals(start + 1_000L, clock.now())
        assertNull(clock.hubNowMs)
    }

    /**
     * Assertion 1 (cold start): a restored row makes no claim until an answer carries
     * the hub's clock. The snapshot keeps the row, its meter and even the hub's
     * verdict — and the sample that verdict is aged on lives in memory only, so the
     * claim is withdrawn rather than aged on the phone's wall clock.
     */
    @Test
    fun `a restored row makes no claim until an answer carries the hub clock`() {
        val restored = summary(job(heartbeatAt = hubNow)).copy(
            attachedJobState = AttachedJobPrimaryState.LIVE.wire,
            attachedJobLiveUntil = hubNow + 15 * minute,
        )
        // No sample: the phone's clock is five hours behind the hub, and it is not asked.
        assertNull(clock.hubNowMs)
        assertNull(restored.jobClaim(clock.hubNowMs))
        assertFalse(SessionBuckets.hasInProgressJobSession(restored, clock.hubNowMs), "unknown never floats as work")
        assertFalse(SessionBuckets.hasLiveAttachedJob(restored, clock.hubNowMs))
        assertFalse(
            SessionBuckets.hasLiveUnarchivedJob(restored, clock.hubNowMs),
            "a claim no one made is not the licence the list's exception needs",
        )
        // The meter itself stays: it is the projection, a fact from the moment it was
        // written, and the row keeps drawing it.
        assertTrue(SessionBuckets.hasRunningAttachedJob(restored))
        // …and it is not read as a record either: `stale` is the licence an erase needs,
        // and unknown is not stale.
        assertNull(restored.jobClaim(clock.hubNowMs))

        // The first answer that carries a clock puts the claim back, aged on it.
        clock.observe(hubNow)
        assertEquals(hubNow, clock.hubNowMs)
        assertEquals(AttachedJobPrimaryState.LIVE, restored.jobClaim(clock.hubNowMs))
        assertTrue(SessionBuckets.hasInProgressJobSession(restored, clock.hubNowMs))
    }
}
