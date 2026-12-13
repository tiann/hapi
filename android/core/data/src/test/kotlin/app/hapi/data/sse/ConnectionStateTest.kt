@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.data.sse

import app.cash.turbine.test
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ConnectionStateTest {
    @Test fun `notice spans retry phases and clears only on recovery or lifecycle shutdown`() = runTest {
        val state = MutableStateFlow(ConnectionState())
        state.reconnectNotice().test {
            assertFalse(awaitItem())
            state.value = ConnectionState(ConnectionState.Phase.Backoff, 0)
            runCurrent()
            advanceTimeBy(1_000)
            state.value = ConnectionState(ConnectionState.Phase.Connecting, 0)
            runCurrent()
            advanceTimeBy(999)
            expectNoEvents()
            advanceTimeBy(1)
            runCurrent()
            assertTrue(awaitItem())
            state.value = ConnectionState(ConnectionState.Phase.Backoff, 0)
            runCurrent()
            expectNoEvents()
            state.value = ConnectionState(ConnectionState.Phase.Connected)
            assertFalse(awaitItem())
            state.value = ConnectionState(ConnectionState.Phase.Backoff, 2_000)
            advanceTimeBy(1_000)
            state.value = ConnectionState(ConnectionState.Phase.Suspended, 2_000)
            advanceTimeBy(10_000)
            runCurrent()
            expectNoEvents()
        }
    }

    @Test fun `outage notice shares the grace window and carries the attributed failure`() = runTest {
        val state = MutableStateFlow(ConnectionState())
        state.reconnectOutageNotice().test {
            assertNull(awaitItem())
            val failure = ConnectionFailure(DisconnectReason.TransportError, 502)
            state.value = ConnectionState(ConnectionState.Phase.Backoff, 0, failure)
            runCurrent()
            advanceTimeBy(1_999)
            expectNoEvents()
            advanceTimeBy(1)
            runCurrent()
            assertEquals(OutageNotice(failure), awaitItem())

            // A same-start re-publish (Connecting) is not a new outage: the
            // already-emitted notice stands, no re-grace.
            state.value = ConnectionState(ConnectionState.Phase.Connecting, 0, failure)
            runCurrent()
            expectNoEvents()

            // Recovery clears the banner.
            state.value = ConnectionState(ConnectionState.Phase.Connected)
            assertNull(awaitItem())

            // Background suspension hides it even with a stale start stamp:
            // no Closed emission ever arrives (banner host is invisible).
            state.value = ConnectionState(ConnectionState.Phase.Suspended, 20_000, ConnectionFailure(DisconnectReason.Closed))
            advanceTimeBy(60_000)
            runCurrent()
            expectNoEvents()
        }
    }

    /**
     * The signature is the fix (2026-12-12 audit, B): no clock goes in, so no reading can be subtracted
     * from the engine's stamp. This pins the behaviour that comes with it — the grace is a delay the
     * notice owns, and the stamp's *magnitude* is none of its business. An epoch-sized stamp is what a
     * caller on the hub clock used to hand over; subtracted from a page's own reading it produced a
     * grace decades long (here: a banner that never comes).
     */
    @Test fun `the grace is a delay of its own, whatever clock the stamp was taken on`() = runTest {
        val state = MutableStateFlow(ConnectionState())
        state.reconnectNotice().test {
            assertFalse(awaitItem())
            // An outage stamped with a hub epoch, on a page whose own reading is the test clock.
            state.value = ConnectionState(ConnectionState.Phase.Backoff, 1_700_000_000_000)
            runCurrent()
            advanceTimeBy(1_999)
            expectNoEvents()
            advanceTimeBy(1)
            runCurrent()
            assertTrue(awaitItem(), "the 2 s grace is the delay, not a subtraction against the stamp")
            // The instant is the assertion, not just the value: an `awaitItem()` alone would sit and
            // let `runTest` fast-forward to whatever far-off deadline a subtraction produced.
            assertEquals(
                2_000L,
                testScheduler.currentTime,
                "the notice must be visible exactly one grace after the flow learned of the outage",
            )
        }
    }

    @Test fun `a new outage stamp starts a fresh grace, the same stamp does not`() = runTest {
        val state = MutableStateFlow(ConnectionState())
        state.reconnectNotice().test {
            assertFalse(awaitItem())
            state.value = ConnectionState(ConnectionState.Phase.Backoff, 100)
            runCurrent()
            advanceTimeBy(1_000)
            // Same outage, still inside the grace: the count does not restart, so it lands at 2 000.
            state.value = ConnectionState(ConnectionState.Phase.Connecting, 100)
            runCurrent()
            advanceTimeBy(1_000)
            runCurrent()
            assertTrue(awaitItem())

            // A different stamp is a different outage: the banner drops and the grace runs again.
            state.value = ConnectionState(ConnectionState.Phase.Backoff, 200)
            runCurrent()
            assertFalse(awaitItem())
            advanceTimeBy(1_999)
            expectNoEvents()
            advanceTimeBy(1)
            runCurrent()
            assertTrue(awaitItem())
            assertEquals(4_000L, testScheduler.currentTime, "the second grace is its own 2 s, from its own start")
        }
    }

    @Test fun `a null-reason outage still emits an outage notice after the grace`() = runTest {
        val state = MutableStateFlow(ConnectionState())
        state.reconnectOutageNotice().test {
            assertNull(awaitItem())
            // Auth-side outage: Backoff cycles with no transport failure
            // attributed (stale JWT, refresh failing before any attempt).
            state.value = ConnectionState(ConnectionState.Phase.Backoff, 0, null)
            runCurrent()
            advanceTimeBy(1_999)
            expectNoEvents()
            advanceTimeBy(1)
            runCurrent()
            assertEquals(OutageNotice(null), awaitItem())

            // A later attribution upgrades the label without a new grace.
            val failure = ConnectionFailure(DisconnectReason.TransportError, 503)
            state.value = ConnectionState(ConnectionState.Phase.Backoff, 0, failure)
            runCurrent()
            assertEquals(OutageNotice(failure), awaitItem())
        }
    }
}
