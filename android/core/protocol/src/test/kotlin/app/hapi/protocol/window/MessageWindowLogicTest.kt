package app.hapi.protocol.window

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.OptionalField
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * `markConsumed` steered-marker coverage (slice 6d, web
 * `markMessagesConsumed` steered gate): stamps on matched rows, defaults off,
 * skips failed rows, and re-stamps already-sent rows via the identity-changing
 * copy the ChatViewModel normalize cache relies on.
 */
class MessageWindowLogicTest {

    private fun queuedRow(
        localId: String,
        createdAt: Long = 1000,
        status: MessageStatus? = MessageStatus.Queued,
    ): WindowMessage = WindowMessage(
        wire = DecryptedMessage(
            id = localId,
            seq = null,
            localId = localId,
            createdAt = createdAt,
            invokedAt = OptionalField.Present(null),
            content = buildJsonObject {
                put("role", "user")
                put("content", buildJsonObject {
                    put("type", "text")
                    put("text", localId)
                })
            },
        ),
        status = status,
    )

    private fun stateOf(vararg rows: WindowMessage): MessageWindowState =
        MessageWindowState(sessionId = "s", messages = rows.toList())

    @Test
    fun `markConsumed stamps steered on matched rows`() {
        val row = queuedRow("l-1")
        val next = MessageWindowLogic.markConsumed(stateOf(row), listOf("l-1"), invokedAt = 900, steered = true)
        val stamped = next.messages.single()
        assertTrue(stamped.steered)
        assertEquals(MessageStatus.Sent, stamped.status)
        assertEquals(900L, stamped.invokedAtOrNull)
        // New instance — the ChatViewModel normalize cache identity check
        // (cached.source === message) must re-normalize and re-attach.
        assertFalse(stamped === row)
    }

    @Test
    fun `markConsumed without the steered flag leaves rows unmarked`() {
        val next = MessageWindowLogic.markConsumed(stateOf(queuedRow("l-1")), listOf("l-1"), invokedAt = 900)
        assertFalse(next.messages.single().steered)
        // A second steered pass is idempotent (needsSteered false → same row).
        val stamped = MessageWindowLogic.markConsumed(next, listOf("l-1"), invokedAt = 900, steered = true)
        assertTrue(stamped.messages.single().steered)
        val restamped = MessageWindowLogic.markConsumed(stamped, listOf("l-1"), invokedAt = 901, steered = true)
        assertTrue(restamped.messages.single().steered)
    }

    @Test
    fun `markConsumed skips failed rows for the steered marker too`() {
        val next = MessageWindowLogic.markConsumed(
            stateOf(queuedRow("l-1", status = MessageStatus.Failed)),
            listOf("l-1"),
            invokedAt = 900,
            steered = true,
        )
        val row = next.messages.single()
        assertEquals(MessageStatus.Failed, row.status)
        assertFalse(row.steered)
    }

    @Test
    fun `markConsumed stamps steered on an already-sent row`() {
        // needsStatus false and needsInvokedAt false, but needsSteered true —
        // the state must still change (a normal drain cannot resurrect this,
        // only a steered messages-consumed can).
        val sent = queuedRow("l-1").let { row ->
            row.copy(status = MessageStatus.Sent)
                .withInvokedAt(500)
        }
        val before = stateOf(sent)
        val next = MessageWindowLogic.markConsumed(before, listOf("l-1"), invokedAt = 900, steered = true)
        assertTrue(next.messages.single().steered)
        assertEquals(MessageStatus.Sent, next.messages.single().status)
        // Without the flag the same call is a no-op (early return, same state).
        val untouched = MessageWindowLogic.markConsumed(before, listOf("l-1"), invokedAt = 900)
        assertTrue(untouched === before)
    }

    private fun liveTextRow(
        id: String,
        streamId: String,
        seq: Long,
        at: Long,
        live: Boolean = true,
    ): WindowMessage = WindowMessage(
        wire = DecryptedMessage(
            id = id,
            seq = seq,
            localId = null,
            createdAt = at,
            invokedAt = OptionalField.Present(at),
            content = buildJsonObject {
                put("role", "agent")
                put("content", buildJsonObject {
                    put("type", "codex")
                    put("data", buildJsonObject {
                        put("type", "message")
                        put("id", streamId)
                        put("message", "chunk-$seq")
                        if (live) {
                            put("live", true)
                            put("streamSnapshot", true)
                        }
                    })
                })
            },
        ),
    )

    private fun reasoningRow(
        id: String,
        streamId: String,
        seq: Long,
        at: Long,
    ): WindowMessage = WindowMessage(
        wire = DecryptedMessage(
            id = id,
            seq = seq,
            localId = null,
            createdAt = at,
            invokedAt = OptionalField.Present(at),
            content = buildJsonObject {
                put("role", "agent")
                put("content", buildJsonObject {
                    put("type", "codex")
                    put("data", buildJsonObject {
                        put("type", "reasoning")
                        put("id", streamId)
                        put("message", "think-$seq")
                    })
                })
            },
        ),
    )

    private fun userRow(id: String, seq: Long, at: Long): WindowMessage = WindowMessage(
        wire = DecryptedMessage(
            id = id,
            seq = seq,
            localId = null,
            createdAt = at,
            invokedAt = OptionalField.Present(at),
            content = buildJsonObject {
                put("role", "user")
                put("content", buildJsonObject {
                    put("type", "text")
                    put("text", id)
                })
            },
        ),
    )

    @Test
    fun `R3-05 liveTextStreamId folds live text snapshots while preserving conversation and reasoning streams`() {
        val conversation = (1L..50L).map { userRow("u-$it", it, it * 10) }
        val liveFlood = (1L..VISIBLE_WINDOW_SIZE.toLong()).map { idx ->
            liveTextRow("live-$idx", "stream-text", 1000L + idx, (1000L + idx) * 10, live = true)
        }
        val reasoning = listOf(
            reasoningRow("r-1", "stream-text", 500L, 5000L),
            reasoningRow("r-2", "stream-text", 501L, 5010L),
        )
        val merged = MessageWindowLogic.mergeIntoWindow(
            MessageWindowLogic.createState("s"),
            conversation + reasoning + liveFlood,
        )
        val ids = merged.messages.map { it.id }
        for (u in conversation) {
            assertTrue(u.id in ids, "conversation row ${u.id} must not be evicted by live text snapshots")
        }
        assertEquals(listOf("r-2"), ids.filter { it.startsWith("r-") })
        assertEquals(listOf("live-$VISIBLE_WINDOW_SIZE"), ids.filter { it.startsWith("live-") })
    }

    @Test
    fun `R3-11 toPersisted caps snapshots to tail 80 messages and updates hasMore and oldestPosition`() {
        val rows = (1L..150L).map { userRow("u-$it", it, it * 100) }
        val state = MessageWindowState(
            sessionId = "s",
            messages = rows,
            hasMore = false,
            oldestPosition = MessagePosition(at = 100, seq = 1),
            newestPosition = MessagePosition(at = 15_000, seq = 150),
            epoch = 3,
        )
        val persisted = MessageWindowLogic.toPersisted(state)
        assertEquals(MessageWindowLogic.PERSISTED_TAIL_LIMIT, persisted.messages.size)
        assertEquals("u-71", persisted.messages.first().id)
        assertEquals("u-150", persisted.messages.last().id)
        assertTrue(persisted.hasMore)
        assertEquals(7_100L, persisted.oldestPositionAt)
        assertEquals(71L, persisted.oldestPositionSeq)
        assertEquals(15_000L, persisted.newestPositionAt)
        assertEquals(150L, persisted.newestPositionSeq)
        assertEquals(3, persisted.epoch)

        // Under or equal to 80 messages: preserved verbatim without forcing hasMore.
        val smallRows = rows.take(40)
        val smallState = state.copy(
            messages = smallRows,
            hasMore = false,
            newestPosition = MessagePosition(at = 4_000, seq = 40),
        )
        val smallPersisted = MessageWindowLogic.toPersisted(smallState)
        assertEquals(40, smallPersisted.messages.size)
        assertFalse(smallPersisted.hasMore)
        assertEquals(100L, smallPersisted.oldestPositionAt)
        assertEquals(1L, smallPersisted.oldestPositionSeq)
    }

    // ------------------------------------------- cold-open retry (P6m) --

    private fun latestPage() = MessagesPage(
        direction = "latest",
        limit = 20,
        epoch = 3,
        reset = false,
        nextBeforeSeq = 1,
        nextBeforeAt = 10,
        snapshotHeadSeq = 1,
        snapshotHeadAt = 10,
        hasMore = false,
    )

    /**
     * A failed tail sync leaves its warning behind; the retry that follows
     * clears it the moment it starts (web `beginTailSync`) — but
     * `loadFailed` stays, and that flag is what keeps the failure notice up
     * for the retry instead of trading it for the first-page skeleton and
     * back (web `getMessageWindowLoadStatus`: `retrying`).
     */
    @Test
    fun `a failed tail sync keeps loadFailed through the retry that clears its warning`() {
        val settled = MessageWindowLogic.finishTailSync(
            MessageWindowLogic.beginTailSync(MessageWindowLogic.createState("s")),
            generation = 1,
            warning = "Failed to synchronize messages",
        )
        assertTrue(settled.loadFailed)
        assertFalse(settled.isSyncingTail)
        assertEquals("Failed to synchronize messages", settled.warning)

        val retrying = MessageWindowLogic.beginTailSync(settled)
        assertTrue(retrying.isSyncingTail)
        assertNull(retrying.warning, "the retry's own attempt starts from a clean word")
        assertTrue(retrying.loadFailed, "…while the reader keeps the failure it is retrying")

        // The retry fails too: the word comes back, the flag never blinked.
        val failedAgain = MessageWindowLogic.finishTailSync(retrying, retrying.syncGeneration, "Connection reset")
        assertTrue(failedAgain.loadFailed)
        assertEquals("Connection reset", failedAgain.warning)
    }

    /** Only the sync's own successful settle retires the flag — a page landing first does not. */
    @Test
    fun `loadFailed clears when the retried sync settles without a warning`() {
        val failed = MessageWindowLogic.finishTailSync(
            MessageWindowLogic.beginTailSync(MessageWindowLogic.createState("s")),
            generation = 1,
            warning = "boom",
        )
        val recovering = MessageWindowLogic.beginTailSync(failed)
        val applied = MessageWindowLogic.applyLatestResponse(
            recovering,
            responseMessages = listOf(userRow("u-1", 1, 10)),
            page = latestPage(),
            replaceServerRows = true,
            requestBaseline = emptyMap(),
        )
        assertTrue(applied.loadFailed, "the rows are not the verdict: the sync has not settled yet")

        val settled = MessageWindowLogic.finishTailSync(applied, applied.syncGeneration, warning = null)
        assertFalse(settled.loadFailed)
        assertNull(settled.warning)
        assertEquals(listOf("u-1"), settled.messages.map { it.id })
    }

    /** A superseded attempt commits nothing — its warning, and so the flag, stay as they are. */
    @Test
    fun `a superseded tail sync leaves loadFailed alone`() {
        val failed = MessageWindowLogic.finishTailSync(
            MessageWindowLogic.beginTailSync(MessageWindowLogic.createState("s")),
            generation = 1,
            warning = "boom",
        )
        val superseded = MessageWindowLogic.finishTailSync(failed, generation = 0, warning = null)
        assertTrue(superseded === failed)
    }
}
