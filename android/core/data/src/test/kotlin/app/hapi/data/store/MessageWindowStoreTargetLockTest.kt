package app.hapi.data.store

import app.hapi.data.api.MessagesApi
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.window.MessagePosition
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.window.MessageWindowState
import app.hapi.protocol.window.VISIBLE_WINDOW_SIZE
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.QueuedStateResponse
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Test

/**
 * Web `messageWindowTargetLocks` ported to the window store: while one
 * searched row is being opened the window belongs to that jump, so the four
 * background ways back into it — activation, tail sync, gap recovery and the
 * tail retry ladder — all stand down (`message-window-store.ts:2574`, `:2666`,
 * `:2734`, `:1793`). The release is the caller's, and a superseded jump's late
 * release must not let go of the newer one's window.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class MessageWindowStoreTargetLockTest {

    // ------------------------------------------------------------- fixtures --

    private fun agentRow(id: String, seq: Long, at: Long): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = seq,
        createdAt = at,
        invokedAt = OptionalField.Present(at),
        content = buildJsonObject {
            put("role", "agent")
            putJsonObject("content") {
                put("type", "codex")
                putJsonObject("data") {
                    put("type", "message")
                    put("message", id)
                }
            }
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
                nextBeforeAt = oldest?.positionAt,
                nextBeforeSeq = oldest?.seq,
                nextAfterAt = null,
                nextAfterSeq = null,
                snapshotHeadAt = newest?.positionAt,
                snapshotHeadSeq = newest?.seq,
                hasMore = false,
            ),
        )
    }

    private fun afterPage(messages: List<DecryptedMessage>, epoch: Long): MessagesResponse {
        val newest = messages.lastOrNull()
        return MessagesResponse(
            messages = messages,
            page = MessagesPage(
                direction = "after",
                limit = 200,
                epoch = epoch,
                reset = false,
                nextBeforeAt = null,
                nextBeforeSeq = null,
                nextAfterAt = newest?.positionAt,
                nextAfterSeq = newest?.seq,
                snapshotHeadAt = newest?.positionAt,
                snapshotHeadSeq = newest?.seq,
                hasMore = false,
            ),
        )
    }

    /** Api whose pages are released by the test, so "no request was made" is observable. */
    private class GatedApi : MessagesApi {
        val requests = mutableListOf<MessagesQuery>()
        private val pages = Channel<MessagesResponse>(Channel.UNLIMITED)

        fun release(page: MessagesResponse) {
            check(pages.trySend(page).isSuccess)
        }

        override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
            requests += query
            return pages.receive()
        }

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse =
            QueuedStateResponse(emptyList(), emptyList())

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? = null
    }

    // --------------------------------------------------------------- guards --

    @Test
    fun `a locked window keeps its rows through activation`() = runTest {
        val store = MessageWindowStore(
            "s",
            GatedApi(),
            backgroundScope,
            initialState = MessageWindowState(
                sessionId = "s",
                viewMode = MessageViewMode.History,
                epoch = 1,
                hasMore = true,
                oldestPosition = MessagePosition(1000, 1),
                newestPosition = MessagePosition(800_000, 800),
                messages = (1L..800L).map { agentRow("a-$it", it, it * 1000).asWindowMessage() },
            ),
            historyRetentionLimit = 800,
        )

        store.setTargetLock(true, locatedMessageId = "a-500")
        store.activate()
        // Neither the visible-window trim nor the tail-mode switch happened:
        // the rows the jump is about to scroll to are still there.
        assertEquals(800, store.state.value.messages.size)
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        assertFalse(store.state.value.preferLatestOnActivation)
        assertEquals("a-500", store.locatedMessageId)

        store.setTargetLock(false, locatedMessageId = "a-500")
        store.activate()
        assertEquals(VISIBLE_WINDOW_SIZE, store.state.value.messages.size)
        assertEquals(MessageViewMode.Tail, store.state.value.viewMode)
        assertTrue(store.state.value.preferLatestOnActivation)
        assertFalse(store.isTargetLocked)
        assertNull(store.locatedMessageId)
    }

    @Test
    fun `a locked window issues no tail sync`() = runTest {
        val api = GatedApi()
        val store = MessageWindowStore("s", api, backgroundScope)

        store.setTargetLock(true)
        store.syncTail()
        store.syncTail(ensureAfterCurrent = true)
        runCurrent()
        assertTrue(api.requests.isEmpty(), "a locked window is not read into by the tail")
        assertFalse(store.state.value.isSyncingTail)

        store.setTargetLock(false)
        val sync = launch { store.syncTail() }
        runCurrent()
        assertEquals(1, api.requests.size)
        assertTrue(api.requests.single() is MessagesQuery.Latest)
        api.release(latestPage(listOf(agentRow("tail", 1, 1000)), epoch = 1))
        sync.join()
        assertEquals(listOf("tail"), store.state.value.messages.map { it.id })
    }

    @Test
    fun `a locked window is not reclaimed by a gap resume and is afterwards`() = runTest {
        val api = GatedApi()
        val store = MessageWindowStore(
            "s",
            api,
            backgroundScope,
            initialState = MessageWindowState(
                sessionId = "s",
                viewMode = MessageViewMode.History,
                epoch = 1,
                oldestPosition = MessagePosition(1000, 1),
                newestPosition = MessagePosition(3000, 3),
                messages = (1L..3L).map { agentRow("a-$it", it, it * 1000).asWindowMessage() },
            ),
        )

        store.setTargetLock(true, locatedMessageId = "a-2")
        store.recoverAfterGapResume()
        runCurrent()
        // The gap's catch-up and its latest-page upsert both stand down: the
        // context the reader jumped to is not replaced by the session's tail.
        assertTrue(api.requests.isEmpty())
        assertFalse(store.state.value.pendingGapRecovery)
        assertEquals(listOf("a-1", "a-2", "a-3"), store.state.value.messages.map { it.id })

        store.setTargetLock(false, locatedMessageId = "a-2")
        val recovered = launch { store.recoverAfterGapResume() }
        runCurrent()
        assertTrue(store.state.value.pendingGapRecovery)
        assertTrue(api.requests.single() is MessagesQuery.After, "the released window catches its cursor up")

        api.release(afterPage(listOf(agentRow("a-4", 4, 4000)), epoch = 1))
        runCurrent()
        api.release(latestPage(listOf(agentRow("a-4", 4, 4000), agentRow("a-5", 5, 5000)), epoch = 1))
        recovered.join()
        assertEquals(listOf("a-1", "a-2", "a-3", "a-4", "a-5"), store.state.value.messages.map { it.id })
        assertFalse(store.state.value.pendingGapRecovery)
    }

    @Test
    fun `a locked window arms no trailing tail run`() = runTest {
        val api = GatedApi()
        val store = MessageWindowStore("s", api, backgroundScope)

        val first = launch { store.syncTail() }
        runCurrent()
        assertEquals(1, api.requests.size)

        store.setTargetLock(true)
        // A trailing run requested behind the in-flight one would start past
        // every guard the moment that run finished; the lock drops the request.
        store.syncTail(ensureAfterCurrent = true)
        api.release(latestPage(listOf(agentRow("tail", 1, 1000)), epoch = 1))
        first.join()
        runCurrent()
        assertEquals(1, api.requests.size, "no second page was asked for while the window was held")

        store.setTargetLock(false)
        val after = launch { store.syncTail(ensureAfterCurrent = true) }
        runCurrent()
        assertEquals(2, api.requests.size)
        api.release(latestPage(listOf(agentRow("tail", 1, 1000)), epoch = 1))
        after.join()
    }

    /** The fourth guard: the tail retry ladder is the app's, and it reads [MessageWindowStore.isTargetLocked]. */
    @Test
    fun `the lock is visible to the tail retry ladder`() = runTest {
        val store = MessageWindowStore("s", GatedApi(), backgroundScope)
        assertFalse(store.isTargetLocked)
        store.setTargetLock(true, locatedMessageId = "a-1")
        assertTrue(store.isTargetLocked)
        store.setTargetLock(false, locatedMessageId = "a-1")
        assertFalse(store.isTargetLocked)
    }

    // -------------------------------------------------------------- release --

    @Test
    fun `a superseded jump's release leaves the newer lock in force`() = runTest {
        val store = MessageWindowStore("s", GatedApi(), backgroundScope)

        store.setTargetLock(true, locatedMessageId = "new")
        store.setTargetLock(false, locatedMessageId = "old")
        assertTrue(store.isTargetLocked, "the older jump's exit is not the newer one's")
        assertEquals("new", store.locatedMessageId)

        store.setTargetLock(false, locatedMessageId = "new")
        assertFalse(store.isTargetLocked)
        assertNull(store.locatedMessageId)
    }

    @Test
    fun `an invalidated window drops its lock with it`() = runTest {
        val store = MessageWindowStore("s", GatedApi(), backgroundScope)
        store.setTargetLock(true, locatedMessageId = "a-1")
        store.clear()
        assertFalse(store.isTargetLocked)
        assertNull(store.locatedMessageId)
    }
}
