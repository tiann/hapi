package app.hapi.data.store

import app.hapi.data.api.MessagesApi
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.window.MessagePosition
import app.hapi.protocol.window.MessageWindowLogic
import app.hapi.protocol.window.MessageWindowState
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.SyncEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * P6x rewind slicing, async half (web `rewindMessageWindow`,
 * `web/src/lib/message-window-store.ts:3739`): `messages-invalidated` names the
 * local id it cut from, the rows before it stay on screen, and the window
 * demands an authoritative latest page instead of a cursor catch-up — a
 * catch-up from a cursor in front of the cut would re-add the removed rows.
 * The boundary arrives more than once (replayed frames, the rewind POST's own
 * forced resync), so only the first copy slices; a boundary the window does
 * not hold falls back to clearing it.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class MessageWindowStoreRewindTest {

    @get:Rule
    val temp = TemporaryFolder()

    // ------------------------------------------------------------- fixtures --

    private fun row(id: String, seq: Long, localId: String? = null): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = seq,
        localId = localId,
        createdAt = seq * 1_000,
        invokedAt = OptionalField.Present(seq * 1_000),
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

    private fun loadedState(sessionId: String = "s"): MessageWindowState = MessageWindowState(
        sessionId = sessionId,
        messages = listOf(
            row("prefix", 1).asWindowMessage(),
            row("target", 2, localId = GENERATED_BOUNDARY).asWindowMessage(),
            row("suffix", 3).asWindowMessage(),
        ),
        hasMore = false,
        epoch = 1,
        oldestPosition = MessagePosition(1_000, 1),
        newestPosition = MessagePosition(3_000, 3),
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

    /** Api whose pages the test releases, so an in-flight sync is observable. */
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

    // ---------------------------------------------------------------- slice --

    @Test
    fun `a rewind keeps the prefix in front of the boundary and drops the suffix`() = runTest {
        val store = MessageWindowStore("s", GatedApi(), backgroundScope, initialState = loadedState())

        assertTrue(store.rewindTo(GENERATED_BOUNDARY))

        val state = store.state.value
        assertEquals(listOf("prefix"), state.messages.map { it.id })
        // Not a cursor merge: the next sync must ask for the authoritative tail.
        assertTrue(state.requiresLatestReset)
        assertNull(state.epoch)
        assertNull(state.newestPosition)
        assertNull(state.oldestPosition)
        // The rows stay on screen while that page is out.
        assertTrue(state.isSyncingTail)
    }

    @Test
    fun `a boundary outside the loaded window degrades to clearing the window`() = runTest {
        val store = MessageWindowStore("s", GatedApi(), backgroundScope, initialState = loadedState())

        assertTrue(store.rewindTo("never-loaded"))

        // Keeping rows here could show history the cut removed: the web clears
        // too, and the pending tail sync paints the authoritative page.
        assertEquals(emptyList(), store.state.value.messages)
        assertNull(store.state.value.epoch)
    }

    @Test
    fun `a replayed boundary slices once`() = runTest {
        val store = MessageWindowStore("s", GatedApi(), backgroundScope, initialState = loadedState())

        assertTrue(store.rewindTo(GENERATED_BOUNDARY))
        val afterFirst = store.state.value
        // The frame is replayed on reconnect and the rewind POST's own resync
        // races it; the second copy knows nothing new.
        assertFalse(store.rewindTo(GENERATED_BOUNDARY))

        assertEquals(afterFirst, store.state.value)
    }

    @Test
    fun `consecutive boundaries slice in the order they arrive and replay idempotently`() = runTest {
        // prefix · target (first cut) · newer (second cut) · tail
        val state = MessageWindowState(
            sessionId = "s",
            messages = listOf(
                row("prefix", 1).asWindowMessage(),
                row("target", 2, localId = GENERATED_BOUNDARY).asWindowMessage(),
                row("newer", 3, localId = "second-boundary").asWindowMessage(),
                row("tail", 4).asWindowMessage(),
            ),
            epoch = 1,
            oldestPosition = MessagePosition(1_000, 1),
            newestPosition = MessagePosition(4_000, 4),
        )
        val store = MessageWindowStore("s", GatedApi(), backgroundScope, initialState = state)

        // The newer cut lands first (the frames overtake each other): the
        // prefix in front of it is what stays.
        assertTrue(store.rewindTo("second-boundary"))
        assertEquals(listOf("prefix", "target"), store.state.value.messages.map { it.id })
        assertTrue(store.rewindTo(GENERATED_BOUNDARY))
        assertEquals(listOf("prefix"), store.state.value.messages.map { it.id })
        // A late replay of the newer boundary cannot cut again from a prefix
        // that no longer holds it.
        assertFalse(store.rewindTo("second-boundary"))
        assertEquals(listOf("prefix"), store.state.value.messages.map { it.id })
    }

    @Test
    fun `a rewind releases the search lock and lets the reset sync run`() = runTest {
        val api = GatedApi()
        val store = MessageWindowStore("s", api, backgroundScope, initialState = loadedState())
        store.setTargetLock(true, locatedMessageId = "target")
        assertTrue(store.isTargetLocked)

        store.rewindTo(GENERATED_BOUNDARY)

        // Authoritative: the jump's lock goes with the rows the cut removed.
        assertFalse(store.isTargetLocked)
        assertNull(store.locatedMessageId)
        val syncing = backgroundScope.launch { store.syncTail() }
        runCurrent()
        assertEquals(listOf<MessagesQuery>(MessagesQuery.Latest(limit = 200)), api.requests)
        api.release(latestPage(listOf(row("prefix", 1)), epoch = 2))
        syncing.join()
        assertFalse(store.state.value.requiresLatestReset)
    }

    @Test
    fun `a superseded sync cannot commit over the cut`() = runTest {
        val api = GatedApi()
        val store = MessageWindowStore("s", api, backgroundScope, initialState = loadedState())
        // A tail sync is in flight when the rewind lands.
        val syncing = backgroundScope.launch { store.syncTail() }
        runCurrent()
        assertTrue(api.requests.isNotEmpty())

        store.rewindTo(GENERATED_BOUNDARY)
        // The page the superseded run asked for arrives after the cut.
        api.release(latestPage(listOf(row("suffix", 3)), epoch = 1))
        syncing.join()

        assertEquals(listOf("prefix"), store.state.value.messages.map { it.id })
        // The cut's own sync is still owed: nothing replaced the window yet.
        assertTrue(store.state.value.requiresLatestReset)
    }

    @Test
    fun `the truncated prefix reaches disk before the follow-up sync`() = runTest {
        val snapshots = WindowSnapshots(temp.newFolder(), io = Dispatchers.Unconfined)
        val store = MessageWindowStore("s", GatedApi(), backgroundScope, snapshots = snapshots, initialState = loadedState())

        store.rewindTo(GENERATED_BOUNDARY)

        // A kill between the cut and its tail sync must not resurrect the rows
        // the hub just removed: the snapshot holds only the prefix, without a
        // cursor or an epoch, so hydration demands a latest page.
        val persisted = snapshots.load("s")!!
        assertEquals(listOf("prefix"), persisted.messages.map { it.id })
        assertNull(persisted.epoch)
        assertNull(persisted.newestPositionAt)
        assertNull(persisted.oldestPositionAt)
        val hydrated = MessageWindowLogic.hydrate("s", persisted)
        assertEquals(listOf("prefix"), hydrated.messages.map { it.id })
        assertTrue(hydrated.requiresLatestReset)
    }

    // --------------------------------------------------------------- routing --

    @Test
    fun `messages-invalidated without a rewind reason clears the window`() = runTest {
        val store = MessageWindowStore("s", GatedApi(), backgroundScope, initialState = loadedState())

        store.onMessageEvent(SyncEvent.MessagesInvalidated(sessionId = "s"))

        assertEquals(emptyList(), store.state.value.messages)
    }

    @Test
    fun `messages-invalidated naming a rewind boundary slices instead of clearing`() = runTest {
        val store = MessageWindowStore("s", GatedApi(), backgroundScope, initialState = loadedState())

        store.onMessageEvent(
            SyncEvent.MessagesInvalidated(
                sessionId = "s",
                reason = SyncEvent.MessagesInvalidated.REASON_REWIND,
                truncateFromLocalId = GENERATED_BOUNDARY,
            ),
        )

        assertEquals(listOf("prefix"), store.state.value.messages.map { it.id })
    }

    private companion object {
        const val GENERATED_BOUNDARY = "local-target"
    }
}
