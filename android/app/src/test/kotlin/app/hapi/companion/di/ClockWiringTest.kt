package app.hapi.companion.di

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import app.hapi.data.auth.AuthEvents
import app.hapi.data.auth.InMemoryCredentialStore
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * **A forgotten clock must be a red build, not a silent green one.**
 *
 * The failure this guards against is not a wrong answer, it is a test suite that
 * cannot see the question. The mockable `android.jar` answers
 * `SystemClock.elapsedRealtime()` with `0` in a plain JVM test — it throws instead,
 * now that `unitTests.isReturnDefaultValues` is gone from both modules, but either
 * way no test measures a clock it did not pass. So a clock a wiring site *forgot* to
 * pass — because the parameter had a default — read as a monotonic clock standing
 * still: every deadline trivially met, every "idle for N seconds" rule trivially
 * satisfied, and every assertion about elapsed time passing without any time
 * elapsing. `HubGraph` shipped exactly that (`HubClock()`, plus its own
 * `System.nanoTime()` default, a second monotonic domain in the same graph).
 *
 * So the guarantee is built in two halves:
 *
 * 1. **Required parameters** — `HubClock`, `SseEngine`, `UsageQuotaStore` and
 *    `HubGraph` have no clock default any more, which makes a forgotten wiring site
 *    fail to compile. That is the primary net; this test cannot see a compile
 *    error, so it asserts the *absence of the defaults that would hide it* instead
 *    (a default re-added later is green at compile time and green in every test —
 *    the exact regression this file exists to catch).
 * 2. **This assembly assertion** — the one production assembly point (`AppGraph`)
 *    names `MonotonicClock::nowMs`, `HubGraph` derives every reading under it from
 *    that one parameter, and the hub clock measurably ages on it at runtime.
 *
 * Source scans follow `NavigationExportWiringTest`'s precedent (it guards the three
 * root `sessionExport` call sites the same way): the claim is about a call site, and
 * a call site has no type to assert on.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class ClockWiringTest {
    private val context get() = ApplicationProvider.getApplicationContext<Context>()

    private val hubUrl = "https://clock-wiring.example.test"

    /** Repository root, reached the way every fixture-reading suite here reaches it. */
    private fun repoRoot(): File =
        File(checkNotNull(System.getProperty("hapi.fixtures.dir"))).parentFile.parentFile

    private fun source(relative: String): String = repoRoot().resolve(relative).readText()

    /**
     * The file with comment lines dropped: the KDoc of these files *talks about*
     * `System.nanoTime()` and `MonotonicClock` at length (that is the point of the
     * KDoc), and a grep over raw text would either forbid the explanation or accept
     * a disabled line. What matters is the code.
     */
    private fun code(text: String): String = text.lineSequence()
        .filterNot { line ->
            val t = line.trimStart()
            t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")
        }
        .joinToString("\n")

    private fun hubGraphSource() = code(source("android/app/src/main/kotlin/app/hapi/companion/di/HubGraph.kt"))
    private fun appGraphSource() = code(source("android/app/src/main/kotlin/app/hapi/companion/di/AppGraph.kt"))
    private fun dataSource(file: String) =
        code(source("android/core/data/src/main/kotlin/app/hapi/data/$file"))

    @Test
    fun `the production assembly names one clock and no default can hide it`() {
        // AppGraph is the only place a HubGraph is built for a device.
        assertTrue(
            Regex("""\bnowMs\s*=\s*MonotonicClock\s*::\s*nowMs\s*,""").containsMatchIn(appGraphSource()),
            "AppGraph must hand HubGraph MonotonicClock::nowMs (a boot uptime that counts through deep sleep)",
        )

        val graph = hubGraphSource()
        assertFalse(
            Regex("""private\s+val\s+nowMs\s*:\s*\(\)\s*->\s*Long\s*=""").containsMatchIn(graph),
            "HubGraph's clock must stay required: a default is what a forgotten wiring site inherits",
        )
        assertTrue(
            Regex("""monotonicMs\s*=\s*nowMs\s*,""").containsMatchIn(graph),
            "HubClock must age hub samples on HubGraph's own reading, not on a default",
        )
        assertTrue(
            Regex("""\bnowMs\s*=\s*nowMs\s*,""").containsMatchIn(graph),
            "SseEngine must measure idle time on HubGraph's own reading",
        )
        assertTrue(
            Regex("""UsageQuotaStore\(\s*session\.api\s*,\s*scope\s*,\s*nowMs\s*\)""").containsMatchIn(graph),
            "the quota cache's stale windows must be measured on HubGraph's own reading",
        )
        // One reading, one domain: a second monotonic source at the assembly point is how
        // a sample stamped on one timeline came to be aged on another.
        assertFalse(graph.contains("System.nanoTime"), "HubGraph must not keep a second monotonic domain")
        assertFalse(graph.contains("elapsedRealtime"), "only MonotonicClock names the framework reading")
    }

    @Test
    fun `the data layer's clocks are required parameters, never defaults`() {
        for ((file, param) in listOf(
            "clock/HubClock.kt" to "monotonicMs",
            "sse/SseEngine.kt" to "nowMs",
            "store/UsageQuotaStore.kt" to "nowMs",
        )) {
            val text = dataSource(file)
            assertFalse(
                Regex("""\b$param\s*:\s*\(\)\s*->\s*Long\s*=""").containsMatchIn(text),
                "$file: $param must be a required parameter (a default reads 0 in every JVM test)",
            )
            assertFalse(
                text.contains("MonotonicClock"),
                "$file: no clock default and no framework reading inside the data layer — the assembly point passes one",
            )
        }
        // The two convenience constructors that used to skip the clock must forward it.
        assertTrue(
            Regex("""nowMs\s*=\s*nowMs\s*,""").containsMatchIn(dataSource("store/UsageQuotaStore.kt")),
            "UsageQuotaStore's api/scope constructor must forward the clock",
        )
        assertTrue(
            Regex("""nowMs\s*=\s*nowMs\s*,""").containsMatchIn(dataSource("sse/SseEngine.kt")),
            "SseEngine's baseUrl constructor must forward the clock",
        )
    }

    @Test
    fun `monotonic clock is the only place the data layer reads the framework uptime`() {
        val root = repoRoot().resolve("android/core/data/src/main/kotlin")
        val readers = root.walkTopDown()
            .filter { it.isFile && it.extension == "kt" }
            .filter { "SystemClock" in code(it.readText()) }
            .map { it.relativeTo(root).path }
            .toList()
        assertEquals(listOf("app/hapi/data/clock/MonotonicClock.kt"), readers, "one reader, or the readings are in two domains")
    }

    @Test
    fun `the hub clock ages samples on the reading the graph was handed`() {
        // The behavioural half: a graph wired to a stub (`{ 0L }`, or the old
        // `System.nanoTime()` default) answers an epoch that never advances, and this
        // fails on the number rather than on a source line.
        var reading = 1_000L
        HubGraph(
            hubUrl = hubUrl,
            credentialStore = InMemoryCredentialStore(),
            authEvents = AuthEvents { _, _ -> },
            context = context,
            nowMs = { reading },
        ).use { graph ->
            graph.hubClock.observe(5_000_000L) // a hub epoch sampled when the reading was 1_000
            reading = 4_000L // three seconds of hub time later, by the injected reading
            assertEquals(
                5_003_000L,
                graph.hubClock.now(),
                "the hub clock must advance with the reading HubGraph was handed",
            )
            assertEquals(5_003_000L, graph.hubClock.hubNowMs, "a sampled clock must be able to claim")
            assertTrue(graph.hubClock.hasSample, "the sample was accepted")
        }
    }
}
