package app.hapi.companion.feature.chat

import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextPage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.QueuedStateResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest

/**
 * P6o: a search jump lands mid-history, and the reader can walk the gap
 * forward to the live head (web `fetchNewerMessages` + `HappyThread`'s
 * `requestForwardPage`). The transcript asks (bottom of the loaded rows, or a
 * window shorter than the viewport); the ViewModel runs the page, keeps the
 * reading anchor out of the old-end trim, and — once the window has caught up
 * — hands it back to the live tail.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelNewerTest {

    @Test
    fun `a search jump pages forward to the head and returns to the live tail`() = runTest {
        val api = NewerApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("historical", "find"))
        val historical = agentMessage("historical", 3, 3_000, "the answered result")
        h.viewModel.start()
        assertEquals("historical", api.arrivals.receive())
        // A context window that stops well short of the head: rows to 3, head at 10.
        api.reply(context(historical))
        val ready = h.viewModel.awaitAnchor("historical:0")
        h.viewModel.consumeLocateTarget(ready.version)

        val store = h.messageWindows.open(SESSION_ID)
        assertTrue(store.state.value.hasMoreNewer, "the context window stops short of the head")
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        val jumpTokenBefore = h.viewModel.jumpToken.value

        val head = (4L..10L).map { agentMessage("m-$it", it, it * 1_000, "reply $it") }
        api.tailResponses += MessagesResponse(
            head,
            page("after", hasMore = false, snapshotHeadAt = 10_000, snapshotHeadSeq = 10, nextAfterAt = 10_000, nextAfterSeq = 10),
        )
        h.viewModel.loadNewer("historical:0")
        store.state.first { !it.hasMoreNewer }

        val after = assertIs<MessagesQuery.After>(api.queries.value.last())
        assertEquals(3_000L, after.afterAt, "the forward page asks from the context window's own last row")
        assertEquals(3L, after.afterSeq)
        assertEquals(4L, after.epoch)

        val state = store.state.value
        assertEquals(listOf("historical") + head.map { it.id }, state.messages.map { it.id })
        assertEquals(MessageViewMode.Tail, state.viewMode)
        assertFalse(state.requiresLatestReset)
        assertNull(state.contextNewestPosition)
        // The reader follows the live bottom again: one jump token, exactly
        // like returning to the latest messages by hand.
        h.viewModel.jumpToken.first { it > jumpTokenBefore }
        h.close()
    }

    @Test
    fun `a failed forward page keeps the window and its notice re-issues that page alone`() = runTest {
        val api = NewerApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("historical", "find"))
        val historical = agentMessage("historical", 3, 3_000, "the answered result")
        h.viewModel.start()
        assertEquals("historical", api.arrivals.receive())
        api.reply(context(historical))
        val ready = h.viewModel.awaitAnchor("historical:0")
        h.viewModel.consumeLocateTarget(ready.version)
        val store = h.messageWindows.open(SESSION_ID)

        api.tailFailure = true
        h.viewModel.loadNewer("historical:0")
        val error = assertNotNull(h.viewModel.uiState.first { it.pageLoadError != null }.pageLoadError)
        assertEquals(ChatPageLoadError.Kind.NEWER, error.kind)
        // The window keeps its rows, its place in the gap, and stays askable.
        val kept = store.state.value
        assertEquals(listOf("historical"), kept.messages.map { it.id })
        assertTrue(kept.hasMoreNewer)
        assertEquals(MessageViewMode.History, kept.viewMode)
        assertFalse(kept.isLoadingMore)

        // The notice's Retry re-issues the forward page (never a whole tail sync).
        api.tailFailure = false
        val head = (4L..10L).map { agentMessage("m-$it", it, it * 1_000, "reply $it") }
        api.tailResponses += MessagesResponse(
            head,
            page("after", hasMore = false, snapshotHeadAt = 10_000, snapshotHeadSeq = 10, nextAfterAt = 10_000, nextAfterSeq = 10),
        )
        h.viewModel.retryPageLoad(error)
        // The notice goes with the page that landed.
        h.viewModel.uiState.first { it.blocks.isNotEmpty() && !it.hasMoreNewer && it.pageLoadError == null }
        assertEquals(MessageViewMode.Tail, store.state.value.viewMode)
        assertTrue(api.queries.value.filterIsInstance<MessagesQuery.After>().isNotEmpty())
        assertTrue(api.queries.value.none { it is MessagesQuery.Latest }, "the retry is the forward page, not a tail sync")
        h.close()
    }

    @Test
    fun `a live tail window that reaches the head never asks for a forward page`() = runTest {
        val api = NewerApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        api.tailResponses += MessagesResponse(
            listOf(agentMessage("m-1", 1, 1_000, "hello")),
            page("latest", hasMore = false, nextBeforeAt = 1_000, nextBeforeSeq = 1, snapshotHeadAt = 1_000, snapshotHeadSeq = 1),
        )
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        val forwardPagesBefore = api.queries.value.count { it is MessagesQuery.After }
        h.viewModel.loadNewer("m-1:0")
        h.close()
        assertEquals(forwardPagesBefore, api.queries.value.count { it is MessagesQuery.After })
    }

    private suspend fun ChatViewModel.awaitAnchor(blockId: String): LocateTarget.Resolving =
        assertIs<LocateTarget.Resolving>(locateTarget.first {
            ((it as? LocateTarget.Resolving)?.destination as? LocateTarget.Destination.Message)?.blockId == blockId
        })

    private fun context(message: DecryptedMessage) = MessageContextResponse(
        messages = listOf(message),
        targetMessageId = message.id,
        page = MessageContextPage(epoch = 4, snapshotHeadAt = 10_000, snapshotHeadSeq = 10, hasMore = false),
    )

    /** The chat API plus a scripted message-context endpoint (a search jump's window). */
    private class NewerApi : FakeMessagesApi() {
        val arrivals = Channel<String>(Channel.UNLIMITED)
        private val contexts = Channel<Result<MessageContextResponse?>>(Channel.UNLIMITED)

        fun reply(value: MessageContextResponse?) {
            check(contexts.trySend(Result.success(value)).isSuccess)
        }

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? {
            arrivals.send(messageId)
            return contexts.receive().getOrThrow()
        }

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse =
            QueuedStateResponse(queuedLocalIds = emptyList(), invokedLocalMessages = emptyList())

        override fun releaseGates() {
            super.releaseGates()
            contexts.trySend(Result.success(null))
        }
    }
}
