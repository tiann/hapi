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
 * P6o forward paging, pure half (web `fetchNewerMessages`,
 * `web/src/lib/message-window-store.ts:3069-3074`): the precheck ladder over
 * the context window's own forward cursor, the old-end trim with the reading
 * anchor's exemption, and the caught-up hand-over back to tail mode.
 */
class MessageWindowLogicNewerTest {

    private fun row(id: String, seq: Long, at: Long = seq * 1000): WindowMessage = DecryptedMessage(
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
    ).asWindowMessage()

    private fun afterPage(
        hasMore: Boolean,
        nextAfter: MessagePosition?,
        snapshotHead: MessagePosition?,
        epoch: Long = 1,
    ): MessagesPage = MessagesPage(
        direction = "after",
        limit = PAGE_SIZE,
        epoch = epoch,
        reset = false,
        nextAfterAt = nextAfter?.at,
        nextAfterSeq = nextAfter?.seq,
        snapshotHeadAt = snapshotHead?.at,
        snapshotHeadSeq = snapshotHead?.seq,
        hasMore = hasMore,
    )

    /** A context window stopped mid-history: rows 11..15, head at 30. */
    private fun contextWindow(messages: List<WindowMessage> = (11L..15L).map { row("c-$it", it) }): MessageWindowState =
        MessageWindowState(
            sessionId = "s",
            epoch = 1,
            messages = messages,
            viewMode = MessageViewMode.History,
            oldestPosition = MessagePosition(11000, 11),
            newestPosition = MessagePosition(30000, 30),
            contextNewestPosition = MessagePosition(15000, 15),
            hasMoreNewer = true,
            requiresLatestReset = true,
        )

    @Test
    fun `the precheck walks from the context cursor, not the session head`() {
        val proceed = MessageWindowLogic.newerLoadPrecheck(contextWindow())
        assertEquals(MessageWindowLogic.NewerPrecheck.Proceed(MessagePosition(15000, 15)), proceed)

        // Both directions share one page-load slot.
        assertEquals(
            MessageWindowLogic.NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Busy),
            MessageWindowLogic.newerLoadPrecheck(contextWindow().copy(isLoadingMore = true)),
        )
        assertEquals(
            MessageWindowLogic.NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Busy),
            MessageWindowLogic.newerLoadPrecheck(contextWindow().copy(isSyncingTail = true)),
        )
        // A window that reaches the head has nothing to walk.
        assertEquals(
            MessageWindowLogic.NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Exhausted),
            MessageWindowLogic.newerLoadPrecheck(contextWindow().copy(hasMoreNewer = false)),
        )
        // No forward cursor, or no epoch to validate the page against.
        assertEquals(
            MessageWindowLogic.NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Unavailable),
            MessageWindowLogic.newerLoadPrecheck(contextWindow().copy(contextNewestPosition = null)),
        )
        assertEquals(
            MessageWindowLogic.NewerPrecheck.Stop(OlderLoadOutcome.StopReason.Unavailable),
            MessageWindowLogic.newerLoadPrecheck(contextWindow().copy(epoch = null)),
        )
    }

    @Test
    fun `a forward page advances the cursor from its own boundary and keeps the freshest head`() {
        val previous = contextWindow()
        val next = MessageWindowLogic.applyNewerResponse(
            previous,
            retained = (16L..20L).map { row("c-$it", it) },
            page = afterPage(
                hasMore = true,
                nextAfter = MessagePosition(20000, 20),
                // The session grew since the context was loaded: the reported
                // head wins over the recorded one.
                snapshotHead = MessagePosition(31000, 31),
            ),
            historyVersion = previous.historyVersion + 1,
            preserveMessageId = null,
        )

        assertEquals((11L..20L).map { "c-$it" }, next.messages.map { it.id })
        assertEquals(MessagePosition(20000, 20), next.contextNewestPosition)
        assertEquals(MessagePosition(31000, 31), next.newestPosition)
        assertEquals(MessagePosition(11000, 11), next.oldestPosition)
        assertTrue(next.hasMoreNewer)
        assertFalse(next.isLoadingMore)
        assertNull(next.warning)
        assertEquals(1L, next.historyVersion)
        // Still a history window: the gap is not walked yet.
        assertEquals(MessageViewMode.History, next.viewMode)
    }

    @Test
    fun `the old end trims to the history budget, and the reading anchor is never the row that goes`() {
        // 600 rows already on hand (the history budget), plus one page of 200.
        val existing = (1L..HISTORY_WINDOW_SIZE.toLong()).map { row("m-$it", it) }
        val previous = contextWindow(existing).copy(
            contextNewestPosition = MessagePosition(600000, 600),
            newestPosition = MessagePosition(900000, 900),
            oldestPosition = MessagePosition(1000, 1),
        )
        val page = (1L..200L).map { row("m-${600 + it}", 600 + it) }

        val unanchored = MessageWindowLogic.applyNewerResponse(
            previous, page, afterPage(true, MessagePosition(800000, 800), MessagePosition(900000, 900)),
            historyVersion = 1, preserveMessageId = null,
        )
        assertEquals(HISTORY_WINDOW_SIZE, unanchored.messages.size)
        // The oldest rows are the ones the forward trim takes.
        assertEquals("m-201", unanchored.messages.first().id)
        assertEquals("m-800", unanchored.messages.last().id)

        // A reader anchored at m-3 (a row the trim would otherwise take) keeps
        // it: the window is held longer rather than moved under them.
        val anchored = MessageWindowLogic.applyNewerResponse(
            previous, page, afterPage(true, MessagePosition(800000, 800), MessagePosition(900000, 900)),
            historyVersion = 1, preserveMessageId = "m-3",
        )
        assertEquals(previous.messages.size + page.size - 2, anchored.messages.size)
        // Keeping `merged - anchorIndex` rows holds everything from the
        // anchor down: only the two rows above it go.
        assertEquals("m-3", anchored.messages.first().id)
        assertEquals("m-800", anchored.messages.last().id)
    }

    @Test
    fun `a page that reaches the head hands the window back to tail mode`() {
        val previous = contextWindow()
        val next = MessageWindowLogic.applyNewerResponse(
            previous,
            retained = (16L..30L).map { row("c-$it", it) },
            page = afterPage(
                hasMore = false,
                nextAfter = MessagePosition(30000, 30),
                snapshotHead = MessagePosition(30000, 30),
            ),
            historyVersion = previous.historyVersion + 1,
            preserveMessageId = "c-12",
        )

        assertEquals(MessageViewMode.Tail, next.viewMode)
        assertFalse(next.hasMoreNewer)
        assertNull(next.contextNewestPosition)
        // The window now reaches the head: no authoritative replacement is owed.
        assertFalse(next.requiresLatestReset)
        // The rows it walked are still here, up to the head.
        assertEquals((11L..30L).map { "c-$it" }, next.messages.map { it.id })
        assertEquals(MessagePosition(30000, 30), next.newestPosition)
        assertEquals(MessagePosition(11000, 11), next.oldestPosition)
        assertFalse(next.isLoadingMore)
        // Nothing was trimmed from the old end, and the context page itself
        // reported no older history.
        assertFalse(next.hasMore)
    }

    @Test
    fun `the caught-up hand-over trims like tail mode and is a no-op on a tail window`() {
        val rows = (1L..(VISIBLE_WINDOW_SIZE + 50).toLong()).map { row("m-$it", it) }
        val history = contextWindow(rows).copy(
            contextNewestPosition = MessagePosition(450000, 450),
            newestPosition = MessagePosition(450000, 450),
            hasMore = false,
        )
        val tail = MessageWindowLogic.enterTailAfterCaughtUp(history)
        assertEquals(MessageViewMode.Tail, tail.viewMode)
        assertEquals(VISIBLE_WINDOW_SIZE, tail.messages.size)
        assertEquals("m-51", tail.messages.first().id)
        assertEquals("m-450", tail.messages.last().id)
        assertTrue(tail.hasMore)
        assertEquals(MessagePosition(51000, 51), tail.oldestPosition)
        assertNull(tail.contextNewestPosition)
        assertFalse(tail.hasMoreNewer)
        assertFalse(tail.requiresLatestReset)

        // Already a tail window with nothing left to walk: the same instance.
        val settled = tail.copy(requiresLatestReset = false)
        assertTrue(MessageWindowLogic.enterTailAfterCaughtUp(settled) === settled)
    }
}
