package app.hapi.companion.feature.chat

import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.data.api.MessagesQuery
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.data.store.MessageWindowStore
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextPage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesResponse
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext

/**
 * P6o, the two halves ported from the web:
 *
 * A. the search-target lock (`message-window-store.ts:2764-2778`): while a
 *    jump is open the window belongs to it — no activation trim, tail sync,
 *    gap repair or tail retry — and it is let go on every way out (consumed,
 *    missing, out of retries, left for the latest, the screen going away, or a
 *    watchdog when the jump never settles).
 * B. the paged-failure notice (`HappyThread.tsx:3202-3240`, `:3340-3350`):
 *    `pageLoadError` names the page that failed — older, newer or the searched
 *    row — and its Retry re-issues *that* page instead of the whole tail sync.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelP6oTest {

    // ------------------------------------------------------------ scripting --

    /** Context answers scripted one by one, older pages that can be made to fail. */
    private class P6oApi : FakeMessagesApi() {
        val contextArrivals = Channel<String>(Channel.UNLIMITED)
        private val contexts = Channel<Result<MessageContextResponse?>>(Channel.UNLIMITED)
        var contextGate: CompletableDeferred<Unit>? = null
        var beforeFailures = 0

        fun reply(value: MessageContextResponse?) {
            check(contexts.trySend(Result.success(value)).isSuccess)
        }

        fun fail(error: Exception) {
            check(contexts.trySend(Result.failure(error)).isSuccess)
        }

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? =
            withContext(NonCancellable) {
                contextArrivals.send(messageId)
                contextGate?.await()
                contexts.receive().getOrThrow()
            }

        override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
            if (query is MessagesQuery.Before && beforeFailures > 0) {
                beforeFailures -= 1
                // Counted like any other ask, so "was the page re-asked" is one comparison.
                queries.value = queries.value + query
                throw IOException("offline")
            }
            return super.getMessages(sessionId, query)
        }

        override fun releaseGates() {
            super.releaseGates()
            contextGate?.complete(Unit)
        }
    }

    private fun latestRows(vararg messages: DecryptedMessage, hasMore: Boolean = false) = MessagesResponse(
        messages = messages.toList(),
        page = page(
            "latest",
            hasMore,
            nextBeforeAt = messages.first().positionAt,
            nextBeforeSeq = messages.first().seq,
            snapshotHeadAt = messages.last().positionAt,
            snapshotHeadSeq = messages.last().seq,
        ),
    )

    private fun context(message: DecryptedMessage) = MessageContextResponse(
        messages = listOf(message),
        targetMessageId = message.id,
        page = MessageContextPage(epoch = 4, snapshotHeadAt = 10_000, snapshotHeadSeq = 10, hasMore = false),
    )

    private suspend fun ChatViewModel.awaitAnchor(blockId: String): LocateTarget.Resolving =
        checkNotNull(
            locateTarget.first {
                ((it as? LocateTarget.Resolving)?.destination as? LocateTarget.Destination.Message)?.blockId == blockId
            },
        ) as LocateTarget.Resolving

    /**
     * Waits for the jump to take the window. Deliberately a tick-only wait: the
     * lock is armed before the locate asks the hub anything (and before the
     * render pipeline is sampled), while the context request itself leaves on
     * `Dispatchers.IO` — a real thread the test clock cannot schedule.
     */
    private suspend fun TestScope.awaitTargetLock(store: MessageWindowStore) {
        repeat(200) {
            if (store.isTargetLocked) return
            runCurrent()
        }
        error("the jump never took the window")
    }

    /** A chat already open with one row on screen (the state a tail retry or an older page has rows under). */
    private suspend fun TestScope.openWithRows(h: Harness) {
        h.api.tailResponses += latestRows(agentMessage("m1", 1, 1_000, "First"), hasMore = true)
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
    }

    // ------------------------------------------------- A. the target lock --

    @Test
    fun `a search open holds the window against the gap tail and the consume lets it go`() = runTest {
        val api = P6oApi()
        val transport = ScriptedTransport(listOf("gap", "gap"))
        val h = Harness(this, transport, api, initialTarget = ChatOpenTarget("historical", "find"))
        val historical = agentMessage("historical", 3, 3_000, "result")

        h.viewModel.start()
        val store = h.messageWindows.open(SESSION_ID)
        awaitTargetLock(store)
        assertTrue(store.isTargetLocked, "the jump owns the window while its context is on its way")
        assertEquals("historical", store.locatedMessageId)

        // A resume-with-gap while the jump is open: the catch-up and the latest-page upsert both stand down,
        // so the window the reader is about to land on is not replaced by the session's tail.
        h.engine.requestReconnect(SseSubscriptionKey.Session(SESSION_ID))
        runCurrent()
        assertTrue(api.queries.value.isEmpty(), "the gap neither caught up nor fetched a latest page")
        assertTrue(store.state.value.messages.isEmpty())

        api.reply(context(historical))
        val resolved = h.viewModel.awaitAnchor("historical:0")
        h.viewModel.consumeLocateTarget(resolved.version)
        assertEquals(LocateTarget.Applied(resolved.version, "historical:0", SearchMatchTarget("find", -1)), h.viewModel.locateTarget.value)

        // Out of the jump, the same gap now reads the window as it always would (the web's effect cleanup).
        assertFalse(store.isTargetLocked)
        assertNull(store.locatedMessageId)
        // The same gap now reaches the window: the catch-up / latest page it was refused is asked for.
        api.tailResponses += latestRows(agentMessage("tail", 10, 10_000, "tail"))
        api.tailResponses += latestRows(agentMessage("tail", 10, 10_000, "tail"))
        h.engine.requestReconnect(SseSubscriptionKey.Session(SESSION_ID))
        store.state.first { state -> state.epoch != null || api.queries.value.isNotEmpty() }
        runCurrent()
        assertTrue(api.queries.value.any { it is MessagesQuery.Latest }, "the released window reads itself again")
        h.close()
    }

    @Test
    fun `a missing target releases the window`() = runTest {
        val api = P6oApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("missing", "find"))
        h.viewModel.start()
        val store = h.messageWindows.open(SESSION_ID)
        awaitTargetLock(store)
        assertTrue(store.isTargetLocked)

        api.reply(null)
        val missing = checkNotNull(h.viewModel.locateTarget.first { it is LocateTarget.Missing }) as LocateTarget.Missing
        assertTrue(missing.messageUnavailable)
        assertFalse(store.isTargetLocked, "a target that proved missing is no reason to keep the window")
        assertNull(store.locatedMessageId)
        h.close()
    }

    @Test
    fun `exhausted retries release the window and the context notice retries the jump`() = runTest {
        val api = P6oApi()
        val target = ChatOpenTarget("historical", "find")
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = target)
        h.viewModel.start()
        // The lock is taken before the context request leaves.
        val store = h.messageWindows.open(SESSION_ID)
        awaitTargetLock(store)
        assertTrue(store.isTargetLocked)

        // The context ladder spends its three backoffs and gives up: the jump is over, the window is not held.
        api.fail(IOException("offline"))
        advanceTimeBy(300L)
        api.fail(IOException("offline"))
        advanceTimeBy(600L)
        api.fail(IOException("offline"))
        advanceTimeBy(1_200L)
        api.fail(IOException("offline"))
        val failure = checkNotNull(h.viewModel.locateTarget.first { it is LocateTarget.Failed }) as LocateTarget.Failed
        assertEquals(target, failure.target)
        assertFalse(store.isTargetLocked)

        // The notice over the thread names the searched row, and its Retry is the jump's own way back.
        val state = h.viewModel.uiState.first { it.pageLoadError != null }
        val error = checkNotNull(state.pageLoadError)
        assertEquals(ChatPageLoadError.Kind.CONTEXT, error.kind)
        assertEquals("historical", error.targetMessageId)
        assertEquals(failure.version, error.locateVersion)

        // The retry re-opens the jump: it re-takes the window and asks for the same row again.
        h.viewModel.retryPageLoad(error)
        awaitTargetLock(store)
        api.reply(context(agentMessage("historical", 3, 3_000, "result")))
        val resolved = h.viewModel.awaitAnchor("historical:0")
        h.viewModel.consumeLocateTarget(resolved.version)
        assertEquals(LocateTarget.Applied(resolved.version, "historical:0", SearchMatchTarget("find", -1)), h.viewModel.locateTarget.value)
        assertNull(h.viewModel.uiState.first { it.pageLoadError == null }.pageLoadError)
        h.close()
    }

    @Test
    fun `leaving for the latest releases the window`() = runTest {
        val api = P6oApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("historical", "find"))
        h.viewModel.start()
        val store = h.messageWindows.open(SESSION_ID)
        awaitTargetLock(store)
        assertTrue(store.isTargetLocked)

        h.viewModel.jumpToLatest()
        runCurrent()
        assertFalse(store.isTargetLocked, "the tail is the reader's again")
        assertNull(store.locatedMessageId)
        h.close()
    }

    @Test
    fun `leaving the screen releases the window`() = runTest {
        val api = P6oApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("historical", "find"))
        h.viewModel.start()
        val store = h.messageWindows.open(SESSION_ID)
        awaitTargetLock(store)
        assertTrue(store.isTargetLocked)

        h.viewModel.stop()
        runCurrent()
        assertFalse(store.isTargetLocked, "the lock does not outlive the visit it was taken for")
        h.close()
    }

    @Test
    fun `a jump that never settles drops the lock on the watchdog`() = runTest {
        val api = P6oApi()
        val gate = CompletableDeferred<Unit>()
        api.contextGate = gate
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("historical", "find"))
        h.viewModel.start()
        val store = h.messageWindows.open(SESSION_ID)
        awaitTargetLock(store)
        assertTrue(store.isTargetLocked)

        // The watchdog is the only way out a stuck jump has: 20 s of holding the window, then it lets go.
        advanceTimeBy(19_000L)
        runCurrent()
        assertTrue(store.isTargetLocked, "the lock lasts the load's own budget")
        advanceTimeBy(2_000L)
        runCurrent()
        assertFalse(store.isTargetLocked, "a jump that never settled does not freeze the visit's tail")

        // The locate itself is not abandoned by the watchdog: its answer still lands.
        api.contextGate = null
        gate.complete(Unit)
        api.reply(context(agentMessage("historical", 3, 3_000, "result")))
        h.viewModel.awaitAnchor("historical:0")
        h.close()
    }

    @Test
    fun `a held window arms no tail retry, and the ladder runs once it is let go`() = runTest {
        val api = P6oApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        openWithRows(h)
        val store = h.messageWindows.open(SESSION_ID)
        store.state.first { !it.isSyncingTail }

        api.tailFailure = true
        store.syncTail()
        runCurrent()
        assertTrue(store.state.value.loadFailed, "the state the ladder answers")
        val asks = api.queries.value.count { it !is MessagesQuery.Before }

        // Held for a searched row (web `scheduleTailSyncRetry`'s lock guard): no background attempt is armed.
        store.setTargetLock(true, locatedMessageId = "m1")
        advanceTimeBy(120_000L)
        runCurrent()
        assertEquals(asks, api.queries.value.count { it !is MessagesQuery.Before }, "no attempt while the window is held")

        // Let go, the next failure arms the ladder as it always did.
        store.setTargetLock(false, locatedMessageId = "m1")
        store.syncTail()
        runCurrent()
        assertTrue(store.state.value.loadFailed)
        advanceTimeBy(3_000L)
        runCurrent()
        assertEquals(asks + 1, api.queries.value.count { it !is MessagesQuery.Before }, "the ladder runs once the window is free")
        h.close()
    }

    // --------------------------------------------- B. the page-load notice --

    @Test
    fun `a failed older page says so and its retry re-issues the backward page`() = runTest {
        val api = P6oApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        openWithRows(h)
        val store = h.messageWindows.open(SESSION_ID)
        assertTrue(store.state.value.hasMore)

        // The paging ladder spends its two automatic retries, then the page keeps a notice of its own.
        api.beforeFailures = 3
        h.viewModel.loadOlder()
        advanceTimeBy(1_000L)
        runCurrent()
        advanceTimeBy(2_000L)
        runCurrent()
        assertEquals(ChatHistoryPagingState.Phase.Failed, h.viewModel.historyPaging.value.phase)

        val error = checkNotNull(h.viewModel.uiState.first { it.pageLoadError != null }.pageLoadError)
        assertEquals(ChatPageLoadError.Kind.OLDER, error.kind)

        // Its Retry asks for the backward page again — not the whole tail sync.
        api.beforeFailures = 0
        api.beforePage = MessagesResponse(
            messages = listOf(agentMessage("m0", 0, 0, "Older")),
            page = page("before", hasMore = false, nextBeforeAt = null, nextBeforeSeq = null),
        )
        val beforeAsks = api.queries.value.count { it is MessagesQuery.Before }
        val tailAsks = api.queries.value.count { it !is MessagesQuery.Before }
        h.viewModel.retryPageLoad(error)
        runCurrent()
        assertEquals(beforeAsks + 1, api.queries.value.count { it is MessagesQuery.Before }, "the failed page is asked for again")
        assertEquals(tailAsks, api.queries.value.count { it !is MessagesQuery.Before }, "and the tail is left alone")
        h.viewModel.uiState.first { it.pageLoadError == null }
        store.state.first { state -> state.messages.any { it.id == "m0" } }
        h.close()
    }

    @Test
    fun `a failed newer page retries through the forward pager`() = runTest {
        val api = P6oApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        openWithRows(h)
        var forwards = 0
        h.viewModel.newerPageLoader = { forwards += 1 }

        // The forward pager's own failure, said with the same notice (web `fetchNewerMessages`).
        h.viewModel.notePageLoadError(ChatPageLoadError(ChatPageLoadError.Kind.NEWER))
        val error = checkNotNull(h.viewModel.uiState.first { it.pageLoadError != null }.pageLoadError)
        assertEquals(ChatPageLoadError.Kind.NEWER, error.kind)

        val tailAsks = api.queries.value.count { it !is MessagesQuery.Before }
        h.viewModel.retryPageLoad(error)
        assertEquals(1, forwards, "the forward page is what is re-asked")
        assertEquals(tailAsks, api.queries.value.count { it !is MessagesQuery.Before }, "no tail sync is started for it")
        assertNull(h.viewModel.uiState.first { it.pageLoadError == null }.pageLoadError)
        h.close()
    }
}
