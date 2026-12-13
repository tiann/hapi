package app.hapi.data.store

import app.hapi.data.api.MessagesApi
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.window.MessageContextLoadResult
import app.hapi.protocol.window.MessagePosition
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.window.MessageWindowLogic
import app.hapi.protocol.window.MessageWindowState
import app.hapi.protocol.window.OlderLoadOutcome
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.window.buildOptimisticMessage
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextPage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.QueuedStateResponse
import java.util.Collections
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * `loadMessageContext` (batch 2b message-window base, plan §3.3): a search
 * jump replaces the server portion of the window with a bounded context —
 * tail-sync drain first, generation-gated apply, optimistic/queued rows
 * preserved, the history cursor split from the live head, and the
 * `200 null` / missing-target paths forcing a latest reset without touching
 * the rows. A live context window persists its rows (local sends, queued
 * state, removals) under a degraded head: the rows stop short of the head
 * the state records, and the snapshot shape cannot express that gap.
 */
class MessageWindowStoreContextLoadTest {

    @get:Rule
    val temp = TemporaryFolder()

    // ------------------------------------------------------------- fixtures --

    private fun agentRow(id: String, seq: Long, at: Long): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = seq,
        createdAt = at,
        invokedAt = OptionalField.Present(at),
        content = buildJsonObject {
            put("role", "agent")
            put("content", buildJsonObject {
                put("type", "codex")
                put("data", buildJsonObject {
                    put("type", "message")
                    put("message", id)
                })
            })
        },
    )

    /** A hub pending prompt: a user row whose `invokedAt` is an explicit null. */
    private fun pendingPromptRow(id: String, seq: Long, at: Long): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = seq,
        createdAt = at,
        invokedAt = OptionalField.Present(null),
        content = buildJsonObject {
            put("role", "user")
            put("content", buildJsonObject {
                put("type", "text")
                put("text", id)
            })
        },
    )

    private fun latestPage(messages: List<DecryptedMessage>, epoch: Long): MessagesResponse {
        val newest = messages.lastOrNull()
        val oldest = messages.firstOrNull()
        return MessagesResponse(
            messages = messages,
            page = MessagesPage(
                direction = "latest",
                limit = 200,
                epoch = epoch,
                reset = false,
                nextBeforeSeq = oldest?.seq,
                nextBeforeAt = oldest?.positionAt,
                nextAfterSeq = null,
                nextAfterAt = null,
                snapshotHeadSeq = newest?.seq,
                snapshotHeadAt = newest?.positionAt,
                hasMore = false,
            ),
        )
    }

    private fun beforePage(
        messages: List<DecryptedMessage>,
        epoch: Long,
        nextBefore: Pair<Long, Long>?,
        hasMore: Boolean,
    ): MessagesResponse = MessagesResponse(
        messages = messages,
        page = MessagesPage(
            direction = "before",
            limit = 200,
            epoch = epoch,
            reset = false,
            nextBeforeSeq = nextBefore?.second,
            nextBeforeAt = nextBefore?.first,
            nextAfterSeq = null,
            nextAfterAt = null,
            snapshotHeadSeq = null,
            snapshotHeadAt = null,
            hasMore = hasMore,
        ),
    )

    private fun contextResponse(
        messages: List<DecryptedMessage>,
        targetMessageId: String,
        epoch: Long,
        nextBefore: Pair<Long, Long>? = null,
        snapshotHead: Pair<Long, Long>? = null,
        hasMore: Boolean = false,
    ): MessageContextResponse = MessageContextResponse(
        messages = messages,
        targetMessageId = targetMessageId,
        page = MessageContextPage(
            epoch = epoch,
            nextBeforeSeq = nextBefore?.second,
            nextBeforeAt = nextBefore?.first,
            snapshotHeadSeq = snapshotHead?.second,
            snapshotHeadAt = snapshotHead?.first,
            hasMore = hasMore,
        ),
    )

    /** Rows c-1..c-5 (seq 11..15, at 1000..5000) — a mid-history context. */
    private fun contextRows(): List<DecryptedMessage> = (1L..5L).map { agentRow("c-$it", 10 + it, it * 1000) }

    /**
     * Api whose responses are released manually. The context endpoint parks on
     * its own gate (it is called from `Dispatchers.IO`) and announces every
     * arrival, so tests control exactly when a context request resolves.
     */
    private class GatedMessagesApi : MessagesApi {
        val requests = Collections.synchronizedList(mutableListOf<MessagesQuery>())
        val contextRequests = Collections.synchronizedList(mutableListOf<String>())
        val contextArrivals = Channel<String>(Channel.UNLIMITED)
        var contextFailures = 0
        private val responses = Channel<MessagesResponse>(Channel.UNLIMITED)
        private val contextResponses = Channel<MessageContextResponse?>(Channel.UNLIMITED)

        fun release(response: MessagesResponse) {
            check(responses.trySend(response).isSuccess)
        }

        fun releaseContext(response: MessageContextResponse?) {
            check(contextResponses.trySend(response).isSuccess)
        }

        override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
            requests += query
            return responses.receive()
        }

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse =
            QueuedStateResponse(emptyList(), emptyList())

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? {
            contextRequests += messageId
            contextArrivals.trySend(messageId)
            if (contextFailures > 0) {
                contextFailures -= 1
                throw RuntimeException("context fetch failed")
            }
            return contextResponses.receive()
        }
    }

    // ------------------------------------------------------------ drain gate --

    @Test
    fun `context load drains an in-flight tail sync before requesting`() = runTest {
        val api = GatedMessagesApi()
        val store = MessageWindowStore("s", api, backgroundScope, initialState = MessageWindowState("s", epoch = 1))

        val sync = launch { store.syncTail() }
        runCurrent()
        assertEquals(1, api.requests.size)
        assertTrue(api.requests.single() is MessagesQuery.Latest)

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        runCurrent()
        // Parked on the drain: no context request while the tail sync runs.
        assertEquals(0, api.contextRequests.size)

        api.release(latestPage(listOf(agentRow("t-1", 11, 1100)), epoch = 1))
        assertEquals("c-3", api.contextArrivals.receive())
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 5000L to 15L,
            hasMore = true,
        ))
        sync.join()
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())

        val state = store.state.value
        assertEquals((1..5).map { "c-$it" }, state.messages.map { it.id })
        assertEquals(MessagePosition(1000, 10), state.oldestPosition)
        assertEquals(MessagePosition(5000, 15), state.newestPosition)
        assertEquals(MessagePosition(5000, 15), state.contextNewestPosition)
        assertEquals(false, state.hasMoreNewer)
        assertEquals(MessageViewMode.History, state.viewMode)
        assertTrue(state.requiresLatestReset)
        assertEquals(false, state.isLoadingMore)
        assertEquals(false, state.isSyncingTail)
        assertNull(state.warning)
        assertEquals(1L, state.historyVersion)
    }

    @Test
    fun `context load refuses while a page load or a stuck sync flag is active`() = runTest {
        val api = GatedMessagesApi()
        // An older page load holds isLoadingMore.
        val loading = MessageWindowStore("s", api, backgroundScope, initialState = MessageWindowState(
            "s", epoch = 1, hasMore = true, isLoadingMore = true,
        ))
        assertEquals(MessageContextLoadResult.Busy, loading.loadMessageContext("c-3"))
        assertEquals(0, api.contextRequests.size)
        assertEquals(true, loading.state.value.isLoadingMore)

        // A crashed run left the tail-sync flag set with no live controller job.
        val stuck = MessageWindowStore("s2", api, backgroundScope,
            initialState = MessageWindowState("s2", isSyncingTail = true))
        assertEquals(MessageContextLoadResult.Busy, stuck.loadMessageContext("c-3"))
        assertEquals(0, api.contextRequests.size)
        assertEquals(true, stuck.state.value.isSyncingTail)
    }

    @Test
    fun `an older load is busy while a context request is in flight`() = runTest {
        val api = GatedMessagesApi()
        val store = MessageWindowStore("s", api, backgroundScope, initialState = MessageWindowState("s", epoch = 1))
        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        assertTrue(store.state.value.isLoadingMore)

        assertEquals(OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Busy), store.fetchOlder())
        // Cancelling the load bumps the generation: the parked response is
        // now stale and must be rejected without applying.
        store.cancelOlderLoad()
        api.releaseContext(contextResponse(contextRows(), "c-3", epoch = 1))
        assertEquals(MessageContextLoadResult.Stale, load.await())
    }

    // -------------------------------------------------------- stale responses --

    @Test
    fun `a late context response is rejected after the generation moved on`() = runTest {
        val api = GatedMessagesApi()
        val initial = MessageWindowState(
            "s", epoch = 1, viewMode = MessageViewMode.Tail,
            messages = listOf(agentRow("old-1", 1, 500).asWindowMessage()),
        )
        val store = MessageWindowStore("s", api, backgroundScope, initialState = initial)

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        store.cancelOlderLoad()
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 5000L to 15L,
        ))

        assertEquals(MessageContextLoadResult.Stale, load.await())
        val state = store.state.value
        assertEquals(listOf("old-1"), state.messages.map { it.id })
        assertEquals(MessageViewMode.Tail, state.viewMode)
        assertNull(state.contextNewestPosition)
        assertEquals(false, state.hasMoreNewer)
        assertEquals(false, state.isLoadingMore)
    }

    // -------------------------------------------------------------- the apply --

    @Test
    fun `context apply keeps local rows, drops baseline rows and ignores pending rows for the cursor`() = runTest {
        val api = GatedMessagesApi()
        val optimistic = buildOptimisticMessage(localId = "l1", text = "still sending", createdAt = 500)
        val initial = MessageWindowState(
            "s", epoch = 1,
            oldestPosition = MessagePosition(500, 1), newestPosition = MessagePosition(2000, 2),
            messages = listOf(
                agentRow("a-1", 1, 500).asWindowMessage(),
                agentRow("a-2", 2, 2000).asWindowMessage(),
                optimistic,
            ),
        )
        val store = MessageWindowStore("s", api, backgroundScope, initialState = initial)

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        // The hub appends its pending prompt to the context response
        // out-of-band, past the bounded window's own newest row.
        val pending = pendingPromptRow("p-6", 16, 6000)
        api.releaseContext(contextResponse(
            messages = contextRows() + pending,
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 6000L to 16L,
            hasMore = true,
        ))
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())

        val state = store.state.value
        // Optimistic row survives; baseline server rows are replaced.
        assertEquals(listOf("l1") + (1..5).map { "c-$it" } + "p-6", state.messages.map { it.id })
        // The forward cursor derives from the contiguous context rows only.
        assertEquals(MessagePosition(5000, 15), state.contextNewestPosition)
        assertTrue(state.hasMoreNewer)
        assertEquals(MessagePosition(6000, 16), state.newestPosition)
        assertEquals(MessagePosition(1000, 10), state.oldestPosition)
        assertEquals(MessageViewMode.History, state.viewMode)
    }

    @Test
    fun `rows arriving over SSE while the request is in flight survive without advancing the cursor`() = runTest {
        val api = GatedMessagesApi()
        val initial = MessageWindowState(
            "s", epoch = 1, newestPosition = MessagePosition(500, 1),
            messages = listOf(agentRow("a-1", 1, 500).asWindowMessage()),
        )
        val store = MessageWindowStore("s", api, backgroundScope, initialState = initial)

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        store.ingestSseMessages(listOf(agentRow("s-9", 29, 9000).asWindowMessage()))
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 9000L to 29L,
            hasMore = true,
        ))
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())

        val state = store.state.value
        // The concurrent SSE row survives the replacement…
        assertEquals((1..5).map { "c-$it" } + "s-9", state.messages.map { it.id })
        // …but must not advance the forward cursor, or the history between it
        // and the head would be stranded past the cursor.
        assertEquals(MessagePosition(5000, 15), state.contextNewestPosition)
        assertTrue(state.hasMoreNewer)
        assertEquals(MessagePosition(9000, 29), state.newestPosition)
    }

    @Test
    fun `an epoch change on the context response is adopted directly`() = runTest {
        val api = GatedMessagesApi()
        val store = MessageWindowStore("s", api, backgroundScope,
            initialState = MessageWindowState("s", epoch = 1))
        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-3",
            epoch = 2,
            nextBefore = 1000L to 10L,
            snapshotHead = 5000L to 15L,
        ))
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())
        assertEquals(2L, store.state.value.epoch)
        assertNull(store.state.value.warning)
    }

    // ---------------------------------------------------- unavailable targets --

    @Test
    fun `a null context response forces the next tail sync to replace the window`() = runTest {
        val api = GatedMessagesApi()
        val initial = MessageWindowState(
            "s", epoch = 1, messages = listOf(agentRow("a-1", 1, 500).asWindowMessage()),
        )
        val store = MessageWindowStore("s", api, backgroundScope, initialState = initial)

        val load = backgroundScope.async { store.loadMessageContext("gone") }
        assertEquals("gone", api.contextArrivals.receive())
        api.releaseContext(null)
        assertEquals(MessageContextLoadResult.Unavailable, load.await())

        val state = store.state.value
        assertTrue(state.requiresLatestReset)
        assertEquals(false, state.isLoadingMore)
        assertNull(state.warning)
        assertNull(state.contextNewestPosition)
        assertEquals(listOf("a-1"), state.messages.map { it.id })

        // An empty window has nothing to replace: the flag stays off.
        val empty = MessageWindowStore("s2", api, backgroundScope)
        val emptyLoad = backgroundScope.async { empty.loadMessageContext("gone") }
        assertEquals("gone", api.contextArrivals.receive())
        api.releaseContext(null)
        assertEquals(MessageContextLoadResult.Unavailable, emptyLoad.await())
        assertEquals(false, empty.state.value.requiresLatestReset)
    }

    @Test
    fun `unavailable context does not index the current window before or after the request`() = runTest {
        val rows = List(600) { index -> agentRow("old-$index", index + 1L, index + 500L).asWindowMessage() }
        for (missingInResponse in listOf(false, true)) {
            val api = GatedMessagesApi()
            val reads = java.util.concurrent.atomic.AtomicInteger()
            val observed = object : AbstractList<app.hapi.protocol.window.WindowMessage>() {
                override val size: Int = rows.size
                override fun get(index: Int) = rows[index].also { reads.incrementAndGet() }
            }
            val store = MessageWindowStore("s", api, backgroundScope,
                initialState = MessageWindowState("s", epoch = 1, messages = observed))
            val load = backgroundScope.async { store.loadMessageContext("not-present") }
            assertEquals("not-present", api.contextArrivals.receive())
            assertEquals(0, reads.get(), "reserving the search must not index history")
            api.releaseContext(if (missingInResponse) contextResponse(
                messages = contextRows(), targetMessageId = "not-present", epoch = 1,
                nextBefore = 1000L to 10L, snapshotHead = 5000L to 15L,
            ) else null)
            assertEquals(MessageContextLoadResult.Unavailable, load.await())
            assertEquals(0, reads.get(), "an unavailable context must not index unused history")
            assertTrue(store.state.value.requiresLatestReset)
        }
    }

    @Test
    fun `a context response without the target row warns and forces a reset`() = runTest {
        val api = GatedMessagesApi()
        val initial = MessageWindowState(
            "s", epoch = 1, messages = listOf(agentRow("a-1", 1, 500).asWindowMessage()),
        )
        val store = MessageWindowStore("s", api, backgroundScope, initialState = initial)

        val load = backgroundScope.async { store.loadMessageContext("c-99") }
        assertEquals("c-99", api.contextArrivals.receive())
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-99",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 5000L to 15L,
        ))
        assertEquals(MessageContextLoadResult.Unavailable, load.await())

        val state = store.state.value
        assertEquals("The searched message is no longer available", state.warning)
        assertTrue(state.requiresLatestReset)
        assertEquals(false, state.isLoadingMore)
        assertEquals(listOf("a-1"), state.messages.map { it.id })
        assertNull(state.contextNewestPosition)
    }

    @Test
    fun `a failed context request surfaces the warning and clears the loading flag`() = runTest {
        val api = GatedMessagesApi()
        val initial = MessageWindowState(
            "s", epoch = 1, messages = listOf(agentRow("a-1", 1, 500).asWindowMessage()),
        )
        val store = MessageWindowStore("s", api, backgroundScope, initialState = initial)
        api.contextFailures = 1

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        val outcome = load.await()
        assertTrue(outcome is MessageContextLoadResult.Failed)
        assertEquals("context fetch failed", (outcome as MessageContextLoadResult.Failed).error.message)

        val state = store.state.value
        assertEquals("context fetch failed", state.warning)
        assertEquals(false, state.isLoadingMore)
        assertEquals(listOf("a-1"), state.messages.map { it.id })
        assertEquals(false, state.requiresLatestReset)
    }

    // ------------------------------------------------- history-mode behaviors --

    @Test
    fun `older paging continues from the context cursor without gaps or duplicates`() = runTest {
        val api = GatedMessagesApi()
        val store = MessageWindowStore("s", api, backgroundScope,
            initialState = MessageWindowState("s", epoch = 1))

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 5000L to 15L,
            hasMore = true,
        ))
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())

        val first = backgroundScope.async { store.fetchOlder() }
        runCurrent()
        assertEquals(MessagesQuery.Before(beforeAt = 1000, beforeSeq = 10, limit = 200), api.requests.single())
        api.release(beforePage(
            listOf(agentRow("o-9", 9, 900), agentRow("o-8", 8, 800)),
            epoch = 1, nextBefore = 800L to 8L, hasMore = true,
        ))
        assertEquals(
            OlderLoadOutcome.Applied(historyVersion = 2, hasMore = true, addedRenderableCount = 2),
            first.await(),
        )

        val second = backgroundScope.async { store.fetchOlder() }
        runCurrent()
        assertEquals(
            listOf(
                MessagesQuery.Before(beforeAt = 1000, beforeSeq = 10, limit = 200),
                MessagesQuery.Before(beforeAt = 800, beforeSeq = 8, limit = 200),
            ),
            api.requests,
        )
        api.release(beforePage(
            listOf(agentRow("o-7", 7, 700), agentRow("o-6", 6, 600)),
            epoch = 1, nextBefore = null, hasMore = false,
        ))
        assertEquals(
            OlderLoadOutcome.Applied(historyVersion = 3, hasMore = false, addedRenderableCount = 2),
            second.await(),
        )

        val state = store.state.value
        assertEquals(
            listOf("o-6", "o-7", "o-8", "o-9") + (1..5).map { "c-$it" },
            state.messages.map { it.id },
        )
        assertEquals(false, state.hasMore)
        assertNull(state.oldestPosition)
    }

    @Test
    fun `a tail sync after a context jump keeps the history window intact`() = runTest {
        val api = GatedMessagesApi()
        val store = MessageWindowStore("s", api, backgroundScope,
            initialState = MessageWindowState("s", epoch = 1))

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 9000L to 29L,
            hasMore = true,
        ))
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())
        val history = store.state.value
        assertTrue(history.hasMoreNewer)

        val sync = launch { store.syncTail() }
        runCurrent()
        // requiresLatestReset sends the sync down the authoritative latest path.
        assertTrue(api.requests.single() is MessagesQuery.Latest)
        api.release(latestPage(contextRows() + listOf(agentRow("n-9", 29, 9000)), epoch = 1))
        sync.join()

        val state = store.state.value
        assertEquals(history.messages, state.messages)
        assertEquals(history.contextNewestPosition, state.contextNewestPosition)
        assertEquals(history.hasMoreNewer, state.hasMoreNewer)
        assertEquals(history.oldestPosition, state.oldestPosition)
        assertEquals(history.newestPosition, state.newestPosition)
        assertEquals(false, state.isSyncingTail)
    }

    @Test
    fun `a newest-side trim clamps the forward cursor back to the retained rows`() = runTest {
        val api = GatedMessagesApi()
        val store = MessageWindowStore("s", api, backgroundScope,
            initialState = MessageWindowState("s", epoch = 1))

        val rows = (1L..650L).map { agentRow("c-$it", it, it * 1000) }
        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        api.releaseContext(contextResponse(
            messages = rows,
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = null,
            snapshotHead = 700000L to 700L,
            hasMore = true,
        ))
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())
        assertEquals(MessagePosition(650000, 650), store.state.value.contextNewestPosition)

        // One live SSE row overflows the 600-row history budget: the prepend
        // trim keeps the oldest rows and must pull the forward cursor back to
        // the retained boundary instead of leaving it past trimmed rows.
        store.ingestSseMessages(listOf(agentRow("s-651", 651, 651000).asWindowMessage()))

        val state = store.state.value
        assertEquals(600, state.messages.size)
        assertEquals("c-1", state.messages.first().id)
        assertEquals("c-600", state.messages.last().id)
        assertEquals(MessagePosition(600000, 600), state.contextNewestPosition)
        assertTrue(state.hasMoreNewer)
        assertTrue(state.requiresLatestReset)
    }

    // ----------------------------------------------------------- persistence --

    @Test
    fun `local rows sent while reading a context window persist under a degraded head`() = runTest {
        val snapshots = WindowSnapshots(temp.newFolder(), io = Dispatchers.Unconfined)
        val api = GatedMessagesApi()
        val store = MessageWindowStore("s", api, backgroundScope, snapshots = snapshots,
            initialState = MessageWindowState("s", epoch = 1))

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 9000L to 29L,
            hasMore = true,
        ))
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())
        assertTrue(store.state.value.contextNewestPosition != null)

        // A send issued while reading history lands at the live end.
        store.appendOptimistic(localId = "l9", text = "sent from history", createdAt = 9500)
        store.updateStatus("l9", MessageStatus.Queued)

        val persisted = snapshots.load("s")!!
        // The rows stop at (5000,15) while the window records the head
        // (9000,29): the persisted head must degrade to null so hydration
        // demands the authoritative latest page instead of a cursor
        // catch-up that skips the interval in between…
        assertNull(persisted.newestPositionAt)
        assertNull(persisted.newestPositionSeq)
        // …while the local row stays durable.
        assertEquals((1..5).map { "c-$it" } + "l9", persisted.messages.map { it.id })

        val hydrated = MessageWindowLogic.hydrate("s", persisted)
        assertTrue(hydrated.requiresLatestReset)
        assertNull(hydrated.contextNewestPosition)
        assertEquals(MessageStatus.Queued, hydrated.messages.last().status)
    }

    @Test
    fun `consuming or removing a queued row while reading a context window stays durable`() = runTest {
        val snapshots = WindowSnapshots(temp.newFolder(), io = Dispatchers.Unconfined)
        val api = GatedMessagesApi()
        val queued = buildOptimisticMessage(
            localId = "l1",
            text = "queued before the jump",
            createdAt = 500,
            status = MessageStatus.Queued,
        )
        val initial = MessageWindowState(
            "s", epoch = 1,
            messages = listOf(agentRow("a-1", 1, 500).asWindowMessage(), queued),
        )
        val store = MessageWindowStore("s", api, backgroundScope, snapshots = snapshots,
            initialState = initial)

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 9000L to 29L,
            hasMore = true,
        ))
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())
        // The queued row survived the context apply as a local row.
        assertEquals(listOf("l1") + (1..5).map { "c-$it" }, store.state.value.messages.map { it.id })

        // Consumption while reading history must not revive as a queued row
        // after a restart.
        store.markConsumed(listOf("l1"), invokedAt = 9600)
        val consumed = snapshots.load("s")!!
        val consumedRow = consumed.messages.single { it.id == "l1" }
        assertEquals(MessageStatus.Sent, consumedRow.status)
        assertEquals(9600L, consumedRow.invokedAtOrNull)
        assertNull(consumed.newestPositionAt)

        // A cancel/removal is just as durable — no stale queued row revives
        // from an older snapshot file.
        store.removeMessage("l1")
        val removed = snapshots.load("s")!!
        assertEquals((1..5).map { "c-$it" }, removed.messages.map { it.id })
        assertNull(removed.newestPositionAt)
    }

    @Test
    fun `leaving the context window persists a snapshot that hydrates reset-flagged`() = runTest {
        val snapshots = WindowSnapshots(temp.newFolder(), io = Dispatchers.Unconfined)
        val api = GatedMessagesApi()
        val store = MessageWindowStore("s", api, backgroundScope, snapshots = snapshots,
            initialState = MessageWindowState("s", epoch = 1))

        val load = backgroundScope.async { store.loadMessageContext("c-3") }
        assertEquals("c-3", api.contextArrivals.receive())
        api.releaseContext(contextResponse(
            messages = contextRows(),
            targetMessageId = "c-3",
            epoch = 1,
            nextBefore = 1000L to 10L,
            snapshotHead = 9000L to 29L,
            hasMore = true,
        ))
        assertEquals(MessageContextLoadResult.Loaded(1), load.await())

        // Tail re-entry clears the forward cursor and forces a latest reset.
        store.setViewMode(MessageViewMode.Tail)

        val persisted = snapshots.load("s")!!
        val hydrated = MessageWindowLogic.hydrate("s", persisted)
        // The rows stop short of the head the window had recorded, so the
        // rehydrated window must demand an authoritative latest page instead
        // of a cursor catch-up that would strand the skipped interval.
        assertTrue(hydrated.requiresLatestReset)
        assertNull(hydrated.contextNewestPosition)
        assertEquals(false, hydrated.hasMoreNewer)
        assertEquals((1..5).map { "c-$it" }, hydrated.messages.map { it.id })
    }
}
