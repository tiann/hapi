package app.hapi.data.clock

import android.os.SystemClock

/**
 * The one monotonic reading this app measures elapsed time on:
 * `SystemClock.elapsedRealtime()`.
 *
 * Three properties matter here, and they are the reason this is a single entry
 * point rather than a lambda copied into every constructor default:
 *
 * 1. **It counts through deep sleep** (`CLOCK_BOOTTIME`). `System.nanoTime()`
 *    does not: it is the time the CPU was awake. A phone locked overnight wakes
 *    with a `nanoTime()` that advanced by a few minutes while the hub — and the
 *    wall clock — advanced by eight hours. A hub epoch aged on that reading is
 *    eight hours behind, so a meter the hub stopped touching before the user
 *    went to sleep still reads `live` in the morning, and `· stale` never
 *    appears (`HubClock`).
 * 2. **It counts from boot, not from an arbitrary origin.** The value is a boot
 *    uptime in milliseconds: a device twenty days up reports ~1.7e9, where
 *    `nanoTime()` would report milliseconds since some unspecified moment (the
 *    JVM's process start on Android). The two are *different domains* and must
 *    never be mixed: a sample stamped with one and aged with the other is off by
 *    roughly a whole boot, which turns every `live` meter `stale` at once.
 *    Everything that stamps or ages a sample reads this same source.
 * 3. **It goes back to zero after a reboot.** Uptime restarts, so a reading
 *    below a sample's is proof that the boot changed; `HubClock` drops such a
 *    sample instead of ageing it (`HubClock` KDoc, `HubClockTest`).
 *
 * It is read through an injectable `() -> Long` everywhere it is used
 * ([HubClock], `SseEngine`, `UsageQuotaStore`, `HubGraph`), and **that parameter
 * has no default in any of them**: tests drive elapsed time by hand, and the one
 * production assembly point (`HubGraph` in `:app`) names this object explicitly.
 * A default was the bug this replaced — a forgetful wiring site kept it, and a
 * JVM unit test has no Android runtime, so the mockable `android.jar` answered
 * `0` for every reading: monotonic, standing still, and every assertion about
 * elapsed time passed without any time elapsing. (`unitTests.isReturnDefaultValues`
 * is what let it answer instead of throwing; neither `:core:data` nor `:app` sets it
 * any more, and this object is the reason they can afford not to: tests hand in their
 * own reading or `JvmClock`'s `System.nanoTime()`, never a framework default.) A
 * required parameter makes the omission a compile error (asserted by
 * `ClockWiringTest` in `:app`).
 *
 * This object is the only writer of [nowMs] in production; nothing else should
 * call `SystemClock.elapsedRealtime()` directly, or the two readings become two
 * domains again (property 2).
 */
object MonotonicClock {
    /** Milliseconds since boot, sleep included (`CLOCK_BOOTTIME`). */
    fun nowMs(): Long = SystemClock.elapsedRealtime()
}
