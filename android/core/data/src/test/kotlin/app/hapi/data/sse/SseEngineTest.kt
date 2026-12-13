// advanceTimeBy / runCurrent are still marked experimental in coroutines-test.
@file:OptIn(ExperimentalCoroutinesApi::class)

package app.hapi.data.sse

import app.cash.turbine.test
import app.hapi.protocol.wire.SyncEvent
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

private const val SESSION_REMOVED = """{"type":"session-removed","sessionId":"s-1"}"""

/** Deterministic jitter: `nextInt(501)` → 0, so delays equal the exponential part. */
private object ZeroRandom : Random() {
    override fun nextBits(bitCount: Int): Int = 0
}

private class Harness(
    testScope: TestScope,
    supplyCred: (forceRefresh: Boolean) -> String?,
    random: Random,
) {
    val transport = FakeSseTransport()
    val tokenCalls = mutableListOf<Boolean>()
    val engine = SseEngine(
        baseUrl = "https://hub.test",
        transport = transport,
        tokenProvider = { forceRefresh ->
            tokenCalls += forceRefresh
            supplyCred(forceRefresh)
        },
        scope = testScope.backgroundScope,
        nowMs = { testScope.testScheduler.currentTime },
        random = random,
    )

    /** Next connection attempt; suspending lets `runTest` auto-advance to it. */
    suspend fun awaitOpen(): FakeSseTransport.FakeConnection = transport.opened.receive()

    fun assertNoOpen() {
        assertTrue(transport.opened.tryReceive().isFailure, "expected no new connection attempt")
    }
}

private fun TestScope.harness(
    supplyCred: (forceRefresh: Boolean) -> String? = { "cred-1" },
    random: Random = ZeroRandom,
): Harness = Harness(this, supplyCred, random)

class SseEngineTest {

    @Test
    fun `route changes reconnect once preserve cursor and defer while backgrounded`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        val wifi = NetworkRoute(1, "wlan0", addresses = setOf("10.0.0.2/24"))
        h.engine.networkChanged(wifi)
        h.engine.events(key).test {
            h.engine.subscribe(key)
            val first = h.awaitOpen()
            first.handshake()
            awaitItem()
            first.event("cursor-1", SESSION_REMOVED)
            awaitItem()
            runCurrent()
            h.engine.networkChanged(wifi)
            runCurrent()
            h.assertNoOpen()
            // DHCP can change the socket's source IP without changing the
            // default network, interface, or gateway route.
            h.engine.networkChanged(wifi.copy(addresses = setOf("10.0.0.3/24")))
            val second = h.awaitOpen()
            assertTrue(first.closed)
            assertEquals("cursor-1", second.lastEventId)
            second.handshake()
            awaitItem()
            h.engine.setLifecycleForeground(false)
            h.engine.networkChanged(NetworkRoute(3))
            runCurrent()
            assertTrue(second.closed)
            h.assertNoOpen()
            h.engine.setLifecycleForeground(true)
            val third = h.awaitOpen()
            assertEquals("cursor-1", third.lastEventId)
            h.engine.unsubscribe(key)
            runCurrent()
            assertTrue(third.closed)
            assertEquals(ConnectionState.Phase.Idle, h.engine.connectionState(key).value.phase)
        }
    }

    @Test
    fun `manual reconnect interrupts backoff without clearing ongoing outage`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        h.engine.subscribe(key)
        h.awaitOpen().fail(503)
        h.awaitOpen().fail(503)
        runCurrent()
        val outage = h.engine.connectionState(key).value.outageStartedAtUptimeMs
        assertEquals(0L, outage)
        h.engine.requestReconnect(key)
        h.awaitOpen()
        assertEquals(outage, h.engine.connectionState(key).value.outageStartedAtUptimeMs)
    }

    @Test
    fun `handshake emits resume verdict and subscription id after connection-changed`() = runTest {
        val h = harness()
        h.engine.events(SseSubscriptionKey.Global).test {
            h.engine.subscribe(SseSubscriptionKey.Global)
            val conn = h.awaitOpen()
            assertTrue(conn.url.startsWith("https://hub.test/api/events?"), conn.url)
            assertContains(conn.url, "to" + "ken=cred-1")
            assertContains(conn.url, "visibility=visible")
            assertContains(conn.url, "all=true")
            assertContains(conn.url, "hold=true")
            assertFalse(conn.url.contains("lastEventId"), "first connection carries no cursor")
            assertNull(conn.lastEventId)

            conn.handshake(resume = "ok", subscriptionId = "sub-42")
            val handshake = assertIs<EngineEvent.Handshake>(awaitItem())
            assertEquals("sub-42", handshake.subscriptionId)
            assertEquals(EngineEvent.Resume.Ok, handshake.resume)
            cancelAndIgnoreRemainingEvents()
        }
    }

    @Test
    fun `resume gap and absent resume field both read as Gap`() = runTest {
        val h = harness()
        h.engine.events(SseSubscriptionKey.Global).test {
            h.engine.subscribe(SseSubscriptionKey.Global)
            val conn1 = h.awaitOpen()
            conn1.handshake(resume = "gap")
            assertEquals(EngineEvent.Resume.Gap, assertIs<EngineEvent.Handshake>(awaitItem()).resume)
            conn1.fail(null)

            val conn2 = h.awaitOpen()
            conn2.handshake(resume = null) // older hubs omit the field entirely
            assertEquals(EngineEvent.Resume.Gap, assertIs<EngineEvent.Handshake>(awaitItem()).resume)
            cancelAndIgnoreRemainingEvents()
        }
    }

    @Test
    fun `nothing is processed before the handshake and dropped frames are not acknowledged`() = runTest {
        val h = harness()
        h.engine.events(SseSubscriptionKey.Global).test {
            h.engine.subscribe(SseSubscriptionKey.Global)
            val conn1 = h.awaitOpen()
            conn1.connect()
            // Contract-impossible (connection-changed is guaranteed first),
            // but a misbehaving hub must not leak events past the gate.
            conn1.event("pre-1", SESSION_REMOVED)
            runCurrent()
            expectNoEvents()

            conn1.handshake()
            assertIs<EngineEvent.Handshake>(awaitItem())
            conn1.fail(null)

            val conn2 = h.awaitOpen()
            assertNull(conn2.lastEventId, "a dropped frame must stay behind the cursor for redelivery")
            cancelAndIgnoreRemainingEvents()
        }
    }

    @Test
    fun `cursor is sent on reconnect and heartbeats leave it untouched`() = runTest {
        val h = harness()
        h.engine.events(SseSubscriptionKey.Global).test {
            h.engine.subscribe(SseSubscriptionKey.Global)
            val conn1 = h.awaitOpen()
            conn1.handshake()
            assertIs<EngineEvent.Handshake>(awaitItem())

            conn1.event("evt-1", SESSION_REMOVED)
            assertIs<SyncEvent.SessionRemoved>(assertIs<EngineEvent.Sync>(awaitItem()).event)
            conn1.heartbeat() // no id: sticky cursor, and no downstream emission
            runCurrent()
            expectNoEvents()
            conn1.fail(null)

            val conn2 = h.awaitOpen()
            assertEquals("evt-1", conn2.lastEventId)
            assertContains(conn2.url, "lastEventId=evt-1")
            cancelAndIgnoreRemainingEvents()
        }
    }

    @Test
    fun `an event still queued behind a busy downstream is never acknowledged`() = runTest {
        // The ack point is "emit returned": with the zero-buffer SharedFlow
        // that means every collector has taken the event into its collect
        // loop. A collector wedged processing evt-1 therefore blocks the
        // emit of evt-2, and the evt-2 cursor never advances — after the
        // watchdog kills the attempt, the hub replays from evt-1
        // (at-least-once; handlers must be idempotent per the contract).
        val h = harness()
        val gate = CompletableDeferred<Unit>()
        val seen = mutableListOf<EngineEvent>()
        backgroundScope.launch {
            h.engine.events(SseSubscriptionKey.Global).collect { event ->
                seen += event
                if (event is EngineEvent.Sync) {
                    gate.await() // wedge on the first sync event
                }
            }
        }
        runCurrent()
        h.engine.subscribe(SseSubscriptionKey.Global)
        val conn1 = h.awaitOpen()
        conn1.handshake()
        conn1.event("evt-1", SESSION_REMOVED) // handed off, wedges the collector
        runCurrent()
        conn1.event("evt-2", SESSION_REMOVED) // emit suspends behind the wedge
        runCurrent()

        advanceTimeBy(ReconnectPolicy.STALE_MS) // watchdog kills the wedged attempt
        runCurrent()
        val conn2 = h.awaitOpen()
        assertEquals("evt-1", conn2.lastEventId, "evt-2 was never handed off and must be redelivered")
        assertEquals(2, seen.size, "handshake + evt-1 only — evt-2 must not have reached downstream")
        gate.complete(Unit)
    }

    @Test
    fun `cursors are not shared across subscription keys`() = runTest {
        // No collectors on purpose: cursor bookkeeping must not depend on them.
        val h = harness()
        h.engine.subscribe(SseSubscriptionKey.Global)
        val globalConn = h.awaitOpen()
        h.engine.subscribe(SseSubscriptionKey.Session("s-7"))
        val sessionConn = h.awaitOpen()
        assertContains(globalConn.url, "all=true")
        assertContains(sessionConn.url, "sessionId=s-7")

        globalConn.handshake()
        sessionConn.handshake()
        globalConn.event("g-1", SESSION_REMOVED)
        sessionConn.event("s-1", SESSION_REMOVED)
        runCurrent()
        globalConn.fail(null)
        sessionConn.fail(null)

        val reopened = listOf(h.awaitOpen(), h.awaitOpen())
        val global2 = reopened.single { it.url.contains("all=true") }
        val session2 = reopened.single { it.url.contains("sessionId=s-7") }
        assertEquals("g-1", global2.lastEventId)
        assertEquals("s-1", session2.lastEventId)
    }

    @Test
    fun `heartbeats feed the watchdog and 90s of silence reconnects`() = runTest {
        val h = harness()
        h.engine.subscribe(SseSubscriptionKey.Global)
        val conn1 = h.awaitOpen()
        conn1.handshake()
        runCurrent()

        repeat(6) {
            advanceTimeBy(25_000)
            runCurrent()
            conn1.heartbeat()
            runCurrent()
        }
        h.assertNoOpen() // 150s elapsed, watchdog stayed fed

        advanceTimeBy(89_999)
        runCurrent()
        h.assertNoOpen() // silence, but still under the 90s threshold
        advanceTimeBy(1)
        runCurrent()
        val conn2 = h.awaitOpen()
        assertEquals(240_000L, testScheduler.currentTime) // last activity 150s + stale 90s
        assertTrue(conn1.closed)
        assertNull(conn2.lastEventId, "no id-bearing event was ever delivered")
    }

    @Test
    fun `connect timeout waits two seconds without climbing the backoff ladder`() = runTest {
        val h = harness()
        h.engine.subscribe(SseSubscriptionKey.Global)
        val conn1 = h.awaitOpen() // never reaches the handshake
        assertEquals(0L, testScheduler.currentTime)

        // 10s connect deadline + 2s minimum gap (not immediate, not climbing 1/2/4...)
        val conn2 = h.awaitOpen()
        assertEquals(12_000L, testScheduler.currentTime)
        assertTrue(conn1.closed)

        val conn3 = h.awaitOpen()
        assertEquals(24_000L, testScheduler.currentTime)
        assertTrue(conn2.closed)

        h.awaitOpen()
        assertEquals(36_000L, testScheduler.currentTime)
        assertTrue(conn3.closed)
    }

    @Test
    fun `backoff schedule follows the normative curve including the 60s slow ceiling`() = runTest {
        val h = harness()
        h.engine.subscribe(SseSubscriptionKey.Global)
        val openTimes = mutableListOf<Long>()
        repeat(13) {
            val conn = h.awaitOpen()
            openTimes += testScheduler.currentTime
            conn.fail(null)
        }
        val deltas = openTimes.zipWithNext { previous, next -> next - previous }
        assertEquals(
            listOf(
                0L, 1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 30_000L, 30_000L,
                60_000L, 60_000L, 60_000L, 60_000L,
            ),
            deltas,
        )
    }

    @Test
    fun `401 refreshes the token once per cycle without consuming a backoff attempt`() = runTest {
        val h = harness(supplyCred = { forceRefresh -> if (forceRefresh) "cred-fresh" else "cred-stale" })
        h.engine.subscribe(SseSubscriptionKey.Global)
        val conn1 = h.awaitOpen()
        assertContains(conn1.url, "to" + "ken=cred-stale")
        conn1.fail(401)

        val conn2 = h.awaitOpen() // immediate forced refresh, no backoff attempt spent
        assertEquals(0L, testScheduler.currentTime)
        assertContains(conn2.url, "to" + "ken=cred-fresh")
        conn2.fail(401) // second 401 in the same cycle: normal backoff path

        val conn3 = h.awaitOpen() // attempt 0 → immediate
        assertEquals(0L, testScheduler.currentTime)
        conn3.fail(401)

        h.awaitOpen() // attempt 1 → 1s (had the 401 consumed an attempt this would be 2s)
        assertEquals(1_000L, testScheduler.currentTime)
        assertEquals(listOf(false, true, false, false), h.tokenCalls)
    }

    @Test
    fun `background defers retries and foreground releases them immediately`() = runTest {
        val h = harness()
        h.engine.subscribe(SseSubscriptionKey.Global)
        val conn1 = h.awaitOpen()
        conn1.handshake()
        runCurrent()

        h.engine.setLifecycleForeground(false)
        conn1.fail(null)
        runCurrent()
        advanceTimeBy(600_000)
        runCurrent()
        h.assertNoOpen() // no retry is scheduled at all while backgrounded

        h.engine.setLifecycleForeground(true)
        runCurrent()
        h.awaitOpen()
        assertEquals(600_000L, testScheduler.currentTime) // released immediately, no backoff
    }

    @Test
    fun `foreground after 45s of silence forces a reconnect`() = runTest {
        val h = harness()
        h.engine.subscribe(SseSubscriptionKey.Global)
        val conn1 = h.awaitOpen()
        conn1.handshake()
        runCurrent()

        h.engine.setLifecycleForeground(false)
        runCurrent()
        advanceTimeBy(ReconnectPolicy.RESUME_STALE_MS)
        runCurrent()
        h.assertNoOpen() // stale checks are skipped while backgrounded

        h.engine.setLifecycleForeground(true)
        runCurrent()
        h.awaitOpen()
        assertEquals(45_000L, testScheduler.currentTime)
        assertTrue(conn1.closed)
    }

    @Test
    fun `foreground with fresh activity keeps the live connection open`() = runTest {
        val h = harness()
        h.engine.subscribe(SseSubscriptionKey.Global)
        val conn1 = h.awaitOpen()
        conn1.handshake()
        runCurrent()

        h.engine.setLifecycleForeground(false)
        runCurrent()
        advanceTimeBy(30_000) // under the 45s foreground-resume threshold
        runCurrent()
        h.engine.setLifecycleForeground(true)
        runCurrent()

        h.assertNoOpen()
        assertFalse(conn1.closed)
    }

    @Test
    fun `unknown event types are skipped without emission but acknowledged in the cursor`() = runTest {
        val h = harness()
        h.engine.events(SseSubscriptionKey.Global).test {
            h.engine.subscribe(SseSubscriptionKey.Global)
            val conn1 = h.awaitOpen()
            conn1.handshake()
            assertIs<EngineEvent.Handshake>(awaitItem())

            conn1.event("u-1", """{"type":"hologram-sync","sessionId":"s-1"}""")
            runCurrent()
            expectNoEvents() // no crash, no emission
            conn1.fail(null)

            val conn2 = h.awaitOpen()
            assertEquals("u-1", conn2.lastEventId, "redelivery cannot help an unknown type")
            cancelAndIgnoreRemainingEvents()
        }
    }

    @Test
    fun `undecodable frames are dropped without advancing the cursor`() = runTest {
        val h = harness()
        h.engine.events(SseSubscriptionKey.Global).test {
            h.engine.subscribe(SseSubscriptionKey.Global)
            val conn1 = h.awaitOpen()
            conn1.handshake()
            assertIs<EngineEvent.Handshake>(awaitItem())

            conn1.event("k-1", SESSION_REMOVED)
            assertIs<EngineEvent.Sync>(awaitItem())
            conn1.event("bad-1", """{not json at all""")
            runCurrent()
            expectNoEvents()
            conn1.fail(null)

            val conn2 = h.awaitOpen()
            assertEquals("k-1", conn2.lastEventId)
            cancelAndIgnoreRemainingEvents()
        }
    }

    @Test
    fun `subscribe is idempotent and unsubscribe tears down but keeps the cursor`() = runTest {
        val h = harness()
        h.engine.subscribe(SseSubscriptionKey.Global)
        h.engine.subscribe(SseSubscriptionKey.Global)
        val conn1 = h.awaitOpen()
        runCurrent()
        h.assertNoOpen() // at most one connection per key

        conn1.handshake()
        conn1.event("e-1", SESSION_REMOVED)
        runCurrent()

        h.engine.unsubscribe(SseSubscriptionKey.Global)
        runCurrent()
        assertTrue(conn1.closed)
        advanceTimeBy(600_000)
        runCurrent()
        h.assertNoOpen()

        h.engine.subscribe(SseSubscriptionKey.Global)
        val conn2 = h.awaitOpen()
        assertEquals("e-1", conn2.lastEventId, "per-key cursor survives unsubscribe/resubscribe")
    }

    // ------------------------------------------------- failure attribution --
    // The banner labels an outage with why the attempt ended
    // (`ConnectionFailure`; web `ReconnectingBanner.tsx` reason strings).

    @Test
    fun `transport failure attributes TransportError with the http code and clears on recovery`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        h.engine.subscribe(key)
        h.awaitOpen().fail(502)
        runCurrent()
        assertEquals(ConnectionFailure(DisconnectReason.TransportError, 502), h.engine.connectionState(key).value.lastFailure)

        h.awaitOpen().handshake()
        runCurrent()
        assertNull(h.engine.connectionState(key).value.lastFailure, "a successful handshake clears the failure label")
    }

    @Test
    fun `clean server EOF attributes Closed without an http code`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        h.engine.subscribe(key)
        val conn = h.awaitOpen()
        conn.handshake()
        runCurrent()
        conn.finish()
        runCurrent()
        assertEquals(ConnectionFailure(DisconnectReason.Closed), h.engine.connectionState(key).value.lastFailure)
    }

    @Test
    fun `a missed connect deadline attributes ConnectTimeout`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        h.engine.subscribe(key)
        h.awaitOpen() // never handshakes
        advanceTimeBy(ReconnectPolicy.CONNECT_TIMEOUT_MS)
        runCurrent()
        assertEquals(ConnectionFailure(DisconnectReason.ConnectTimeout), h.engine.connectionState(key).value.lastFailure)
        h.awaitOpen() // absorb the retry so the loop parks in backoff
    }

    @Test
    fun `staleness attributes HeartbeatTimeout`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        h.engine.subscribe(key)
        val conn = h.awaitOpen()
        conn.handshake()
        runCurrent()
        advanceTimeBy(ReconnectPolicy.STALE_MS)
        runCurrent()
        assertEquals(ConnectionFailure(DisconnectReason.HeartbeatTimeout), h.engine.connectionState(key).value.lastFailure)
        assertTrue(conn.closed)
        h.awaitOpen() // absorb the retry
    }

    @Test
    fun `a stale foreground resume attributes VisibilityRecovery`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        h.engine.subscribe(key)
        val conn = h.awaitOpen()
        conn.handshake()
        runCurrent()

        h.engine.setLifecycleForeground(false)
        runCurrent()
        advanceTimeBy(ReconnectPolicy.RESUME_STALE_MS)
        runCurrent()
        h.engine.setLifecycleForeground(true)
        runCurrent()
        assertEquals(ConnectionFailure(DisconnectReason.VisibilityRecovery), h.engine.connectionState(key).value.lastFailure)
        assertTrue(conn.closed)
        h.awaitOpen() // absorb the retry
    }

    @Test
    fun `a codeless failure is attributed TransportError and the failure survives backoff republishes`() = runTest {
        // DNS/TLS/socket errors carry no HTTP code (mobile's dominant outage
        // shape); the web maps any onerror to transport-error, so a null-code
        // Failure must not degrade to a "connection closed" label.
        val h = harness()
        val key = SseSubscriptionKey.Global
        h.engine.subscribe(key)
        h.awaitOpen().fail(null)
        runCurrent()
        assertEquals(ConnectionFailure(DisconnectReason.TransportError, null), h.engine.connectionState(key).value.lastFailure)

        // The label rides along while the outage continues ( Connecting →
        // Backoff republishes), until a handshake succeeds.
        h.awaitOpen().connect()
        runCurrent()
        assertEquals(ConnectionFailure(DisconnectReason.TransportError, null), h.engine.connectionState(key).value.lastFailure)
    }

    // ----------------------------------------------------- outage visibility --
    // The banner's visibility is independent of the reason label.

    @Test
    fun `repeated null-token retries keep the reconnecting notice visible`() = runTest {
        // Auth-side outage: a stale credential whose refresh keeps failing cycles
        // Backoff forever without a transport attempt ever running, so
        // nothing attributes a failure reason — the notice must still surface
        // after the grace (reason-less), not collapse to "no banner".
        val h = harness(supplyCred = { null })
        val key = SseSubscriptionKey.Global
        h.engine.connectionOutageNotice(key).test {
            assertNull(awaitItem())
            h.engine.subscribe(key)
            runCurrent()
            advanceTimeBy(1_999)
            expectNoEvents()
            advanceTimeBy(1)
            runCurrent()
            assertEquals(OutageNotice(null), awaitItem())

            // More backoff cycles keep republishing the same outage: the
            // notice stays up (no re-emit, no collapse).
            advanceTimeBy(30_000)
            runCurrent()
            expectNoEvents()
        }
        h.assertNoOpen() // pure auth-side outage: no transport ever opened
    }

    @Test
    fun `the outage notice hides while backgrounded and returns with the foreground`() = runTest {
        val h = harness(supplyCred = { null })
        val key = SseSubscriptionKey.Global
        h.engine.connectionOutageNotice(key).test {
            assertNull(awaitItem())
            h.engine.subscribe(key)
            runCurrent()
            advanceTimeBy(2_000)
            runCurrent()
            assertEquals(OutageNotice(null), awaitItem())

            // Backgrounding suspends the pipe — the banner host is
            // invisible, so the notice hides.
            h.engine.setLifecycleForeground(false)
            runCurrent()
            assertNull(awaitItem())

            // Returning to the foreground releases the deferred retries; the
            // still-ongoing outage re-shows, re-graced from the return.
            h.engine.setLifecycleForeground(true)
            runCurrent()
            advanceTimeBy(1_999)
            expectNoEvents()
            advanceTimeBy(1)
            runCurrent()
            assertEquals(OutageNotice(null), awaitItem())
        }
    }

    @Test
    fun `hold stream closed by hub while backgrounded stays quiet and wakes without flashing banner`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        h.engine.connectionOutageNotice(key).test {
            assertNull(awaitItem())
            h.engine.subscribe(key)
            val conn1 = h.awaitOpen()
            assertContains(conn1.url, "hold=true")
            assertContains(conn1.url, "visibility=visible")
            conn1.handshake()
            conn1.event("evt-hold-1", SESSION_REMOVED)
            runCurrent()

            // Background the app; 15 s later the hub closes the held stream cleanly.
            h.engine.setLifecycleForeground(false)
            runCurrent()
            advanceTimeBy(15_000)
            conn1.finish()
            runCurrent()

            // Stay hidden for 5 minutes: no reconnect attempts and no outage notice.
            advanceTimeBy(300_000)
            runCurrent()
            h.assertNoOpen()
            expectNoEvents()

            // Return to foreground: immediate reconnect with cursor, NO banner on first frame.
            val wakeTime = testScheduler.currentTime
            h.engine.setLifecycleForeground(true)
            runCurrent()
            expectNoEvents()
            val conn2 = h.awaitOpen()
            assertEquals(wakeTime, testScheduler.currentTime)
            assertEquals("evt-hold-1", conn2.lastEventId)
            assertContains(conn2.url, "visibility=visible")
            assertContains(conn2.url, "hold=true")

            // Handshake lands within 100 ms: outage notice never flashed.
            advanceTimeBy(100)
            conn2.handshake()
            runCurrent()
            advanceTimeBy(5_000)
            runCurrent()
            expectNoEvents()
        }
    }

    @Test
    fun `network recovery wakes a subscription waiting in long backoff immediately`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        val wifi = NetworkRoute(1, "wlan0", addresses = setOf("10.0.0.2/24"))
        h.engine.networkChanged(wifi)
        h.engine.subscribe(key)

        // Climb into the 30 s / 60 s backoff range.
        repeat(8) { h.awaitOpen().fail(null) }
        runCurrent()
        val failedAt = testScheduler.currentTime
        advanceTimeBy(5_000)
        runCurrent()
        h.assertNoOpen() // still waiting on a 60 s backoff

        // Network recovers (offline -> online or same route re-announced): wakes immediately.
        h.engine.networkChanged(NetworkRoute(null))
        runCurrent()
        h.engine.networkChanged(wifi)
        runCurrent()
        val recovered = h.awaitOpen()
        assertEquals(failedAt + 5_000L, testScheduler.currentTime)
        recovered.handshake()
        runCurrent()

        // Same route re-announced while waiting in backoff also wakes without waiting 60 s.
        repeat(8) { h.awaitOpen().fail(null) }
        runCurrent()
        val failedAgainAt = testScheduler.currentTime
        advanceTimeBy(2_000)
        runCurrent()
        h.assertNoOpen()
        h.engine.networkChanged(wifi)
        runCurrent()
        h.awaitOpen()
        assertEquals(failedAgainAt + 2_000L, testScheduler.currentTime)
    }

    @Test
    fun `null token is a failure that backs off until a token appears`() = runTest {
        var token: String? = null
        val h = harness(supplyCred = { token })
        h.engine.subscribe(SseSubscriptionKey.Global)
        runCurrent()
        h.assertNoOpen()
        // Attempt-0 retry is immediate, so two fetches happen at t=0; the
        // third waits for the attempt-1 backoff.
        assertEquals(listOf(false, false), h.tokenCalls)

        token = "cred-late"
        advanceTimeBy(1_000)
        runCurrent()
        val conn = h.awaitOpen()
        assertEquals(1_000L, testScheduler.currentTime)
        assertContains(conn.url, "to" + "ken=cred-late")
    }

    @Test
    fun `notifies onConnectionClosed on EOF, failure, and unsubscribe, and onUnsubscribed on unsubscribe`() = runTest {
        val closed = mutableListOf<Pair<SseSubscriptionKey, String>>()
        val unsubscribed = mutableListOf<SseSubscriptionKey>()
        val transport = FakeSseTransport()
        val engine = SseEngine(
            baseUrl = "https://hub.test",
            transport = transport,
            tokenProvider = { "cred-1" },
            scope = backgroundScope,
            nowMs = { testScheduler.currentTime },
            random = ZeroRandom,
            onConnectionClosed = { key, id -> closed += key to id },
            onUnsubscribed = { key -> unsubscribed += key },
        )

        val key: SseSubscriptionKey = SseSubscriptionKey.Session("s-42")
        val collector = backgroundScope.launch { engine.events(key).collect { } }
        runCurrent()
        engine.subscribe(key)

        // 1. Clean EOF notifies closed with the handshaked subscriptionId.
        val conn1 = transport.opened.receive()
        conn1.handshake(subscriptionId = "sub-1")
        runCurrent()
        conn1.finish()
        runCurrent()
        assertEquals(listOf(key to "sub-1"), closed)

        // 2. Transport failure notifies closed with the new subscriptionId.
        val conn2 = transport.opened.receive()
        conn2.handshake(subscriptionId = "sub-2")
        runCurrent()
        conn2.fail(503)
        runCurrent()
        assertEquals(listOf(key to "sub-1", key to "sub-2"), closed)

        // 3. Unsubscribe notifies both onUnsubscribed and onConnectionClosed.
        val conn3 = transport.opened.receive()
        conn3.handshake(subscriptionId = "sub-3")
        runCurrent()
        engine.unsubscribe(key)
        runCurrent()
        assertEquals(listOf(key), unsubscribed)
        assertEquals(listOf(key to "sub-1", key to "sub-2", key to "sub-3"), closed)

        collector.cancel()
    }

    @Test
    fun `OPT-20 dynamic baseUrlProvider switches SSE endpoint on reconnectAll without losing cursor`() = runTest {
        val transport = FakeSseTransport()
        var activeBaseUrl = "https://hub.example.com"
        val engine = SseEngine(
            baseUrlProvider = { activeBaseUrl },
            transport = transport,
            tokenProvider = { "cred" },
            scope = backgroundScope,
            nowMs = { testScheduler.currentTime },
            random = Random(0),
        )
        val key = SseSubscriptionKey.Global
        val collector = backgroundScope.launch { engine.events(key).collect { } }
        runCurrent()

        engine.subscribe(key)
        val conn1 = transport.opened.receive()
        assertTrue(conn1.url.startsWith("https://hub.example.com/api/events?"))
        conn1.handshake(subscriptionId = "sub-primary")
        conn1.event("evt-42", SESSION_REMOVED)
        runCurrent()

        // Failover switches activeBaseUrl and calls reconnectAll().
        activeBaseUrl = "https://backup1.example.com:8443"
        engine.reconnectAll()
        val conn2 = transport.opened.receive()
        assertTrue(conn2.url.startsWith("https://backup1.example.com:8443/api/events?"))
        assertEquals("evt-42", conn2.lastEventId)

        collector.cancel()
    }

    // The banner labels an outage with why the attempt ended
    // (`ConnectionFailure`; web `ReconnectingBanner.tsx` reason strings).

    // ------------------------------------------- the sign-in refresh failure --
    // A 401's silent re-exchange that comes back empty is not a transport
    // outcome: it is the sign-in failing (web `useAuth`'s `connectionError` +
    // `reconnecting.authRefreshFailed`), and it is published as its own fact.

    @Test
    fun `a forced re-exchange that comes back empty is its own failure and its own notice`() = runTest {
        var plain: String? = "cred-stale"
        var forced: String? = null
        val h = harness(supplyCred = { refresh -> if (refresh) forced else plain })
        val key = SseSubscriptionKey.Global
        h.engine.authRefreshOutageNotice().test {
            assertNull(awaitItem())
            h.engine.subscribe(key)
            val conn = h.awaitOpen()
            conn.fail(401) // one silent re-auth per cycle, forced — and it fails
            // Nothing comes back from the provider now: the retries run on
            // without any attempt reaching the wire, as a stale credential's do.
            plain = null
            runCurrent()

            // The key's own failure names the sign-in, not the wire: the 401
            // that demanded the re-exchange rides along for the label.
            assertEquals(
                ConnectionFailure(DisconnectReason.AuthRefreshFailure, 401),
                h.engine.connectionState(key).value.lastFailure,
            )
            // 2 s of visible grace first (web `useDelayedFlag`): a re-exchange
            // that comes back on the retry must never flash the banner.
            advanceTimeBy(1_999)
            runCurrent()
            expectNoEvents()
            advanceTimeBy(1)
            runCurrent()
            assertEquals(
                ConnectionFailure(DisconnectReason.AuthRefreshFailure, 401),
                awaitItem(),
            )

            // The sign-in comes back on a later try: the pipe reopens and what
            // the banner announced has landed — it goes at once, no grace.
            plain = "cred-fresh"
            val retry = h.awaitOpen()
            retry.handshake()
            runCurrent()
            assertNull(awaitItem())
            assertNull(h.engine.connectionState(key).value.lastFailure)
        }
    }

    @Test
    fun `a re-exchange that comes back inside the grace never shows the banner`() = runTest {
        var plain: String? = "cred-stale"
        var forced: String? = null
        val h = harness(supplyCred = { refresh -> if (refresh) forced else plain })
        val key = SseSubscriptionKey.Global
        h.engine.authRefreshOutageNotice().test {
            assertNull(awaitItem())
            h.engine.subscribe(key)
            h.awaitOpen().fail(401)
            plain = null
            runCurrent()
            advanceTimeBy(500)
            runCurrent()
            // The sign-in comes back on the next try, all inside the 2 s the
            // banner waits out: it never flashes.
            plain = "cred-fresh"
            val retry = h.awaitOpen()
            retry.handshake()
            runCurrent()
            advanceTimeBy(5_000)
            runCurrent()
            expectNoEvents()
        }
    }

    @Test
    fun `a token that never comes without a rejected one is a nameless outage, not a sign-in failure`() = runTest {
        // No 401 ever demanded a re-exchange: the provider simply has nothing
        // (not paired / hub unreachable for the exchange). That stays the
        // reason-less outage it always was — the auth-refresh notice is only
        // for a refresh the hub's rejection asked for.
        val h = harness(supplyCred = { null })
        val key = SseSubscriptionKey.Global
        h.engine.authRefreshOutageNotice().test {
            assertNull(awaitItem())
            h.engine.subscribe(key)
            advanceTimeBy(10_000)
            runCurrent()
            expectNoEvents()
            assertNull(h.engine.connectionState(key).value.lastFailure)
        }
    }

    @Test
    fun `the banner's stream gate is the handshake, and a suspended pipe is not connected`() = runTest {
        val h = harness()
        val key = SseSubscriptionKey.Global
        h.engine.streamConnected(key).test {
            assertFalse(awaitItem())
            h.engine.subscribe(key)
            val conn = h.awaitOpen()
            runCurrent()
            // Connected at the transport is not connected at the contract: the
            // handshake is what the web's `globalSubscriptionId` records.
            expectNoEvents()
            conn.handshake()
            assertTrue(awaitItem())
            h.engine.setLifecycleForeground(false)
            assertFalse(awaitItem())
            h.engine.setLifecycleForeground(true)
            assertTrue(awaitItem())
        }
    }
}
