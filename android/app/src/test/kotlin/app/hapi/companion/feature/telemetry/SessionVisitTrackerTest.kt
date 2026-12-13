package app.hapi.companion.feature.telemetry

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class SessionVisitTrackerTest {

    private class Recorder : (SessionVisitTracker.VisitEvent) -> Unit {
        val events = mutableListOf<SessionVisitTracker.VisitEvent>()
        var seenTail: Boolean? = null

        override fun invoke(event: SessionVisitTracker.VisitEvent) {
            events += event
        }
    }

    private fun tracker(
        recorder: Recorder,
        clock: () -> Long,
    ): SessionVisitTracker = SessionVisitTracker(
        sessionId = "s1",
        now = clock,
        emit = recorder,
        getSeenTail = { recorder.seenTail },
    )

    @Test
    fun `open emits session_open and close emits both dwell clocks`() {
        var time = 1_000L
        val recorder = Recorder()
        val visit = tracker(recorder) { time }

        visit.open(entry = "list-click", fromSessionId = "s0")
        time = 61_000
        recorder.seenTail = true
        visit.close(exit = "navigate-away")

        assertEquals(2, recorder.events.size)
        val open = recorder.events[0] as SessionVisitTracker.VisitEvent.Open
        assertEquals("list-click", open.entry)
        assertEquals("s0", open.fromSessionId)
        val close = recorder.events[1] as SessionVisitTracker.VisitEvent.Close
        assertEquals(60_000L, close.wallDwellMs)
        assertEquals(60_000L, close.visibleDwellMs)
        assertEquals("navigate-away", close.exit)
        assertEquals(true, close.seenTail)
    }

    @Test
    fun `a short hide splits the visit with pause and resume legs`() {
        var time = 0L
        val recorder = Recorder()
        val visit = tracker(recorder) { time }

        visit.open()
        time = 10_000
        visit.onVisibleChange(false) // pause at 10s visible
        time = 25_000
        visit.onVisibleChange(true) // resume after a 15s hide (≤ 15min)
        time = 40_000
        visit.close()

        assertEquals(4, recorder.events.size)
        val pause = recorder.events[1] as SessionVisitTracker.VisitEvent.PauseResume
        assertEquals("pause", pause.kind)
        assertEquals(10_000L, pause.dwellSoFarMs)
        val resume = recorder.events[2] as SessionVisitTracker.VisitEvent.PauseResume
        assertEquals("resume", resume.kind)
        assertEquals(10_000L, resume.dwellSoFarMs)
        val close = recorder.events[3] as SessionVisitTracker.VisitEvent.Close
        // Visible dwell excludes the hidden 15s; wall clock includes it.
        assertEquals(40_000L, close.wallDwellMs)
        assertEquals(25_000L, close.visibleDwellMs)
    }

    @Test
    fun `a hide past 15 minutes closes hidden-timeout and reopens resume-after-timeout`() {
        var time = 0L
        val recorder = Recorder()
        val visit = tracker(recorder) { time }

        visit.open()
        time = 10_000
        visit.onVisibleChange(false) // pause
        time = 10_000 + 16L * 60 * 1000 // 16 minutes hidden
        visit.onVisibleChange(true)

        // pause → close(hidden-timeout) → open(resume-after-timeout)
        assertEquals(4, recorder.events.size)
        val close = recorder.events[2] as SessionVisitTracker.VisitEvent.Close
        assertEquals("hidden-timeout", close.exit)
        // Visible dwell stops at the hide; the background tail is not counted.
        assertEquals(10_000L, close.visibleDwellMs)
        val reopen = recorder.events[3] as SessionVisitTracker.VisitEvent.Open
        assertEquals("resume-after-timeout", reopen.entry)

        // The new visit counts from the return moment.
        time += 30_000
        visit.close()
        val secondClose = recorder.events[4] as SessionVisitTracker.VisitEvent.Close
        assertEquals(30_000L, secondClose.wallDwellMs)
        assertEquals(30_000L, secondClose.visibleDwellMs)
    }

    @Test
    fun `repeated visibility edges without state changes are ignored`() {
        var time = 0L
        val recorder = Recorder()
        val visit = tracker(recorder) { time }

        visit.open()
        visit.onVisibleChange(true) // already visible: no-op
        time = 5_000
        visit.onVisibleChange(false)
        visit.onVisibleChange(false) // already hidden: no-op
        time = 6_000
        visit.onVisibleChange(true)
        visit.close()

        // open, pause, resume, close — nothing duplicated.
        assertEquals(4, recorder.events.size)
    }

    @Test
    fun `close without open is a no-op and open twice emits once`() {
        val recorder = Recorder()
        val visit = tracker(recorder) { 0L }

        visit.close()
        assertEquals(0, recorder.events.size)

        visit.open()
        visit.open()
        assertEquals(1, recorder.events.size)
        assertTrue(visit.isOpen)
    }
}
