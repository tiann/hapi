package app.hapi.data.store

import app.hapi.data.api.MessagesApi
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.window.MessagePosition
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.window.MessageWindowState
import app.hapi.protocol.window.NewerLoadOutcome
import app.hapi.protocol.window.OlderLoadOutcome
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.QueuedStateResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * P6o forward paging, async half (web `fetchNewerMessages`,
 * `web/src/lib/message-window-store.ts:3069-3074`): a search jump leaves the
 * window short of the head, and `fetchNewer` walks the gap a page at a time
 * until the window reaches it — at which point it is a tail window again.
 * Epoch mismatches take the same authoritative latest replacement the older
 * path uses, and a failed page keeps the rows and the gap.
 */
class MessageWindowStoreNewerTest {

    // ------------------------------------------------------------- fixtures --

    private fun agentRow(id: String, seq: Long, at: Long = seq * 1000): DecryptedMessage = DecryptedMessage(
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

    private fun latestPage(messages: List<DecryptedMessage>, epoch: Long, reset: Boolean = false): MessagesResponse {
        val newest = messages.lastOrNull()
        val oldest = messages.firstOrNull()
        return MessagesResponse(
            messages = messages,
            page = MessagesPage(
                direction = "latest",
                limit = 200,
                epoch = epoch,
                reset = reset,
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

    private fun afterPage(
        messages: List<DecryptedMessage>,
        epoch: Long,
        nextAfter: Pair<Long, Long>?,
        snapshotHead: Pair<Long, Long>?,
        hasMore: Boolean,
    ): MessagesResponse = MessagesResponse(
        messages = messages,
        page = MessagesPage(
            direction = "after",
            limit = 200,
            epoch = epoch,
            reset = false,
            nextBeforeSeq = null,
            nextBeforeAt = null,
            nextAfterSeq = nextAfter?.second,
            nextAfterAt = nextAfter?.first,
            snapshotHeadSeq = snapshotHead?.second,
            snapshotHeadAt = snapshotHead?.first,
            hasMore = hasMore,
        ),
    )

    /** Answers in order; an asked-for surface with nothing scripted is a test failure. */
    private class ScriptedApi : MessagesApi {
        val queries = mutableListOf<MessagesQuery>()
        val afterResponses = ArrayDeque<Result<MessagesResponse>>()
        val latestResponses = ArrayDeque<MessagesResponse>()

        override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
            queries += query
            return when (query) {
                is MessagesQuery.After -> afterResponses.removeFirst().getOrThrow()
                is MessagesQuery.Latest -> latestResponses.removeFirst()
                else -> error("unexpected query ${query::class.simpleName}")
            }
        }

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse =
            QueuedStateResponse(emptyList(), emptyList())

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? =
            error("unexpected context request")
    }

    /** Rows `c-11..c-15` under epoch 1, head at seq 30 — a mid-history search window. */
    private fun contextWindow(messages: List<DecryptedMessage> = (11L..15L).map { agentRow("c-$it", it) }) =
        MessageWindowState(
            sessionId = "s",
            epoch = 1,
            messages = messages.map { it.asWindowMessage() },
            viewMode = MessageViewMode.History,
            hasMore = true,
            oldestPosition = MessagePosition(11000, 11),
            newestPosition = MessagePosition(30000, 30),
            contextNewestPosition = MessagePosition(15000, 15),
            hasMoreNewer = true,
            requiresLatestReset = true,
        )

    // ----------------------------------------------------------------- walk --

    @Test
    fun `a search jump pages forward to the head and becomes a tail window`() = runTest {
        val api = ScriptedApi()
        val store = MessageWindowStore("s", api, backgroundScope, initialState = contextWindow())

        api.afterResponses += Result.success(
            afterPage(
                messages = (16L..20L).map { agentRow("c-$it", it) },
                epoch = 1,
                nextAfter = 20000L to 20L,
                snapshotHead = 30000L to 30L,
                hasMore = true,
            ),
        )
        val first = store.fetchNewer()
        assertEquals(NewerLoadOutcome.Loaded(historyVersion = 1, addedRenderableCount = 5), first)
        var state = store.state.value
        assertEquals((11L..20L).map { "c-$it" }, state.messages.map { it.id })
        assertEquals(MessagePosition(20000, 20), state.contextNewestPosition)
        assertEquals(MessagePosition(30000, 30), state.newestPosition)
        assertTrue(state.hasMoreNewer)
        assertEquals(MessageViewMode.History, state.viewMode)
        assertFalse(state.isLoadingMore)
        // The forward page asked from the context's own cursor, under the
        // window's epoch.
        val query = assertIs<MessagesQuery.After>(api.queries.single())
        assertEquals(15000L, query.afterAt)
        assertEquals(15L, query.afterSeq)
        assertEquals(1L, query.epoch)
        assertEquals(null, query.untilAt)

        api.afterResponses += Result.success(
            afterPage(
                messages = (21L..30L).map { agentRow("c-$it", it) },
                epoch = 1,
                nextAfter = 30000L to 30L,
                snapshotHead = 30000L to 30L,
                hasMore = false,
            ),
        )
        val second = store.fetchNewer()
        assertEquals(NewerLoadOutcome.CaughtUp(historyVersion = 2, addedRenderableCount = 10), second)
        state = store.state.value
        assertEquals((11L..30L).map { "c-$it" }, state.messages.map { it.id })
        // Caught up: the window reaches the head and is a live tail again.
        assertEquals(MessageViewMode.Tail, state.viewMode)
        assertFalse(state.hasMoreNewer)
        assertNull(state.contextNewestPosition)
        assertFalse(state.requiresLatestReset)
        assertEquals(MessagePosition(30000, 30), state.newestPosition)
        assertEquals(MessagePosition(11000, 11), state.oldestPosition)
        assertEquals(2L, state.historyVersion)
        // Nothing left to walk.
        assertEquals(
            NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Exhausted),
            store.fetchNewer(),
        )
        assertEquals(2, api.queries.size)
    }

    @Test
    fun `the row the reader is anchored to survives the forward trim`() = runTest {
        // 600 rows on hand — exactly the history budget — plus a full page.
        fun window(): MessageWindowState {
            val rows = (1L..600L).map { agentRow("m-$it", it) }
            return MessageWindowState(
                sessionId = "s",
                epoch = 1,
                messages = rows.map { it.asWindowMessage() },
                viewMode = MessageViewMode.History,
                hasMore = true,
                oldestPosition = MessagePosition(1000, 1),
                newestPosition = MessagePosition(900000, 900),
                contextNewestPosition = MessagePosition(600000, 600),
                hasMoreNewer = true,
                requiresLatestReset = true,
            )
        }

        fun page() = afterPage(
            messages = (601L..800L).map { agentRow("m-$it", it) },
            epoch = 1,
            nextAfter = 800000L to 800L,
            snapshotHead = 900000L to 900L,
            hasMore = true,
        )

        // No anchor: the old end trims to the budget and the oldest rows go.
        val unanchoredApi = ScriptedApi()
        unanchoredApi.afterResponses += Result.success(page())
        val unanchored = MessageWindowStore("s", unanchoredApi, backgroundScope, initialState = window())
        unanchored.fetchNewer()
        assertEquals(600, unanchored.state.value.messages.size)
        assertEquals("m-201", unanchored.state.value.messages.first().id)
        assertEquals("m-800", unanchored.state.value.messages.last().id)

        // Anchored at m-3 (the id is resolved by the caller at apply time —
        // see ChatViewModel): the window is kept longer rather than moved
        // under the reader.
        val resolvedApi = ScriptedApi()
        resolvedApi.afterResponses += Result.success(page())
        val resolved = MessageWindowStore("s", resolvedApi, backgroundScope, initialState = window())
        resolved.fetchNewer(resolvePreserveMessageId = { "m-3" })
        assertEquals(600 + 200 - 2, resolved.state.value.messages.size)
        assertEquals("m-3", resolved.state.value.messages.first().id)
        assertEquals("m-800", resolved.state.value.messages.last().id)
        assertEquals(
            MessagePosition(3000, 3),
            resolved.state.value.messages.first().let { MessagePosition(it.positionAt, it.seq!!) },
        )
    }

    @Test
    fun `an epoch change falls back to the authoritative latest replacement`() = runTest {
        val api = ScriptedApi()
        val store = MessageWindowStore("s", api, backgroundScope, initialState = contextWindow())
        api.afterResponses += Result.success(
            afterPage(
                messages = (16L..20L).map { agentRow("c-$it", it) },
                // The history was rewritten under the reader.
                epoch = 2,
                nextAfter = 20000L to 20L,
                snapshotHead = 31000L to 31L,
                hasMore = true,
            ),
        )
        api.latestResponses += latestPage(
            messages = listOf(agentRow("fresh-1", 1), agentRow("fresh-2", 2)),
            epoch = 2,
        )

        assertEquals(
            NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.EpochReset),
            store.fetchNewer(),
        )
        val state = store.state.value
        // The authoritative page replaced the stale context rows.
        assertEquals(listOf("fresh-1", "fresh-2"), state.messages.map { it.id })
        assertEquals(2L, state.epoch)
        assertFalse(state.requiresLatestReset)
        assertFalse(state.isLoadingMore)
        assertNull(state.warning)
        assertFalse(state.hasMoreNewer)
        assertNull(state.contextNewestPosition)
        // The row sync ran under the same store (an `After` page is not what
        // replaced the window).
        assertTrue(api.queries.any { it is MessagesQuery.Latest })
        assertFalse(state.isSyncingTail)
    }

    @Test
    fun `a failed forward page keeps the window and the gap it was walking`() = runTest {
        val api = ScriptedApi()
        val store = MessageWindowStore("s", api, backgroundScope, initialState = contextWindow())
        val before = store.state.value.messages
        api.afterResponses += Result.failure(RuntimeException("offline"))

        val outcome = store.fetchNewer()
        assertIs<NewerLoadOutcome.Failed>(outcome)
        assertEquals("offline", assertIs<RuntimeException>(outcome.error).message)
        val state = store.state.value
        assertEquals(before, state.messages)
        assertEquals(MessagePosition(15000, 15), state.contextNewestPosition)
        assertTrue(state.hasMoreNewer)
        assertEquals(MessageViewMode.History, state.viewMode)
        assertFalse(state.isLoadingMore)
        assertFalse(state.isSyncingTail)
        assertEquals("offline", state.warning)
        // The window is still askable: the next page walks on from the same
        // cursor.
        api.afterResponses += Result.success(
            afterPage((16L..20L).map { agentRow("c-$it", it) }, 1, 20000L to 20L, 30000L to 30L, true),
        )
        assertIs<NewerLoadOutcome.Loaded>(store.fetchNewer())
        assertNull(store.state.value.warning)
    }

    @Test
    fun `the forward page is refused while the window has no gap or a page in flight`() = runTest {
        val api = ScriptedApi()
        val busy = MessageWindowStore("s", api, backgroundScope,
            initialState = contextWindow().copy(isLoadingMore = true))
        assertEquals(
            NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Busy),
            busy.fetchNewer(),
        )
        assertEquals(0, api.queries.size)

        val noGap = MessageWindowStore("s2", api, backgroundScope,
            initialState = contextWindow().copy(hasMoreNewer = false))
        assertEquals(
            NewerLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Exhausted),
            noGap.fetchNewer(),
        )
        assertEquals(0, api.queries.size)
    }
}
