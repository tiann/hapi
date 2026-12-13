package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Where the messages waiting for the agent are drawn, and when one of them
 * counts as parked — as the web's `placeWaitingMessages`
 * (`lib/pending-messages.ts`) and `lib/parked-messages.ts` work them out.
 */
class WaitingPlacementTest {
    private fun row(id: String, parked: Boolean = false, queued: Boolean = false) = QueuedRowUi(
        id = id, localId = "l-$id", text = id, attachmentNames = emptyList(), scheduledAt = null,
        canAct = true, canSteer = false, parked = parked, queued = queued,
    )

    @Test
    fun `while the agent is free the first in line is the thread's`() {
        val placement = WaitingPlacement()
        val rows = listOf(row("a"), row("b"), row("c"))

        val (head, arrived) = placement.place(rows, agentBusy = false)!!
        assertEquals("a", head.id)
        // Nothing was drawn before this conversation showed a row: it was
        // already waiting, it did not arrive.
        assertFalse(arrived)
        // Read again, as every change in the conversation has it: the same row, still no arrival.
        assertFalse(placement.place(rows, agentBusy = false)!!.second)
    }

    @Test
    fun `while the agent works nothing is in the thread, and what it already showed stays until it is taken`() {
        val placement = WaitingPlacement()
        val rows = listOf(row("a"), row("b"))

        assertNull(placement.place(rows, agentBusy = true))

        // Free: the first rises into the thread — it arrives.
        val (risen, arrived) = placement.place(rows, agentBusy = false)!!
        assertEquals("a", risen.id)
        assertTrue(arrived)

        // Busy again before it is taken: it stays, and is no arrival.
        val (staying, again) = placement.place(rows, agentBusy = true)!!
        assertEquals("a", staying.id)
        assertFalse(again)

        // Taken: its time in the thread is over; busy, nothing takes its place.
        assertNull(placement.place(listOf(row("b")), agentBusy = true, settled = setOf("l-a")))
    }

    @Test
    fun `a row the thread showed claims its place again wherever it sorts, and does not arrive twice`() {
        val placement = WaitingPlacement()
        val a = row("a")
        val b = row("b")

        placement.place(listOf(a, b), agentBusy = false)
        // The window drops it for a tick: nothing to show.
        assertNull(placement.place(listOf(b), agentBusy = true))
        // …and puts it back behind another, while the agent works: it was
        // shown, and still waits, so it is the thread's again — not an arrival.
        val (shown, arrived) = placement.place(listOf(b, a), agentBusy = true)!!
        assertEquals("a", shown.id)
        assertFalse(arrived)
    }

    @Test
    fun `the next row to reach a free agent arrives, once`() {
        val placement = WaitingPlacement()
        val a = row("a")
        val b = row("b")
        assertFalse(placement.place(listOf(a, b), agentBusy = false)!!.second)

        // The agent takes the first: the second, which was not drawn here before, has just arrived.
        val (second, arrived) = placement.place(listOf(b), agentBusy = false, settled = setOf("l-a"))!!
        assertEquals("b", second.id)
        assertTrue(arrived)
        // And does not again.
        assertFalse(placement.place(listOf(b), agentBusy = false)!!.second)
    }

    @Test
    fun `a row is parked once its wait is up, never while the agent works`() {
        var now = 10_000L
        val tracker = ParkedTracker(now = { now })
        assertNull(tracker.nextDueAt())

        // Working: nothing is stamped, nothing is parked.
        tracker.judge(listOf("l-a"), agentBusy = true)
        assertFalse(tracker.isParked("l-a", canBeParked = true))

        // Free: the row's wait starts.
        tracker.judge(listOf("l-a"), agentBusy = false)
        assertFalse(tracker.isParked("l-a", canBeParked = true))
        assertEquals(11_500L, tracker.nextDueAt())
        // Not yet.
        now = 11_400L
        tracker.markDue()
        assertFalse(tracker.isParked("l-a", canBeParked = true))

        // A later row waits from when it is first seen.
        now = 11_600L
        tracker.judge(listOf("l-a", "l-b"), agentBusy = false)
        tracker.markDue()
        assertTrue(tracker.isParked("l-a", canBeParked = true))
        assertFalse(tracker.isParked("l-b", canBeParked = true))
        assertEquals(13_100L, tracker.nextDueAt())

        // Up: every wait whose time has come.
        now = 13_100L
        tracker.markDue()
        assertTrue(tracker.isParked("l-b", canBeParked = true))

        // The agent works again: all of it is forgotten.
        tracker.judge(listOf("l-a", "l-b"), agentBusy = true)
        assertFalse(tracker.isParked("l-a", canBeParked = true))
        assertNull(tracker.nextDueAt())
    }

    @Test
    fun `only a row the hub holds can be parked, and what a stop left is parked at once`() {
        var now = 0L
        val tracker = ParkedTracker(now = { now })
        // Still on this device: not among the rows that can be parked.
        tracker.judge(listOf("l-hub"), agentBusy = false)
        assertFalse(tracker.isParked("l-mine", canBeParked = true))
        assertFalse(tracker.isParked("l-hub", canBeParked = false))
        // A row that is not waiting any more is not waited for.
        now = 5_000L
        tracker.judge(emptyList(), agentBusy = false)
        assertNull(tracker.nextDueAt())

        tracker.noteStopped(true)
        tracker.judge(listOf("l-left"), agentBusy = false)
        assertTrue(tracker.isParked("l-left", canBeParked = true))
        assertNull(tracker.nextDueAt())
    }

    @Test
    fun `the words under a waiting row follow where it waits`() {
        assertEquals(SendPhase.Sending, sendPhaseOf(row("a"), agentBusy = false))
        // The agent's being busy alone does not make a row wait.
        assertEquals(SendPhase.Sending, sendPhaseOf(row("a"), agentBusy = true))
        assertEquals(SendPhase.Waiting, sendPhaseOf(row("a", queued = true), agentBusy = true))
        assertEquals(SendPhase.Sending, sendPhaseOf(row("a", queued = true), agentBusy = false))
        // Parked comes before where it waits.
        assertEquals(SendPhase.Parked, sendPhaseOf(row("a", parked = true, queued = true), agentBusy = true))
    }

    @Test
    fun `SSE Connected gate prevents falsely parking waiting rows before stream reconnect`() {
        assertFalse(shouldJudgeParked(agentBusy = false, sessionOffline = false, stopped = false, sseConnected = false))
        assertTrue(shouldJudgeParked(agentBusy = false, sessionOffline = false, stopped = false, sseConnected = true))
        assertTrue(shouldJudgeParked(agentBusy = true, sessionOffline = false, stopped = false, sseConnected = false))
        assertTrue(shouldJudgeParked(agentBusy = false, sessionOffline = true, stopped = false, sseConnected = false))
        assertTrue(shouldJudgeParked(agentBusy = false, sessionOffline = false, stopped = true, sseConnected = false))

        var now = 1_000L
        val tracker = ParkedTracker(now = { now })

        // SSE disconnected: judgeAllowed = false -> row is NOT stamped and nextDueAt is null.
        tracker.judge(listOf("l-a"), agentBusy = false, judgeAllowed = false)
        assertNull(tracker.nextDueAt(judgeAllowed = false))
        now = 5_000L
        tracker.markDue()
        assertFalse(tracker.isParked("l-a", canBeParked = true))

        // SSE connects at t=5_000 -> starts the 1_500ms timer from now.
        tracker.judge(listOf("l-a"), agentBusy = false, judgeAllowed = true)
        assertEquals(6_500L, tracker.nextDueAt(judgeAllowed = true))
        now = 6_500L
        tracker.markDue()
        assertTrue(tracker.isParked("l-a", canBeParked = true))
    }
}
