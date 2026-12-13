package app.hapi.companion.feature.chat

import app.hapi.companion.R
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The words under a row the agent does not have yet (web
 * `getUserSendStatusKey`): the three in-flight wordings — a compaction, a
 * dispatch being confirmed, a steer still being asked for — and the outcome
 * the reader must resolve, all said only while the hub has the row, and all
 * before where it waits.
 */
class UserSendPhaseTest {

    private fun row(
        sending: Boolean = false,
        queued: Boolean = false,
        parked: Boolean = false,
        indeterminate: Boolean = false,
    ) = QueuedRowUi(
        id = "m", localId = "l-m", text = "m", attachmentNames = emptyList(), scheduledAt = null,
        canAct = true, canSteer = false, indeterminate = indeterminate,
        parked = parked, queued = queued, sending = sending,
    )

    @Test
    fun `an ordinary row says sending then waiting like before`() {
        assertEquals(SendPhase.Sending, sendPhaseOf(row(), agentBusy = true))
        assertEquals(SendPhase.Sending, sendPhaseOf(row(), agentBusy = false))
        assertEquals(SendPhase.Waiting, sendPhaseOf(row(queued = true), agentBusy = true))
        assertEquals(SendPhase.Sending, sendPhaseOf(row(queued = true), agentBusy = false))
        assertEquals(SendPhase.Parked, sendPhaseOf(row(parked = true, queued = true), agentBusy = true))
    }

    @Test
    fun `a row still on this device's wire says sending whatever else is true`() {
        // Web: `row.status !== 'sending'` gates every unsettled wording.
        assertEquals(
            SendPhase.Sending,
            sendPhaseOf(row(sending = true, queued = true), agentBusy = true, waitingForCompaction = true),
        )
        assertEquals(
            SendPhase.Sending,
            sendPhaseOf(row(sending = true, parked = true), agentBusy = true, deliveryPending = true),
        )
        assertEquals(
            SendPhase.Sending,
            sendPhaseOf(row(sending = true, indeterminate = true, queued = true), agentBusy = true),
        )
        assertEquals(
            SendPhase.Sending,
            sendPhaseOf(row(sending = true, queued = true), agentBusy = true, steerPending = true),
        )
    }

    @Test
    fun `the unsettled wordings come before where the row waits`() {
        // Web order: compaction, delivery under way, outcome to resolve, steer
        // being asked for — then parked, then waiting.
        assertEquals(
            SendPhase.CompactionPending,
            sendPhaseOf(
                row(indeterminate = true, parked = true, queued = true), agentBusy = true,
                waitingForCompaction = true, deliveryPending = true,
            ),
        )
        assertEquals(
            SendPhase.DeliveryPending,
            sendPhaseOf(row(indeterminate = true, parked = true, queued = true), agentBusy = true, deliveryPending = true),
        )
        assertEquals(
            SendPhase.OutcomeUnknown,
            sendPhaseOf(row(indeterminate = true, parked = true, queued = true), agentBusy = true),
        )
        assertEquals(
            SendPhase.SteerRequesting,
            sendPhaseOf(row(parked = true, queued = true), agentBusy = true, steerPending = true),
        )
        // The settled words still take their turn below them.
        assertEquals(SendPhase.Parked, sendPhaseOf(row(parked = true, queued = true), agentBusy = true))
        assertEquals(SendPhase.Waiting, sendPhaseOf(row(queued = true), agentBusy = true))
    }

    @Test
    fun `every phase carries its own web wording`() {
        // The label is the string the line shows: one per web key.
        assertEquals(R.string.pending_row_steer_requesting, SendPhase.SteerRequesting.label)
        assertEquals(R.string.pending_row_delivery_pending, SendPhase.DeliveryPending.label)
        assertEquals(R.string.pending_row_compaction_pending, SendPhase.CompactionPending.label)
        assertEquals(R.string.pending_row_unknown, SendPhase.OutcomeUnknown.label)
        assertEquals(R.string.pending_row_waiting, SendPhase.Waiting.label)
        assertEquals(R.string.pending_row_parked, SendPhase.Parked.label)
        assertEquals(R.string.send_status_sending, SendPhase.Sending.label)
        assertEquals(R.string.send_status_failed, SendPhase.Failed.label)
    }
}
