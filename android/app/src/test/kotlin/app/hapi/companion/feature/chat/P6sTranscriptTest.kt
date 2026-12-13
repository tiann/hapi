package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6s B, C, F and G — what the thread itself decides: the pull past its top
 * (two words, and one page asked for once), a card's own scroll taking the
 * reader off the tail, the transient scrollbar of a long conversation, and the
 * branch entry that is only drawn where the hub can actually cut.
 */
class P6sTranscriptTest {
    @Test fun `history prefetch stops scanning once beyond a viewport`() {
        var reads = 0
        assertFalse(withinHistoryPrefetchDistance(10_000, 20, 300) { reads++; 100 })
        assertEquals(3, reads)
        assertTrue(withinHistoryPrefetchDistance(3, 0, 300) { 100 })
        assertFalse(withinHistoryPrefetchDistance(3, 1, 300) { 100 })
        assertFalse(withinHistoryPrefetchDistance(4, 301, 300) { error("Already beyond the viewport") })
    }

    // ------------------------------------------------------ B: pull to load --

    private val trigger = 64f

    @Test
    fun `a pull says keep pulling until the trigger and release after it`() {
        assertEquals(PullToLoadPhase.IDLE, pullToLoadPhase(0f, trigger))
        assertEquals(PullToLoadPhase.IDLE, pullToLoadPhase(-12f, trigger))
        assertEquals(PullToLoadPhase.PULLING, pullToLoadPhase(1f, trigger))
        assertEquals(PullToLoadPhase.PULLING, pullToLoadPhase(63.9f, trigger))
        assertEquals(PullToLoadPhase.READY, pullToLoadPhase(64f, trigger))
        assertEquals(PullToLoadPhase.READY, pullToLoadPhase(120f, trigger))
    }

    @Test
    fun `letting go loads only past the trigger and only when a page is there`() {
        assertTrue(pullToLoadRelease(PullToLoadPhase.READY, canLoad = true))
        assertFalse(pullToLoadRelease(PullToLoadPhase.PULLING, canLoad = true))
        assertFalse(pullToLoadRelease(PullToLoadPhase.IDLE, canLoad = true))
        // The window has nothing before it (or a page is already in flight).
        assertFalse(pullToLoadRelease(PullToLoadPhase.READY, canLoad = false))
    }

    @Test
    fun `a pull and the near-top report never ask for the same page twice`() {
        // Following the tail, a short window: the automatic demand stands.
        assertEquals(true to true, readingDemand(following = true, locating = false, short = true, nearTop = true, pulling = false))
        // Under a pull the top report is silent: the release is the ask.
        assertEquals(true to false, readingDemand(following = true, locating = false, short = true, nearTop = true, pulling = true))
        // In history, a reader who reached the top asks — unless they are pulling.
        assertEquals(false to true, readingDemand(following = false, locating = false, short = false, nearTop = true, pulling = false))
        assertEquals(false to false, readingDemand(following = false, locating = false, short = false, nearTop = true, pulling = true))
        // A located row owns the viewport.
        assertEquals(false to false, readingDemand(following = false, locating = true, short = false, nearTop = true, pulling = false))
    }

    // --------------------------------------------- C: a card's inner scroll --

    @Test
    fun `a card's scroll takes the thread off the tail and its end brings it back`() {
        val guard = InnerScrollGuard()
        assertFalse(guard.paused, "nothing has moved yet")

        // A finger inside the reasoning panel: it consumes the delta.
        assertTrue(guard.onPostScroll(consumedY = -20f, availableY = 0f, ownScrolling = false))
        assertTrue(guard.onPostScroll(consumedY = -30f, availableY = 0f, ownScrolling = false))

        // The thread's own frames are its follow logic's business, not this gate's.
        assertTrue(guard.onPostScroll(consumedY = 12f, availableY = 0f, ownScrolling = true))

        // The panel reached its end and hands the delta back: the tail is resumed.
        assertFalse(guard.onPostScroll(consumedY = 0f, availableY = 40f, ownScrolling = false))
        assertFalse(guard.paused)
    }

    @Test
    fun `a thread taken back by its reader ends a card's pause`() {
        val guard = InnerScrollGuard()
        assertTrue(guard.onPostScroll(consumedY = -20f, availableY = 0f, ownScrolling = false))
        // The panel is closed without its last scroll: the thread's own frame
        // (or the reader's drag) is what brings the follow back.
        guard.resume()
        assertFalse(guard.paused)
    }

    @Test
    fun `a drag that scrolls nothing changes nothing`() {
        val guard = InnerScrollGuard()
        assertFalse(guard.onPostScroll(consumedY = 0f, availableY = 0f, ownScrolling = false))
        assertFalse(guard.paused)
    }

    // ------------------------------------------------ G: transient scrollbar --

    @Test
    fun `a conversation that fits its viewport shows no scrollbar`() {
        assertNull(scrollBarThumb(firstVisibleIndex = 0, firstVisibleOffsetFraction = 0f, visibleCount = 4, totalCount = 4))
        assertNull(scrollBarThumb(firstVisibleIndex = 0, firstVisibleOffsetFraction = 0f, visibleCount = 0, totalCount = 0))
        // A single row cannot be scrolled either.
        assertNull(scrollBarThumb(firstVisibleIndex = 0, firstVisibleOffsetFraction = 0f, visibleCount = 1, totalCount = 1))
    }

    @Test
    fun `the thumb follows the window and keeps a grabbable minimum`() {
        val top = assertNotNull(scrollBarThumb(0, 0f, visibleCount = 10, totalCount = 100))
        assertEquals(0f, top.topFraction)
        assertEquals(0.1f, top.heightFraction, 0.0001f)

        // Halfway through the rows is halfway along the track the thumb can
        // travel (its own height is not track), i.e. `0.5 × (1 - 0.1)`.
        val middle = assertNotNull(scrollBarThumb(45, 0f, visibleCount = 10, totalCount = 100))
        assertEquals(0.5f * (1f - 0.1f), middle.topFraction, 0.0001f)

        val bottom = assertNotNull(scrollBarThumb(90, 0f, visibleCount = 10, totalCount = 100))
        assertEquals(1f - 0.1f, bottom.topFraction, 0.0001f)

        // A thousand rows still draw a mark worth seeing.
        val long = assertNotNull(scrollBarThumb(0, 0f, visibleCount = 10, totalCount = 1_000))
        assertEquals(SCROLL_BAR_MIN_HEIGHT_FRACTION, long.heightFraction, 0.0001f)
    }

    @Test
    fun `the scrollbar is full while dragging and gone a second later`() {
        assertEquals(1f, scrollBarAlpha(nowMs = 5_000, lastMovementAt = 5_000, dragging = true))
        assertEquals(1f, scrollBarAlpha(nowMs = 6_000, lastMovementAt = 5_000, dragging = true), "a drag never fades")
        assertEquals(1f, scrollBarAlpha(nowMs = 5_000, lastMovementAt = 5_000, dragging = false))
        assertEquals(0.5f, scrollBarAlpha(nowMs = 5_500, lastMovementAt = 5_000, dragging = false), 0.0001f)
        assertEquals(0f, scrollBarAlpha(nowMs = 6_000, lastMovementAt = 5_000, dragging = false))
        assertEquals(0f, scrollBarAlpha(nowMs = 9_000, lastMovementAt = 5_000, dragging = false))
    }

    // ------------------------------------------------ F: branch at a message --

    private fun gate(
        available: Boolean = true,
        forkAtMessage: Boolean = true,
        running: Boolean = false,
        allowForkWhileRunning: Boolean = false,
        actionPending: Boolean = false,
    ) = ChatHistoryGate(
        available = available,
        forkAtMessage = forkAtMessage,
        running = running,
        allowForkWhileRunning = allowForkWhileRunning,
        actionPending = actionPending,
    )

    @Test
    fun `a message the agent took and the gate permits is branchable`() {
        assertTrue(
            canBranchAtMessage(
                role = "user",
                localId = "local-1",
                messageAnchorId = null,
                invokedAt = 1_700_000_000_000,
                gate = gate(),
            ),
        )
        // A hub-stored row names its point by the thread key instead.
        assertTrue(canBranchAtMessage("assistant", null, "agent-text:m1", 1_700_000_000_000, gate()))
    }

    @Test
    fun `a message the agent never took would only be refused`() {
        assertFalse(canBranchAtMessage("user", "local-1", null, invokedAt = null, gate = gate()))
    }

    @Test
    fun `the history gate decides, not the button`() {
        // No gate at all (previews, inspection hosts).
        assertFalse(canBranchAtMessage("user", "local-1", null, 1_700_000_000_000, null))
        // The hub offers no history.
        assertFalse(canBranchAtMessage("user", "local-1", null, 1_700_000_000_000, gate(available = false)))
        // An action of its own is in flight.
        assertFalse(canBranchAtMessage("user", "local-1", null, 1_700_000_000_000, gate(actionPending = true)))
        // The agent is running: only codex's message-level fork lives through it.
        assertFalse(canBranchAtMessage("user", "local-1", null, 1_700_000_000_000, gate(running = true)))
        assertTrue(
            canBranchAtMessage(
                "user", "local-1", null, 1_700_000_000_000,
                gate(running = true, allowForkWhileRunning = true),
            ),
        )
        // And a row with nothing to name the cut by is no cut.
        assertFalse(canBranchAtMessage("user", null, null, 1_700_000_000_000, gate()))
        assertFalse(canBranchAtMessage("user", "", "  ", 1_700_000_000_000, gate()))
    }
}
