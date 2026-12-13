package app.hapi.protocol.window

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.OptionalField
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The unconfirmed-delivery marks (web `markUnconfirmedDelivery` /
 * `markMessagesDispatching` / `markMessagesIndeterminate` /
 * `markMessagesRequeued` / `markMessagesConsumed`): a row held as dispatching
 * says "delivery pending", one held without it says "outcome unknown", and a
 * consume outranks every unsettled-delivery word. Invoked rows never flip
 * back, and a row already in the asked-for state is left as the same instance.
 */
class UnconfirmedDeliveryTest {

    private fun queuedRow(localId: String, status: MessageStatus? = MessageStatus.Queued): WindowMessage =
        WindowMessage(
            wire = DecryptedMessage(
                id = "srv-$localId",
                seq = null,
                localId = localId,
                createdAt = 1000,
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
    fun `markDispatching holds the row as indeterminate with delivery pending`() {
        val row = queuedRow("l-1")
        val next = MessageWindowLogic.markDispatching(stateOf(row), listOf("l-1"))
        val held = next.messages.single()
        assertEquals(MessageStatus.Indeterminate, held.status)
        assertEquals(true, held.wire.deliveryPending)
        assertTrue(held.deliveryPending)
        // A real transition: a new instance, so identity-based baselines see it.
        assertFalse(held === row)
    }

    @Test
    fun `markDispatching on a row already dispatching is a same-instance no-op`() {
        val dispatching = MessageWindowLogic.markDispatching(stateOf(queuedRow("l-1")), listOf("l-1")).messages.single()
        val again = MessageWindowLogic.markDispatching(stateOf(dispatching), listOf("l-1")).messages.single()
        assertSame(dispatching, again)
        // And so is asking for unknown of a row that is already unknown.
        val unknown = MessageWindowLogic.markIndeterminate(stateOf(queuedRow("l-1")), listOf("l-1")).messages.single()
        val asked = MessageWindowLogic.markIndeterminate(stateOf(unknown), listOf("l-1")).messages.single()
        assertSame(unknown, asked)
    }

    @Test
    fun `markIndeterminate clears a row's dispatching hold`() {
        val dispatching = MessageWindowLogic.markDispatching(stateOf(queuedRow("l-1")), listOf("l-1")).messages.single()
        val unknown = MessageWindowLogic.markIndeterminate(stateOf(dispatching), listOf("l-1")).messages.single()
        assertEquals(MessageStatus.Indeterminate, unknown.status)
        assertNull(unknown.wire.deliveryPending)
        assertFalse(unknown.deliveryPending)
    }

    @Test
    fun `an invoked row never flips back to unconfirmed`() {
        val invoked = queuedRow("l-1", status = MessageStatus.Sent).withInvokedAt(900)
        val next = MessageWindowLogic.markDispatching(stateOf(invoked), listOf("l-1"))
        assertSame(invoked, next.messages.single())
        val back = MessageWindowLogic.markIndeterminate(stateOf(invoked), listOf("l-1"))
        assertSame(invoked, back.messages.single())
    }

    @Test
    fun `a dispatching row requeued is a plain queued row again`() {
        val dispatching = MessageWindowLogic.markDispatching(stateOf(queuedRow("l-1")), listOf("l-1")).messages.single()
        val requeued = MessageWindowLogic.markRequeued(stateOf(dispatching), listOf("l-1")).messages.single()
        assertEquals(MessageStatus.Queued, requeued.status)
        assertNull(requeued.wire.deliveryPending)
    }

    @Test
    fun `a consume outranks the dispatching hold`() {
        val dispatching = MessageWindowLogic.markDispatching(stateOf(queuedRow("l-1")), listOf("l-1")).messages.single()
        val consumed = MessageWindowLogic.markConsumed(stateOf(dispatching), listOf("l-1"), invokedAt = 950).messages.single()
        assertEquals(MessageStatus.Sent, consumed.status)
        assertEquals(950L, consumed.invokedAtOrNull)
        assertNull(consumed.wire.deliveryPending, "the consume strips the client hold, as the web's does")
    }

    @Test
    fun `a hub row served with deliveryPending decodes as dispatching`() {
        val wire = DecryptedMessage(
            id = "srv-9",
            localId = "l-9",
            createdAt = 1,
            invokedAt = OptionalField.Present(null),
            deliveryState = "indeterminate",
            deliveryPending = true,
            content = buildJsonObject { put("role", "user") },
        )
        val row = wire.asWindowMessage()
        assertEquals(MessageStatus.Indeterminate, row.status)
        assertTrue(row.deliveryPending)
    }

    @Test
    fun `an only-if-unchanged verdict cannot overwrite a newer word`() {
        val verdictRow = queuedRow("l-1")
        // Newer SSE landed while the verdict's request was out: the row is
        // being dispatched (a new instance).
        val sseWord = MessageWindowLogic.markDispatching(stateOf(verdictRow), listOf("l-1")).messages.single()
        assertEquals(true, sseWord.wire.deliveryPending)

        // The verdict (read against `verdictRow`) says unknown. At the write,
        // the row is no longer the instance it read: refused.
        val next = MessageWindowLogic.markIndeterminate(stateOf(sseWord), listOf("l-1"), onlyIf = mapOf("l-1" to verdictRow))
        assertSame(sseWord, next.messages.single(), "the write-time guard keeps the newer dispatching word")

        // A requeued verdict, and a drop, are refused the same way.
        assertSame(sseWord, MessageWindowLogic.markRequeued(stateOf(sseWord), listOf("l-1"), onlyIf = mapOf("l-1" to verdictRow)).messages.single())
        assertSame(sseWord, MessageWindowLogic.reconcileQueuedLocalIds(stateOf(sseWord), listOf("l-1"), emptyList(), onlyIf = mapOf("l-1" to verdictRow)).messages.single())

        // With the row it read, the verdict applies as it would without a guard.
        val current = queuedRow("l-1")
        val applied = MessageWindowLogic.markIndeterminate(stateOf(current), listOf("l-1"), onlyIf = mapOf("l-1" to current))
        assertEquals(MessageStatus.Indeterminate, applied.messages.single().status)
    }

    @Test
    fun `a client answer neither un-confirms a hub word nor un-takes a row`() {
        // The hub's unconfirmed word arrived while the POST was out.
        val unconfirmed = MessageWindowLogic.markIndeterminate(stateOf(queuedRow("l-1")), listOf("l-1")).messages.single()
        assertSame(unconfirmed, MessageWindowLogic.updateStatus(stateOf(unconfirmed), "l-1", MessageStatus.Sent).messages.single(),
            "a late sent word does not un-confirm the delivery")
        assertSame(unconfirmed, MessageWindowLogic.updateStatus(stateOf(unconfirmed), "l-1", MessageStatus.Queued).messages.single(),
            "a late queued word does not either")
        // Failure outranks the hub's word (web: `failed` first in the row rules).
        assertEquals(MessageStatus.Failed, MessageWindowLogic.updateStatus(stateOf(unconfirmed), "l-1", MessageStatus.Failed).messages.single().status)

        // A taken row is not put back to waiting by a late answer.
        val taken = MessageWindowLogic.markConsumed(stateOf(queuedRow("l-2")), listOf("l-2"), invokedAt = 900).messages.single()
        assertEquals(MessageStatus.Sent, taken.status)
        assertSame(taken, MessageWindowLogic.updateStatus(stateOf(taken), "l-2", MessageStatus.Queued).messages.single())

        // The client's own sending row still takes the answer's word.
        assertEquals(
            MessageStatus.Sent,
            MessageWindowLogic.updateStatus(stateOf(queuedRow("l-3", MessageStatus.Sending)), "l-3", MessageStatus.Sent)
                .messages.single().status,
        )
    }

    @Test
    fun `rows without the localId, or off the list, are untouched`() {
        val other = queuedRow("l-2")
        val next = MessageWindowLogic.markDispatching(stateOf(other), listOf("l-1"))
        assertSame(other, next.messages.single())
    }
}
