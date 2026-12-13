package app.hapi.companion.feature.chat

import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.window.MessageContextLoadResult
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6n: a tail sync that failed while the session was open, with rows on screen, is tried again on its own —
 * 2 s, then 4 s, 8 s, 16 s, 30 s, the last step repeating (web `scheduleTailSyncRetry`,
 * `message-window-store.ts:150-155` / `1791`). The failure has a card over the rows of its own, so nothing
 * there has to be pressed; before this, a failed catch-up waited for a tap.
 *
 * The ladder runs for a reader who is there (the process in the foreground), is not waiting on a located
 * message, and whose window has not been told to fetch a fresh first page (an epoch reset). Success, leaving
 * the screen and a reset all clear it, so the next failure starts over at 2 s.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelSyncRetryTest {

    /**
     * Cursor catch-ups only (`MessagesQuery.After`), never the fallback poll (`Latest`).
     *
     * The ladder is what this file characterizes, and a fallback poll is a different question asking itself on
     * its own timer. Counting "everything that is not `Before`" made the 120 s reset case depend on whether the
     * poll's interval happened to fall inside the window: deterministic under `runTest`, but a poll due inside
     * the window is a *correct* ask, and a loaded runner that reached it made a correct implementation red
     * (2026-12-12, twice in CI, green in isolation every time).
     */
    private fun tailAsks(api: FakeMessagesApi): Int = api.queries.value.count { it is MessagesQuery.After }

    /** Opened with one row already in the window: the state a failed tail sync has rows under. */
    private suspend fun TestScope.openWithRows(h: Harness) {
        h.api.tailResponses += MessagesResponse(
            messages = listOf(agentMessage("m1", 1, 1_000, "First")),
            page = page("latest", hasMore = false),
        )
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
    }

    /** One catch-up that fails while the window keeps its rows — what the ladder answers. */
    private suspend fun TestScope.failSyncWithRows(h: Harness) {
        val store = h.messageWindows.open(SESSION_ID)
        // The open's own first page has settled; what this asks for is a catch-up behind it.
        store.state.first { !it.isSyncingTail }
        h.api.tailFailure = true
        store.syncTail()
        runCurrent()
        assertTrue(store.state.value.loadFailed, "the failed catch-up is the state the ladder answers")
        assertTrue(store.state.value.messages.isNotEmpty(), "its rows are kept")
        // The screen's copy of it: the failure is a card over the rows, not the empty thread's own state.
        val ui = h.viewModel.uiState.first { it.tailLoadFailed }
        assertFalse(ui.loadFailed)
    }

    @Test
    fun `a failed catch-up is tried again on its own, and the ladder stops once it works`() = runTest {
        val api = FakeMessagesApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        openWithRows(h)
        failSyncWithRows(h)
        val before = tailAsks(api)

        advanceTimeBy(1_000L)
        runCurrent()
        assertEquals(before, tailAsks(api), "nothing is asked in the first second of the ladder")

        // The line is back: the first step is the attempt that works. It is held on its way so what the
        // card does while an attempt is out can be seen.
        api.tailFailure = false
        val gate = CompletableDeferred<Unit>()
        api.tailGate = gate
        advanceTimeBy(1_500L)
        runCurrent()
        // The failure card keeps its place while the retry is out — the syncing pill does not take it.
        val duringRetry = h.viewModel.uiState.first { it.isSyncingTail }
        assertTrue(duringRetry.tailLoadFailed, "the card over the rows stays up while its retry is out")
        api.tailGate = null
        gate.complete(Unit)
        h.messageWindows.open(SESSION_ID).state.first { !it.loadFailed }
        runCurrent()
        assertEquals(before + 1, tailAsks(api), "the step went out once")
        assertFalse(h.viewModel.uiState.first { !it.tailLoadFailed }.tailLoadFailed, "the card goes with the failure")

        advanceTimeBy(120_000L)
        runCurrent()
        assertEquals(before + 1, tailAsks(api), "and nothing more follows a load that came back")
        h.close()
    }

    @Test
    fun `an attempt that fails too climbs the ladder, and backgrounding stops the clock`() = runTest {
        val api = FakeMessagesApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        openWithRows(h)
        failSyncWithRows(h)
        val before = tailAsks(api)

        // The first step (2 s) goes out, and fails too.
        advanceTimeBy(3_000L)
        runCurrent()
        val afterFirst = tailAsks(api)
        assertEquals(before + 1, afterFirst, "the ladder's first step goes out on its own")

        // The next one is twice as far off: nothing 2.5 s on, one more by 3.5 s (the base would have gone by then).
        advanceTimeBy(2_500L)
        runCurrent()
        assertEquals(afterFirst, tailAsks(api), "the second step is not the base delay again")
        advanceTimeBy(1_000L)
        runCurrent()
        val afterSecond = tailAsks(api)
        assertEquals(afterFirst + 1, afterSecond, "twice the last one, doubling as it climbs")

        // Backgrounded: the clock stops, however long the process stays away.
        h.lifecycleForeground.value = false
        runCurrent()
        advanceTimeBy(120_000L)
        runCurrent()
        assertEquals(afterSecond, tailAsks(api), "no attempt is made for a reader who is not there")

        // Back in front: the step that was waiting goes out (8 s, the count it had reached — not the base).
        h.lifecycleForeground.value = true
        runCurrent()
        advanceTimeBy(6_500L)
        runCurrent()
        assertEquals(afterSecond, tailAsks(api), "the waiting step keeps the count it had climbed to")
        advanceTimeBy(2_000L)
        runCurrent()
        assertEquals(afterSecond + 1, tailAsks(api), "and it goes out once the reader is back")
        h.close()
    }

    @Test
    fun `a message being located holds the ladder`() = runTest {
        val api = FakeMessagesApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        openWithRows(h)
        failSyncWithRows(h)

        // The reader opened a search hit: that jump's own sync is what matters while it runs.
        h.viewModel.openLocateTarget(ChatOpenTarget(messageId = "m1", messageQuery = "first"))
        runCurrent()
        assertEquals("m1", h.viewModel.locateTarget.value?.messageAnchorId, "the target is the one being located")
        // A fallback poll already on its way before the jump may land after it; the count that must not
        // grow is the one taken once the target is the state under test.
        val before = tailAsks(api)
        advanceTimeBy(120_000L)
        runCurrent()
        assertEquals(before, tailAsks(api), "no attempt is made while a target is being located")
        h.close()
    }

    @Test
    fun `a window told to fetch a fresh first page does not run the ladder`() = runTest {
        val api = FakeMessagesApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        openWithRows(h)
        failSyncWithRows(h)
        val store = h.messageWindows.open(SESSION_ID)

        // Enter through the same ownership boundary as search. Without a target lock a background
        // retry can invalidate the context request while it is on real Dispatchers.IO; pumping
        // virtual time after a Stale result cannot make that request apply.
        store.setTargetLock(true, "m1")
        try {
            assertEquals(MessageContextLoadResult.Unavailable, store.loadMessageContext("m1"))
            assertTrue(store.state.value.requiresLatestReset)
        } finally {
            store.setTargetLock(false, "m1")
        }
        runCurrent()
        assertFalse(store.isTargetLocked, "the reset flag, not a target lock, must suppress cursor retries")
        val before = tailAsks(api)
        assertTrue(
            store.state.value.loadFailed,
            "the failure it already had is untouched (asks: ${api.queries.value})",
        )

        advanceTimeBy(120_000L)
        runCurrent()
        assertEquals(
            before,
            tailAsks(api),
            "no cursor catch-up is attempted under a reset (asks: ${api.queries.value})",
        )
        h.close()
    }
}
