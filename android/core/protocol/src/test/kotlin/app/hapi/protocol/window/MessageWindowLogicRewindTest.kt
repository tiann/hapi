package app.hapi.protocol.window

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.OptionalField
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The rewind half of `messages-invalidated` (web `rewindMessageWindow` +
 * `markMessageWindowForLatestReset`): the prefix before the hub's boundary
 * stays on screen, everything from the boundary on is gone, and the window
 * keeps demanding an authoritative latest page instead of a cursor catch-up —
 * a catch-up from a cursor in front of the cut would re-add what it removed.
 */
class MessageWindowLogicRewindTest {

    private fun row(id: String, seq: Long, localId: String? = null): WindowMessage = WindowMessage(
        wire = DecryptedMessage(
            id = id,
            seq = seq,
            localId = localId,
            createdAt = seq * 1_000,
            invokedAt = OptionalField.Present(seq * 1_000),
            content = buildJsonObject {
                put("role", "agent")
                put("content", buildJsonObject {
                    put("type", "text")
                    put("text", id)
                })
            },
        ),
    )

    private fun loadedState(): MessageWindowState = MessageWindowState(
        sessionId = "s",
        messages = listOf(row("prefix", 1), row("target", 2, localId = "target-local"), row("suffix", 3)),
        hasMore = true,
        epoch = 7,
        oldestPosition = MessagePosition(1_000, 1),
        newestPosition = MessagePosition(3_000, 3),
        contextNewestPosition = MessagePosition(3_000, 3),
        hasMoreNewer = true,
        viewMode = MessageViewMode.Tail,
        historyVersion = 5,
        tailRevision = 9,
        syncGeneration = 4,
        olderGeneration = 6,
    )

    @Test
    fun `applyRewind keeps the prefix before the boundary and drops every later row`() {
        val previous = loadedState()
        val next = MessageWindowLogic.applyRewind(previous, boundaryIndex = 1)

        assertEquals(listOf("prefix"), next.messages.map { it.id })
        // The prefix is a new list instance, so the reader re-anchors on it.
        assertEquals(previous.messagesVersion + 1, next.messagesVersion)
    }

    @Test
    fun `applyRewind nulls both cursors and the epoch so the next sync replaces the window`() {
        val next = MessageWindowLogic.applyRewind(loadedState(), boundaryIndex = 1)

        assertTrue(next.requiresLatestReset)
        assertNull(next.epoch)
        assertNull(next.oldestPosition)
        assertNull(next.newestPosition)
        assertNull(next.contextNewestPosition)
        assertFalse(next.hasMoreNewer)
        assertFalse(next.preferLatestOnActivation)
        assertFalse(next.pendingGapRecovery)
        assertFalse(next.isLoadingMore)
        // The reset sync is already owed, so the first page's skeleton never
        // replaces rows the reader can still see.
        assertTrue(next.isSyncingTail)
        assertNull(next.warning)
        assertFalse(next.loadFailed)
    }

    @Test
    fun `applyRewind poisons both generations and keeps the reading position`() {
        val previous = loadedState()
        val next = MessageWindowLogic.applyRewind(previous, boundaryIndex = 2)

        assertEquals(previous.syncGeneration + 1, next.syncGeneration)
        assertEquals(previous.olderGeneration + 1, next.olderGeneration)
        // What the reader already had is untouched: the view mode, the history
        // anchor and the tail handle survive the cut.
        assertEquals(MessageViewMode.Tail, next.viewMode)
        assertEquals(previous.historyVersion, next.historyVersion)
        assertEquals(previous.tailRevision, next.tailRevision)
        assertEquals(previous.hasMore, next.hasMore)
        assertEquals(listOf("prefix", "target"), next.messages.map { it.id })
    }

    @Test
    fun `applyRewind at the head keeps no rows at all`() {
        val next = MessageWindowLogic.applyRewind(loadedState(), boundaryIndex = 0)

        assertEquals(emptyList(), next.messages)
        assertTrue(next.requiresLatestReset)
        assertNull(next.epoch)
        assertTrue(next.isSyncingTail)
    }

    @Test
    fun `applyRewind whose boundary is past the window leaves the state alone`() {
        val previous = loadedState()
        // The caller checks the boundary first; a boundary the window does not
        // hold must not be read as "the whole window is the prefix".
        assertEquals(previous, MessageWindowLogic.applyRewind(previous, previous.messages.size))
    }
}
