package app.hapi.companion.feature.chat

import app.hapi.data.api.MessagesQuery
import app.hapi.data.sse.SseRawEvent
import app.hapi.data.sse.SseTransport
import app.hapi.data.sse.TransportEvent
import app.hapi.protocol.wire.MessagesResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6o: the REST fallback for the tail while the streams are down (web
 * `useSessionTailFallback.ts:105-135`). SSE is the conversation's live source; with no pipe of this chat
 * (and no global one) connected, [ChatViewModel] keeps asking the hub for the tail over REST — every 10 s
 * for a session that is thinking, at most every 30 s for one that is not (web `SESSION_TAIL_BUSY_TICK_MS`
 * / `SESSION_TAIL_IDLE_MIN_GAP_MS`).
 *
 * The table runs behind two gates, the process in the foreground and the streams down (web
 * `document.visibilityState === 'visible'` + `sseConnected`), and it stops the moment either closes:
 * a stream that comes back is the live source again, and a backgrounded app asks for nothing. Coming
 * back into the foreground with the streams still down catches up once, at once (the web's
 * `visibilitychange` resync).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelFallbackPollTest {

    /**
     * The streams are down: a connection opens and stays silent — no handshake, so
     * `sseStreamsConnected` stays false — until the test sends one.
     */
    private class DownTransport : SseTransport {
        val frames = Channel<String>(Channel.UNLIMITED)

        override fun open(url: String, lastEventId: String?): Flow<TransportEvent> = flow {
            emit(TransportEvent.Connected)
            for (frame in frames) emit(TransportEvent.Event(SseRawEvent(id = null, data = frame)))
            awaitCancellation()
        }

        /** The hub's handshake: the pipe is up for the contract, and the fallback should stand down. */
        suspend fun handshake(resume: String = "ok") {
            frames.send(
                """{"type":"connection-changed","data":{"status":"connected","subscriptionId":"sub-1","resume":"$resume"}}""",
            )
        }
    }

    /** Tail asks (a `before` page is paging, not the fallback). */
    private fun tailAsks(api: FakeMessagesApi): Int = api.queries.value.count { it !is MessagesQuery.Before }

    /** Opened with one row in the window; the streams stay down, the process is in the foreground. */
    private suspend fun TestScope.openWithRows(h: Harness) {
        h.api.tailResponses += MessagesResponse(
            messages = listOf(agentMessage("m1", 1, 1_000, "First")),
            page = page("latest", hasMore = false),
        )
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
    }

    private fun harness(scope: TestScope, api: FakeMessagesApi, transport: DownTransport) =
        Harness(scope, transport, api, now = { scope.currentTime })

    @Test
    fun `an idle session is polled on the beat but not more often than the 30 s floor`() = runTest {
        val api = FakeMessagesApi()
        val h = harness(this, api, DownTransport())
        openWithRows(h)

        // Nine seconds in: no beat has come round yet.
        advanceTimeBy(9_000)
        runCurrent()
        val before = tailAsks(api)

        // The first beat takes the tail — its idle floor was never spent.
        advanceTimeBy(1_000)
        runCurrent()
        assertEquals(before + 1, tailAsks(api), "the first beat asks for the tail")

        // Two more beats inside the floor: an idle session is not worth ten seconds.
        advanceTimeBy(20_000)
        runCurrent()
        assertEquals(before + 1, tailAsks(api), "an idle session waits out the 30 s floor")

        // 30 s after the last poll the floor is spent and the beat asks again.
        advanceTimeBy(10_000)
        runCurrent()
        assertEquals(before + 2, tailAsks(api), "the floor spent, the next beat asks")
        h.close()
    }

    @Test
    fun `a thinking session is polled on every beat`() = runTest {
        val api = FakeMessagesApi()
        val h = harness(this, api, DownTransport())
        openWithRows(h)
        h.sessionStore.setDetail(detailSession().copy(thinking = true))
        runCurrent()
        val before = tailAsks(api)

        advanceTimeBy(10_000)
        runCurrent()
        assertEquals(before + 1, tailAsks(api), "a thinking session is asked again on the next beat")
        advanceTimeBy(10_000)
        runCurrent()
        assertEquals(before + 2, tailAsks(api), "and on the one after that: no idle floor while it thinks")
        h.close()
    }

    @Test
    fun `a stream that comes back stops the table`() = runTest {
        val transport = DownTransport()
        val api = FakeMessagesApi()
        val h = harness(this, api, transport)
        openWithRows(h)

        advanceTimeBy(10_000)
        runCurrent()

        // SSE is back: it carries the updates now, so REST stops being asked.
        transport.handshake()
        runCurrent()
        val stopped = tailAsks(api)
        advanceTimeBy(120_000)
        runCurrent()
        assertEquals(stopped, tailAsks(api), "a live stream means no fallback polls at all")
        h.close()
    }

    @Test
    fun `backgrounding stops the table and coming back catches up once`() = runTest {
        val api = FakeMessagesApi()
        val h = harness(this, api, DownTransport())
        openWithRows(h)

        advanceTimeBy(10_000)
        runCurrent()

        // Away: nothing is asked, however long the process stays out.
        h.lifecycleForeground.value = false
        runCurrent()
        val parked = tailAsks(api)
        advanceTimeBy(120_000)
        runCurrent()
        assertEquals(parked, tailAsks(api), "a backgrounded chat asks for nothing")

        // Back with the streams still down: one catch-up there and then (web's
        // `visibilitychange` resync), not a whole ladder of them.
        h.lifecycleForeground.value = true
        runCurrent()
        assertEquals(parked + 1, tailAsks(api), "the return catches up once, at once")
        advanceTimeBy(9_000)
        runCurrent()
        assertEquals(parked + 1, tailAsks(api), "and the beat has not come round yet")

        advanceTimeBy(1_000)
        runCurrent()
        assertEquals(parked + 2, tailAsks(api), "then the table runs again")
        h.close()
    }

    @Test
    fun `a sync already out is not asked for twice`() = runTest {
        val api = FakeMessagesApi()
        val h = harness(this, api, DownTransport())
        openWithRows(h)
        val store = h.messageWindows.open(SESSION_ID)
        store.state.first { !it.isSyncingTail }

        // A tail sync that is out when the beat comes round is the fallback's own ask; the beat waits.
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        api.tailGate = gate
        val before = tailAsks(api)
        advanceTimeBy(10_000)
        runCurrent()
        val during = tailAsks(api)
        assertTrue(during > before, "the beat's ask is out")
        // It is still out when the next beat comes round: no second ask on top of it.
        advanceTimeBy(10_000)
        runCurrent()
        assertEquals(during, tailAsks(api), "one ask at a time")
        api.tailGate = null
        gate.complete(Unit)
        runCurrent()
        h.close()
    }
}