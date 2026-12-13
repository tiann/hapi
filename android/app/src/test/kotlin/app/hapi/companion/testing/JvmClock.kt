package app.hapi.companion.testing

/**
 * The monotonic reading a JVM unit test hands to a component whose clock is a
 * **required** parameter, when the test is not about time at all.
 *
 * It is deliberately *not* `app.hapi.data.clock.MonotonicClock`: that one reads
 * `SystemClock.elapsedRealtime()`, which exists only on a device (or under
 * Robolectric). In a plain JVM test the mockable `android.jar` throws
 * `Method elapsedRealtime in android.os.SystemClock not mocked` — which is exactly
 * why `unitTests.isReturnDefaultValues` used to be switched on in
 * `app/build.gradle.kts`, and why it answered `0` for every reading: a monotonic
 * clock standing still, so a timing assertion could pass without time passing.
 *
 * `System.nanoTime()` is a real, step-free millisecond reading available everywhere.
 * It counts the time the CPU was awake rather than a boot uptime — the one
 * difference that cannot matter to a test that finishes in milliseconds, and the one
 * that would matter on a phone that spent the night asleep (which is why production
 * names `MonotonicClock` and not this).
 *
 * A test that *does* care about elapsed time passes its own reading instead — the
 * virtual scheduler's (`{ testScheduler.currentTime }`), as `:core:data`'s suites do.
 */
internal object JvmClock {
    /** A monotonic millisecond reading, safe in a plain JVM test. */
    val monotonicMs: () -> Long = { System.nanoTime() / 1_000_000 }
}
