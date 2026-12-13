@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.data.sse

import app.hapi.data.api.ApiError
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

class VisibilityReporterTest {

    @Test
    fun `reports foreground and background flips to every tracked subscription`() = runTest {
        val calls = mutableListOf<Pair<String, String>>()
        val reporter = VisibilityReporter(
            setVisibility = { id, vis -> calls += id to vis },
            scope = backgroundScope,
        )
        reporter.onHandshake(SseSubscriptionKey.Global, "sub-g")
        reporter.onHandshake(SseSubscriptionKey.Session("s-1"), "sub-s")
        runCurrent()

        reporter.setForeground(false)
        runCurrent()
        assertEquals(setOf("sub-g" to "hidden", "sub-s" to "hidden"), calls.toSet())

        calls.clear()
        reporter.setForeground(true)
        runCurrent()
        assertEquals(setOf("sub-g" to "visible", "sub-s" to "visible"), calls.toSet())
    }

    @Test
    fun `reports hidden immediately when handshake lands after the app already backgrounded`() = runTest {
        val calls = mutableListOf<Pair<String, String>>()
        val reporter = VisibilityReporter(
            setVisibility = { id, vis -> calls += id to vis },
            scope = backgroundScope,
        )
        // App went to background before the in-flight connection handshaked
        // (its URL carried visibility=visible): without reporting hidden on
        // handshake, a hold=true stream would never start its hidden countdown.
        reporter.setForeground(false)
        runCurrent()
        assertEquals(emptyList(), calls)

        reporter.onHandshake(SseSubscriptionKey.Global, "sub-late")
        runCurrent()
        assertEquals(listOf("sub-late" to "hidden"), calls)
    }

    @Test
    fun `prunes dead subscriptions on 404 without retrying`() = runTest {
        val calls = mutableListOf<Pair<String, String>>()
        val reporter = VisibilityReporter(
            setVisibility = { id, vis ->
                calls += id to vis
                if (id == "sub-dead") throw ApiError(404, "not found")
            },
            scope = backgroundScope,
        )
        reporter.onHandshake(SseSubscriptionKey.Global, "sub-dead")
        runCurrent()

        reporter.setForeground(false)
        advanceTimeBy(10_000)
        runCurrent()
        assertEquals(listOf("sub-dead" to "hidden"), calls)
        assertTrue(reporter.activeSubscriptionIds().isEmpty())

        calls.clear()
        reporter.setForeground(true)
        runCurrent()
        assertEquals(emptyList(), calls)
    }

    @Test
    fun `prunes unauthorized subscriptions on 401 without retrying`() = runTest {
        val calls = mutableListOf<Pair<String, String>>()
        val reporter = VisibilityReporter(
            setVisibility = { id, vis ->
                calls += id to vis
                throw ApiError(401, "unauthorized")
            },
            scope = backgroundScope,
        )
        reporter.onHandshake(SseSubscriptionKey.Global, "sub-unauth")
        runCurrent()

        reporter.setForeground(false)
        advanceTimeBy(10_000)
        runCurrent()
        assertEquals(listOf("sub-unauth" to "hidden"), calls)
        assertTrue(reporter.activeSubscriptionIds().isEmpty())
    }

    @Test
    fun `switching 20 sessions keeps at most 2 active slots and posts at most twice on background`() = runTest {
        val calls = mutableListOf<Pair<String, String>>()
        val reporter = VisibilityReporter(
            setVisibility = { id, vis -> calls += id to vis },
            scope = backgroundScope,
        )

        reporter.onHandshake(SseSubscriptionKey.Global, "sub-global")
        for (i in 1..20) {
            reporter.onHandshake(SseSubscriptionKey.Session("s-$i"), "sub-s-$i")
            assertTrue(
                reporter.activeSubscriptionIds().size <= 2,
                "active subscription count must never exceed 2 (step $i)",
            )
        }
        assertEquals(setOf("sub-global", "sub-s-20"), reporter.activeSubscriptionIds())

        reporter.setForeground(false)
        runCurrent()

        assertEquals(2, calls.size)
        assertEquals(
            setOf("sub-global" to "hidden", "sub-s-20" to "hidden"),
            calls.toSet(),
        )
    }

    @Test
    fun `onUnsubscribe and onClose clear only matching entry without wiping a newer session`() = runTest {
        val calls = mutableListOf<Pair<String, String>>()
        val reporter = VisibilityReporter(
            setVisibility = { id, vis -> calls += id to vis },
            scope = backgroundScope,
        )

        reporter.onHandshake(SseSubscriptionKey.Global, "sub-global")
        reporter.onHandshake(SseSubscriptionKey.Session("s-1"), "sub-s-1")
        // Newer session replaces the Session slot before s-1's late close/unsubscribe arrives.
        reporter.onHandshake(SseSubscriptionKey.Session("s-2"), "sub-s-2")

        reporter.onClose("sub-s-1")
        reporter.onUnsubscribe(SseSubscriptionKey.Session("s-1"))
        assertEquals(setOf("sub-global", "sub-s-2"), reporter.activeSubscriptionIds())

        // Unsubscribing the active session leaves only Global.
        reporter.onUnsubscribe(SseSubscriptionKey.Session("s-2"))
        assertEquals(setOf("sub-global"), reporter.activeSubscriptionIds())

        reporter.setForeground(false)
        runCurrent()
        assertEquals(listOf("sub-global" to "hidden"), calls)
    }

    @Test
    fun `switching 20 sessions through SseEngine posts at most 2 hidden and 0 stale visible after hold close`() = runTest {
        val calls = mutableListOf<Pair<String, String>>()
        val reporter = VisibilityReporter(
            setVisibility = { id, vis -> calls += id to vis },
            scope = backgroundScope,
        )
        val transport = FakeSseTransport()
        val engine = SseEngine(
            baseUrl = "https://hub.example.com",
            transport = transport,
            tokenProvider = { "jwt-1" },
            scope = backgroundScope,
            nowMs = { testScheduler.currentTime },
            onConnectionClosed = { _, subscriptionId -> reporter.onClose(subscriptionId) },
            onUnsubscribed = reporter::onUnsubscribe,
        )

        val globalCollector = backgroundScope.launch {
            engine.events(SseSubscriptionKey.Global).collect { event ->
                if (event is EngineEvent.Handshake) {
                    reporter.onHandshake(SseSubscriptionKey.Global, event.subscriptionId)
                }
            }
        }
        runCurrent()
        engine.subscribe(SseSubscriptionKey.Global)
        val globalConn = transport.opened.receive()
        globalConn.handshake(subscriptionId = "sub-global")
        runCurrent()

        var lastSessionConn: FakeSseTransport.FakeConnection? = null
        var lastSessionCollector = globalCollector
        for (i in 1..20) {
            val sessionKey = SseSubscriptionKey.Session("s-$i")
            val collector = backgroundScope.launch {
                engine.events(sessionKey).collect { event ->
                    if (event is EngineEvent.Handshake) {
                        reporter.onHandshake(sessionKey, event.subscriptionId)
                    }
                }
            }
            runCurrent()
            engine.subscribe(sessionKey)
            val conn = transport.opened.receive()
            conn.handshake(subscriptionId = "sub-s-$i")
            runCurrent()
            assertTrue(reporter.activeSubscriptionIds().size <= 2)

            if (i < 20) {
                engine.unsubscribe(sessionKey)
                collector.cancel()
                runCurrent()
            } else {
                lastSessionConn = conn
                lastSessionCollector = collector
            }
        }

        // Background: only Global + session 20 should be reported.
        engine.setLifecycleForeground(false)
        reporter.setForeground(false)
        runCurrent()
        assertEquals(2, calls.size)
        assertEquals(setOf("sub-global" to "hidden", "sub-s-20" to "hidden"), calls.toSet())

        // Hub closes both held connections after hidden countdown.
        globalConn.finish()
        lastSessionConn!!.finish()
        runCurrent()
        assertTrue(reporter.activeSubscriptionIds().isEmpty())

        // Returning to foreground must not blast stale visible POSTs to dead ids.
        calls.clear()
        engine.setLifecycleForeground(true)
        reporter.setForeground(true)
        runCurrent()
        assertEquals(emptyList(), calls)

        lastSessionCollector.cancel()
        globalCollector.cancel()
    }

    @Test
    fun `hidden retries transient IOException and 429 then succeeds`() = runTest {
        val calls = mutableListOf<Pair<String, String>>()
        val attemptTimes = mutableListOf<Long>()
        val reporter = VisibilityReporter(
            setVisibility = { id, vis ->
                calls += id to vis
                attemptTimes += testScheduler.currentTime
                when (calls.size) {
                    1 -> throw IOException("network reset")
                    2 -> throw ApiError(429, "too many requests")
                    else -> Unit
                }
            },
            scope = backgroundScope,
        )
        reporter.onHandshake(SseSubscriptionKey.Global, "sub-g")
        runCurrent()

        reporter.setForeground(false)
        runCurrent()
        assertEquals(1, calls.size)

        advanceTimeBy(399)
        runCurrent()
        assertEquals(1, calls.size)

        advanceTimeBy(1)
        runCurrent()
        assertEquals(2, calls.size)

        advanceTimeBy(1_199)
        runCurrent()
        assertEquals(2, calls.size)

        advanceTimeBy(1)
        runCurrent()
        assertEquals(3, calls.size)
        assertEquals(listOf(0L, 400L, 1_600L), attemptTimes)
        assertEquals(setOf("sub-g"), reporter.activeSubscriptionIds())
    }

    @Test
    fun `hidden retries 5xx up to 2 times and stops when exhausted`() = runTest {
        var attempts = 0
        val reporter = VisibilityReporter(
            setVisibility = { _, _ ->
                attempts += 1
                throw ApiError(503, "service unavailable")
            },
            scope = backgroundScope,
        )
        reporter.onHandshake(SseSubscriptionKey.Global, "sub-g")
        runCurrent()

        reporter.setForeground(false)
        advanceTimeBy(10_000)
        runCurrent()

        // 1 initial attempt + 2 retries = 3 total attempts.
        assertEquals(3, attempts)
        // Transient 5xx keeps the subscription tracked until close/404.
        assertEquals(setOf("sub-g"), reporter.activeSubscriptionIds())
    }

    @Test
    fun `hidden enforces 5s timeout per attempt and retries on timeout`() = runTest {
        val attemptTimes = mutableListOf<Long>()
        val reporter = VisibilityReporter(
            setVisibility = { _, _ ->
                attemptTimes += testScheduler.currentTime
                if (attemptTimes.size == 1) {
                    // Hang past the 5s timeout.
                    delay(30_000)
                }
            },
            scope = backgroundScope,
        )
        reporter.onHandshake(SseSubscriptionKey.Global, "sub-g")
        runCurrent()

        reporter.setForeground(false)
        runCurrent()
        assertEquals(listOf(0L), attemptTimes)

        // Still hanging at 4_999ms.
        advanceTimeBy(4_999)
        runCurrent()
        assertEquals(listOf(0L), attemptTimes)

        // Timed out at 5_000ms; retry fires after 400ms backoff at 5_400ms.
        advanceTimeBy(401)
        runCurrent()
        assertEquals(listOf(0L, 5_400L), attemptTimes)
    }

    @Test
    fun `foreground flip cancels pending hidden retry so stale hidden never fires after visible`() = runTest {
        val calls = mutableListOf<Pair<String, String>>()
        val reporter = VisibilityReporter(
            setVisibility = { id, vis ->
                calls += id to vis
                if (vis == "hidden") throw IOException("transient drop")
            },
            scope = backgroundScope,
        )
        reporter.onHandshake(SseSubscriptionKey.Global, "sub-g")
        runCurrent()

        reporter.setForeground(false)
        runCurrent()
        assertEquals(listOf("sub-g" to "hidden"), calls)

        // Return to foreground mid-backoff before the 400ms retry fires.
        advanceTimeBy(100)
        reporter.setForeground(true)
        advanceTimeBy(10_000)
        runCurrent()

        assertEquals(listOf("sub-g" to "hidden", "sub-g" to "visible"), calls)
    }
}
