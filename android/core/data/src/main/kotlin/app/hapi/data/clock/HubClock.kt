package app.hapi.data.clock

/**
 * Heartbeat timestamps belong to the Hub, not the phone's wall clock — the
 * Android twin of `web/src/lib/hubClock.ts`.
 *
 * Every judgement the list makes about a moment it was told by the hub — "5
 * minutes ago", which bucket a session floats into, whether a background job's
 * heartbeat has gone quiet — compares two numbers that both came from the hub.
 * The phone's own clock is a third number, and it is the one that is wrong: a
 * device two hours off (a wrong time zone, an NTP step, a manual clock) would
 * age every job by two hours, or by minus two hours, and a session that is
 * being worked on would read as a leaked keepalive zombie (#1820) — or the
 * reverse, a dead run reading as live for as long as the skew lasts.
 *
 * So the clock is learned from the hub instead:
 *
 * - REST: `GET /api/sessions` carries `serverTime` (web `client.ts`: a sample
 *   is reserved before the request and the answer is observed against it);
 * - SSE: every `heartbeat` frame carries the hub's `timestamp`.
 *
 * A sample is `(hub epoch, monotonic reading when it arrived)`, and [now] is
 * that epoch plus the monotonic time since. Because the monotonic reading never
 * steps, [now] never runs backwards and never jumps, whatever the wall clock or
 * NTP does afterwards. A later sample whose request started earlier (an answer
 * that was still in flight when a newer one landed) does not replace the newer
 * one: [beginSample] orders reservations, and only an observation at least as
 * new as the current one is taken. A hub that corrects itself backwards is
 * taken all the same — an ordered, newer sample wins even when its epoch is
 * smaller.
 *
 * **The monotonic reading counts sleep.** It is [MonotonicClock] —
 * `SystemClock.elapsedRealtime()`, a boot uptime in milliseconds that includes
 * the time the phone spent in deep sleep — not `System.nanoTime()`, which only
 * counts the time the CPU was awake. That distinction is the whole point of
 * this sample: a phone locked overnight wakes with the hub (and the wall clock)
 * eight hours ahead and its `nanoTime()` a few minutes ahead, so an epoch aged
 * on the awake-time reading lands eight hours in the past — a meter the hub
 * stopped touching before the user fell asleep keeps reading `live` all morning
 * and `· stale` never appears. `elapsedRealtime` moves through the night with
 * the hub, so the dead meter's deadline passes exactly when the hub says it did.
 * The two readings are *not* interchangeable: `elapsedRealtime` counts from
 * boot (a day's uptime is ~8.6e7 ms) where `nanoTime()` has an arbitrary origin.
 * Mixing them in one sample is off by a whole boot, which makes every `live`
 * meter `stale` at once; every stamp and every ageing here reads one source.
 *
 * **A sample only ages on the boot it was taken on.** `elapsedRealtime` is back
 * at zero after a reboot, so a reading below the sample's is proof that the
 * device rebooted and the timeline the sample was measured on is gone. Ageing it
 * would subtract a larger reading from a smaller one and answer a [now] *before*
 * the heartbeats already read — a `live` meter that can never expire. Such a
 * sample is dropped ([dropTimelinesTheDeviceLeft]) rather than aged, and the
 * wall-clock fallback answers until the next clock sample arrives.
 *
 * With no sample yet (a hub of an earlier build, or a list read before the
 * first heartbeat) the clock falls back to the phone's wall reading **anchored
 * once and advanced monotonically** from there: still epoch-shaped, so relative
 * times work, and still unable to step backwards under the reader. The anchor is
 * a `(wall, elapsedRealtime)` pair, i.e. a point on the same boot timeline the
 * samples use: it moves through sleep with the wall clock, which is what a
 * reader ages "5 minutes ago" against, and it is re-anchored if the boot changed
 * under it. That fallback is for **ages**. A *claim* about the Hub's work asks
 * [hubNowMs], which answers `null` instead of a number measured on a clock
 * nobody shares — the cold start is exactly that state, because the snapshot
 * keeps the rows but not the sample (`SessionSummary.jobClaim`).
 *
 * Not a wall clock: [now] is for the list's own arithmetic. Anything shown as a
 * date or a time of day keeps using the device's zone on these epoch values.
 */
class HubClock(
    /**
     * The device's wall clock, epoch milliseconds.
     *
     * Required, like [monotonicMs] even though a JVM test could have kept
     * `System::currentTimeMillis` honestly: one constructor that asks for both
     * readings is one place to look for "which clock is this?", and a caller that
     * has to name its wall clock has already read the KDoc that says why the
     * monotonic one must not be left to a default.
     */
    private val wallMs: () -> Long,
    /**
     * A monotonic boot uptime in milliseconds: counts through deep sleep, never
     * steps within one boot, and restarts at zero on the next boot
     * ([MonotonicClock] — not `System.nanoTime()`, see the class KDoc).
     *
     * **No default, on purpose.** A default here is a default that a forgetful
     * assembly point inherits silently: `HubGraph` used to say `HubClock()`, and the
     * mockable `android.jar` answers `0` for `SystemClock.elapsedRealtime()` in a JVM
     * test — monotonic, standing still, so every test that measured elapsed time
     * through the inherited default passed without measuring anything. (That is what
     * `unitTests.isReturnDefaultValues` used to paper over; the switch is gone from
     * both `:core:data` and `:app` now, so an unwired framework call throws instead of
     * reading zero.) A required parameter turns a forgotten wiring site into a compile
     * error, and the one production site names [MonotonicClock] explicitly (`HubGraph`,
     * asserted by `ClockWiringTest`).
     */
    private val monotonicMs: () -> Long,
) {
    private class Sample(val epochMs: Long, val receivedAtMs: Long, val order: Long)

    private val lock = Any()

    /** Reservation counter: one per REST request, sampled before it is sent. */
    private var order: Long = 0L

    /** The newest accepted hub sample, or null until one arrives. */
    private var sample: Sample? = null

    /** The fallback's anchor: the wall reading and monotonic reading of first use. */
    private var fallback: Sample? = null

    /** Reserves an order for a REST request whose answer may carry `serverTime` ([observe]). */
    fun beginSample(): Long = synchronized(lock) {
        dropTimelinesTheDeviceLeft(monotonicMs())
        ++order
    }

    /**
     * Takes a hub timestamp as the clock's truth. [order] is the reservation a
     * REST request took before it was sent ([beginSample]); a heartbeat is a
     * fresh observation and reserves its own, so it always lands. An epoch that
     * is not a positive instant is not a sample (a hub that wrote nothing).
     */
    fun observe(epochMs: Long, order: Long = beginSample()) {
        if (epochMs <= 0L) return
        synchronized(lock) {
            val nowMs = monotonicMs()
            dropTimelinesTheDeviceLeft(nowMs)
            val current = sample
            if (current != null && order < current.order) return
            sample = Sample(epochMs, nowMs, order)
        }
    }

    /** The hub's clock as of now: the newest sample advanced monotonically, else the wall fallback. */
    fun now(): Long = synchronized(lock) {
        val monotonicNowMs = monotonicMs()
        dropTimelinesTheDeviceLeft(monotonicNowMs)
        val s = sample
        if (s != null) return s.epochMs + (monotonicNowMs - s.receivedAtMs)
        val anchor = fallback
            ?: Sample(wallMs(), monotonicNowMs, 0L).also { fallback = it }
        anchor.epochMs + (monotonicNowMs - anchor.receivedAtMs)
    }

    /**
     * The hub's instant, or `null` when this device has no sample.
     *
     * [now] answers with the device's wall clock when there is no sample, which is
     * right for an age ("5 minutes ago", measured for a human) and wrong for a
     * verdict. A verdict is a claim about the hub's work — "this session is busy",
     * "this meter is a record that may be erased" — and a device twenty minutes fast
     * turns a live meter into a zombie while one twenty minutes slow keeps a dead
     * meter pulsing. With no sample there is no claim to make: not `live`, not
     * `stale`, and not `none` either (which would quietly say "Stopped").
     *
     * So callers that claim read this and `SessionSummary.jobClaim(nowMs:)`, which
     * answers `null` — unknown — and the row falls back to what the session itself
     * says (`active` / `thinking`) plus the meter chip it already has. The `null` is
     * not a hedge: it is the honest answer, and it ends with the first answer that
     * carries a clock (`X-Hapi-Server-Time`, or `serverTime` from a hub older than
     * the header).
     *
     * Ages keep the wall-clock fallback ([now]): a relative time that is off by the
     * skew is a lesser evil than a blank one, and nothing acts on it.
     */
    val hubNowMs: Long? get() = synchronized(lock) {
        val monotonicNowMs = monotonicMs()
        dropTimelinesTheDeviceLeft(monotonicNowMs)
        val s = sample ?: return@synchronized null
        s.epochMs + (monotonicNowMs - s.receivedAtMs)
    }

    /** Whether a hub timestamp has been taken yet (false = [now] is the monotonic wall fallback). */
    val hasSample: Boolean get() = synchronized(lock) {
        dropTimelinesTheDeviceLeft(monotonicMs())
        sample != null
    }

    /**
     * Forget anything stamped on a timeline the device has left.
     *
     * The reading counts from boot and restarts at zero, so it moves backwards
     * only when the boot changed. A sample (or the fallback anchor) whose reading
     * the device can no longer reach is discarded rather than aged: ageing it
     * subtracts a later reading from an earlier one and answers a [now] behind
     * the heartbeats already read, which is a `live` meter that never expires.
     * Dropping the sample also drops the fallback anchored on the same boot, so
     * the next age re-anchors on this one.
     */
    private fun dropTimelinesTheDeviceLeft(monotonicNowMs: Long) {
        val s = sample
        if (s != null && monotonicNowMs < s.receivedAtMs) {
            sample = null
            fallback = null
            return
        }
        val anchor = fallback
        if (anchor != null && monotonicNowMs < anchor.receivedAtMs) fallback = null
    }
}
