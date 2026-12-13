package app.hapi.data.clock

import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.AttachedJobPrimaryState
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.jobClaim
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6t A: the hub's clock (web `web/src/lib/hubClock.ts` and its test).
 *
 * Every judgement the session list makes compares two timestamps the hub wrote.
 * The phone's wall clock is the third number, and it is the one that is wrong
 * when a device sits in another time zone, an NTP step lands, or someone sets
 * the clock by hand: a job's heartbeat would then read as hours stale (a live
 * run drawn as a leaked zombie, tiann/hapi#1820) or as hours in the future.
 */
class HubClockTest {

    private var wall: Long = 1_700_000_000_000L
    private var monotonic: Long = 100L

    private fun clock() = HubClock(wallMs = { wall }, monotonicMs = { monotonic })

    @Test
    fun `ages a job against the hub when the phone's clock is off by hours`() {
        for (direction in listOf(-1, 1)) {
            wall = 10_000L
            monotonic = 100L
            val hub = clock()
            hub.observe(10_000L)
            // The phone's own clock is three hours off the hub's, whichever way.
            wall = 10_000L + direction * 3 * 60 * 60 * 1000L
            val job = job(heartbeatAt = 10_000L)
            assertFalse(job.isStale(hub.now()), "a fresh heartbeat is not stale with a ${direction}h skew")

            monotonic += 16 * 60_000L
            assertTrue(job.isStale(hub.now()), "16 minutes later it is stale, skew or no skew")
        }
    }

    @Test
    fun `advances by the monotonic clock, not by the wall clock`() {
        val hub = clock()
        hub.observe(5_000_000L)
        assertEquals(5_000_000L, hub.now())
        // The wall clock jumps an hour forward; nothing the hub said moved.
        wall += 3_600_000L
        assertEquals(5_000_000L, hub.now())
        // The monotonic reading is what moves the clock.
        monotonic += 60_000L
        assertEquals(5_060_000L, hub.now())
    }

    @Test
    fun `accepts a backward hub correction but rejects the answer to an older request`() {
        val hub = clock()
        hub.observe(4_000_000L)
        val olderRequest = hub.beginSample()
        // A newer heartbeat corrects the hub's clock backwards (NTP on the hub itself): taken.
        hub.observe(1_000L)
        // The answer to a request that started before both: not taken.
        hub.observe(4_000_100L, olderRequest)
        assertEquals(1_000L, hub.now())
        assertFalse(job(heartbeatAt = 1_000L).isStale(hub.now()))
    }

    @Test
    fun `without a sample it falls back to a monotonic wall clock`() {
        wall = 1_700_000_000_000L
        monotonic = 50L
        val hub = clock()
        assertFalse(hub.hasSample)
        assertEquals(wall, hub.now())

        // The device's clock steps backwards: the fallback does not follow it back.
        wall -= 3_600_000L
        monotonic += 1_000L
        assertEquals(1_700_000_000_000L + 1_000L, hub.now())
        assertFalse(hub.hasSample)

        // A sample that lands after that takes over, and the fallback is forgotten.
        hub.observe(9_000_000L)
        assertTrue(hub.hasSample)
        assertEquals(9_000_000L, hub.now())
        wall += 7_200_000L
        assertEquals(9_000_000L, hub.now())
    }

    @Test
    fun `an epoch that is not an instant is not a sample`() {
        val hub = clock()
        hub.observe(0L)
        assertFalse(hub.hasSample)
        hub.observe(-5L)
        assertFalse(hub.hasSample)
        assertEquals(wall, hub.now())
    }

    // MARK: - The reading counts sleep, and restarts with the boot

    /**
     * The reading the clock is built on is a boot uptime (`elapsedRealtime`,
     * `CLOCK_BOOTTIME`), so it only ever moves forward while the device stays
     * up: no sample and no claim may step backwards inside one boot.
     */
    @Test
    fun `a reading inside one boot only moves the clock forward`() {
        monotonic = 259_200_000L // three days up, a boot uptime rather than a process counter
        val hub = clock()
        hub.observe(1_700_000_000_000L)
        var last = hub.now()
        assertEquals(1_700_000_000_000L, last)
        repeat(120) { second ->
            monotonic += 1_000L
            val next = hub.now()
            assertEquals(last + 1_000L, next, "second $second")
            assertTrue(next >= last, "the clock never runs backwards within a boot")
            assertEquals(next, hub.hubNowMs, "the claim clock ages the same sample the same way")
            last = next
        }
    }

    /**
     * A night on the lock screen is not a reboot: `elapsedRealtime` counts through
     * deep sleep, so the whole night lands in `now()` — where `System.nanoTime()`
     * would have landed only the seconds the CPU was awake.
     *
     * The morning after is where the old reading lied: a meter the hub stopped
     * touching before the user fell asleep is an hour past its deadline at the
     * hub, and an eight-hour-short `now()` kept drawing it `live` all day. Equally
     * it must not overshoot: a meter whose deadline is still ahead of the hub's
     * instant stays `live`, which is what a sample stamped in one domain
     * (`nanoTime`) and aged in the other (`elapsedRealtime`) would break by a
     * whole boot.
     */
    @Test
    fun `eight hours of deep sleep move the clock eight hours`() {
        // Milliseconds since boot: what the sample is stamped with, and what ages it.
        monotonic = 259_200_000L
        val hub = clock()
        val sleptAt = 1_700_000_000_000L
        hub.observe(sleptAt)
        assertEquals(sleptAt, hub.now())

        // The phone is locked for eight hours. The wall clock (RTC) and the boot
        // uptime both move by the night; a `nanoTime()` reading moves by minutes.
        val night = 8 * 60 * 60 * 1000L
        wall += night
        monotonic += night

        assertEquals(sleptAt + night, hub.now(), "the whole night, not the awake part of it")
        assertTrue(hub.hasSample, "sleep is not a reboot: the sample stays")
        assertEquals(sleptAt + night, hub.hubNowMs)

        // A meter the hub stopped touching just before the phone was locked is a
        // record by morning: its deadline passed while the device slept.
        assertEquals(
            AttachedJobPrimaryState.STALE,
            liveRow(liveUntil = sleptAt + 60_000L).jobClaim(hub.hubNowMs),
            "a dead meter must not stay live through the night",
        )
        // A meter whose deadline is still ahead of the hub's instant is untouched
        // by the sleep — the clock moved by the night, nothing more.
        assertEquals(
            AttachedJobPrimaryState.LIVE,
            liveRow(liveUntil = sleptAt + night + 60_000L).jobClaim(hub.hubNowMs),
            "a live meter must not become stale from a jump larger than the night",
        )
    }

    /**
     * The reading restarts at zero with the boot, so a reading below the sample's
     * is proof that the timeline the sample was measured on is gone. Ageing it
     * would answer a `now()` *behind* the heartbeats already read — a `live`
     * meter that never expires. The sample is dropped instead, the wall clock
     * answers for ages, and there is no claim at all until the next sample.
     */
    @Test
    fun `a reading that moved backwards is a reboot and drops the sample`() {
        monotonic = 259_200_000L
        val hub = clock()
        hub.observe(1_700_000_000_000L)
        assertTrue(hub.hasSample)

        // The device reboots; the wall clock kept going, the boot uptime did not.
        wall = 1_700_000_060_000L
        monotonic = 2_000L

        assertFalse(hub.hasSample, "a sample from a boot the device left is not aged")
        assertNull(hub.hubNowMs, "no sample on this boot, no claim")
        assertEquals(wall, hub.now(), "the wall clock answers for ages")

        // A sample from this boot is adopted and ages from its own arrival — the
        // dropped one leaves no order to compare against.
        hub.observe(1_700_000_061_000L)
        assertEquals(1_700_000_061_000L, hub.now())
        monotonic += 500L
        assertEquals(1_700_000_061_500L, hub.now())
    }

    private fun liveRow(liveUntil: Long) = SessionSummary(
        id = "s",
        attachedJob = job(heartbeatAt = liveUntil - 900_000L),
        attachedJobState = AttachedJobPrimaryState.LIVE.wire,
        attachedJobLiveUntil = liveUntil,
    )

    private fun job(heartbeatAt: Long) = AttachedJob(
        key = "import",
        label = "Import",
        status = AttachedJob.STATUS_RUNNING,
        heartbeatAt = heartbeatAt,
        startedAt = heartbeatAt - 60_000L,
        updatedAt = heartbeatAt,
    )
}
