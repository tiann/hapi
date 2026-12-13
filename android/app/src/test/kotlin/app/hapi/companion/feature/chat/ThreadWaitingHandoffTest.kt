package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.UserTextBlock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class ThreadWaitingHandoffTest {
    private val waiting = ThreadWaitingRow(
        row = QueuedRowUi(
            id = "queued", localId = "local", text = "Hello", attachmentNames = emptyList(), scheduledAt = null,
            canAct = true, canSteer = false,
        ),
        block = UserTextBlock(
            id = "queued", localId = "local", createdAt = 1, invokedAt = null, text = "Hello",
            attachments = null, status = "sent", originalText = null, meta = null,
        ),
        phase = SendPhase.Sending,
        arrived = false,
    )

    @Test fun `delayed transcript cannot create a gap and a stale waiter cannot create a duplicate`() {
        val handoff = ThreadWaitingHandoff()
        val outstanding = WaitingModel(inThread = waiting, inPanel = emptyList())
        val settled = WaitingModel(inThread = null, inPanel = emptyList(), threadSettlements = mapOf(waiting.key to 7L))
        assertEquals(waiting, handoff.select(outstanding, 6L, emptySet()))
        handoff.commit(waiting)
        assertEquals(waiting, handoff.select(settled, 6L, emptySet()))
        assertNull(handoff.select(settled, 7L, setOf(waiting.presentationKey)))
        assertNull(handoff.select(outstanding, 7L, setOf(waiting.presentationKey)))
        assertNull(handoff.select(settled, 7L, emptySet()), "a filtered or replaced window must not keep a stale row")
    }

    @Test fun `explicit removal is not a settlement and does not leave a ghost`() {
        val handoff = ThreadWaitingHandoff()
        handoff.commit(waiting)
        assertNull(handoff.select(WaitingModel(null, emptyList()), 1L, emptySet()))
    }

    @Test fun `closing the pending panel keeps the quiet send off its tab but opening exposes all actions`() {
        val other = waiting.row.copy(id = "other", localId = "other-local")
        val model = WaitingModel(inThread = waiting, inPanel = listOf(other))
        assertEquals(listOf(other), model.panelRows(open = false))
        assertEquals(listOf(waiting.row, other), model.panelRows(open = true))
    }

    @Test fun `recording a settlement does not change every time an agent streams and is reset on retry`() {
        val placement = WaitingPlacement()
        placement.place(listOf(waiting.row), agentBusy = false, messagesVersion = 1L)
        placement.place(emptyList(), agentBusy = true, settled = setOf(waiting.key), messagesVersion = 2L)
        assertEquals(mapOf(waiting.key to 2L), placement.threadSettlements)
        placement.place(emptyList(), agentBusy = true, settled = setOf(waiting.key), messagesVersion = 9L)
        assertEquals(mapOf(waiting.key to 2L), placement.threadSettlements)
        placement.place(listOf(waiting.row), agentBusy = false, messagesVersion = 10L)
        assertEquals(emptyMap(), placement.threadSettlements)
    }
}
