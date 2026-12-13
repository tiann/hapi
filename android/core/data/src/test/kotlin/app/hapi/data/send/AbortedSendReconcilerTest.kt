package app.hapi.data.send

import app.hapi.data.api.AbortedSendApi
import app.hapi.data.api.MessagesQuery
import app.hapi.data.api.MessagesApi
import app.hapi.data.store.MessageWindowStore
import app.hapi.protocol.wire.CancelMessageResponse
import app.hapi.protocol.wire.InvokedLocalMessage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.WindowMessage
import app.hapi.protocol.window.buildOptimisticMessage
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * The web's `useAbortedSendReconciler.test.tsx`, case by case. The hub is asked after a second,
 * and again after two and then five (the last wait repeats), so that time can be followed.
 */
class AbortedSendReconcilerTest {

    private val hub = FakeHub()
    private var clock = 1_000L
    private val heard = ArrayList<AbortedSendNotice>()
    private lateinit var ledger: AbortedSendLedger
    private lateinit var reconciler: AbortedSendReconciler
    private lateinit var window: MessageWindowStore

    private suspend fun TestScope.start(chatOpen: Boolean = true) {
        ledger = AbortedSendLedger(AbortedSendStore.InMemory(), backgroundScope, now = { clock })
        ledger.whenLoaded()
        ledger.watch(S) { heard += it.notice }
        window = MessageWindowStore(S, hub, backgroundScope)
        reconciler = AbortedSendReconciler(ledger, hub, backgroundScope, probeDelayMs = 1_000, probeAgainMs = listOf(2_000, 5_000))
        reconciler.start()
        if (chatOpen) reconciler.attach(S, window)
        runCurrent()
    }

    /** Lets what is due now land. */
    private fun TestScope.settle() = runCurrent()

    /** Lets time pass, with what it sets off. */
    private fun TestScope.pass(ms: Long) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private fun rows(): List<WindowMessage> = window.state.value.messages

    /** The row the hub echoes for a send: its own id, the send's local id. */
    private fun hubRow(localId: String, serverId: String = "srv:$localId", invokedAt: Long? = null): WindowMessage =
        buildOptimisticMessage(localId, "hello", createdAt = 1).let { own ->
            var row = own.copy(wire = own.wire.copy(id = serverId, seq = 1), status = null)
            if (invokedAt != null) row = row.withInvokedAt(invokedAt)
            row
        }

    @Test
    fun `the row the hub kept of a send cancelled in flight is cancelled for real, and the user is told`() = runTest {
        start()
        ledger.mark(S, "l1")
        settle()
        assertTrue(hub.cancels.isEmpty(), "nothing is asked until the hub has a row, or the pause is up")

        window.appendOptimistic(hubRow("l1"))
        settle()

        assertEquals(listOf("srv:l1"), hub.cancels, "the hub's own id, and the page's own request")
        assertTrue("l1" in hub.remembered)
        assertFalse(ledger.isAborted(S, "l1"), "its fate is settled")
        assertTrue(rows().isEmpty())
        assertEquals(listOf(AbortedSendNotice.CANCELLED), heard)
    }

    @Test
    fun `a row that turns up already taken reads as sent, and the user is told the cancel was too late`() = runTest {
        start()
        ledger.mark(S, "l1")
        settle()
        window.appendOptimistic(hubRow("l1", invokedAt = 77))
        settle()

        assertTrue(hub.cancels.isEmpty(), "the hub is not asked about a message the agent already took")
        assertEquals(listOf(AbortedSendNotice.CANCEL_TOO_LATE), heard)
        assertFalse(ledger.isAborted(S, "l1"))
        assertEquals(77L, rows().single().invokedAtOrNull)
    }

    @Test
    fun `with no echo, the hub is asked by local id, and what it holds is cancelled there`() = runTest {
        start()
        hub.holding += "l1"
        ledger.mark(S, "l1")
        settle()
        assertTrue(hub.stateAsks.isEmpty())

        pass(1_000)

        assertEquals(listOf(listOf("l1")), hub.stateAsks)
        assertEquals(listOf("l1"), hub.cancels)
        assertEquals(listOf(AbortedSendNotice.CANCELLED), heard)
        assertFalse(ledger.isAborted(S, "l1"))
        assertTrue(hub.holding.isEmpty())
    }

    @Test
    fun `the hub's word that the agent took the message is told as too late`() = runTest {
        start()
        hub.taken["l1"] = 9
        ledger.mark(S, "l1")
        settle()

        pass(1_000)

        assertTrue(hub.cancels.isEmpty())
        assertEquals(listOf(AbortedSendNotice.CANCEL_TOO_LATE), heard)
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `a cancel the hub remembers settles it at once, and takes the device's own copy of the row away`() = runTest {
        start()
        // The row action told the hub as the send was stopped, and the hub remembers.
        hub.remembered += "l1"
        ledger.mark(S, "l1")
        window.appendOptimistic(buildOptimisticMessage("l1", "hello", createdAt = 1))
        settle()
        assertTrue(rows().isNotEmpty(), "the device's own copy waits, hidden, for the hub's word")

        pass(1_000)

        assertEquals(listOf(AbortedSendNotice.CANCELLED), heard)
        assertTrue(hub.cancels.isEmpty(), "nothing of it to cancel")
        assertTrue(rows().isEmpty())
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `and a row of the hub's that is still in the window when that word comes`() = runTest {
        start()
        hub.remembered += "l1"
        hub.cancelFailure = IllegalStateException("down")
        ledger.mark(S, "l1")
        settle()
        window.appendOptimistic(hubRow("l1"))
        settle()
        assertEquals(1, rows().size, "the row's cancel did not reach the hub, so it is back")
        heard.clear()

        hub.cancelFailure = null
        pass(2_000)

        assertEquals(listOf("srv:l1"), hub.cancels, "asked again only of the window's row, and that could not reach the hub")
        assertTrue(rows().isEmpty(), "the hub's word is that the message will not be had: no row of it is one to keep")
        assertEquals(listOf(AbortedSendNotice.CANCELLED), heard)
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `unless that was told already, by the action that had the hub drop a row of it`() = runTest {
        start()
        ledger.mark(S, "l1")
        settle()
        // The row action's own cancel of the row said `cancelled` for it.
        ledger.noteWord(S, "l1", AbortedSendWord.CANCELLED)
        heard += AbortedSendNotice.CANCELLED
        hub.remembered += "l1"

        pass(1_000)

        assertEquals(listOf(AbortedSendNotice.CANCELLED), heard, "not told again as news")
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `the hub having nothing of it is its first word - said as pending, the hub is told, and the watch goes on`() = runTest {
        start()
        ledger.mark(S, "l1")
        settle()

        pass(1_000)

        assertEquals(listOf(AbortedSendNotice.CANCEL_PENDING), heard)
        assertEquals(listOf("l1"), hub.cancels, "told of the cancel, so a late request is not taken in")
        assertTrue(ledger.isAborted(S, "l1"), "not the hub's last word")
        assertFalse(ledger.isUnsettled(S, "l1"), "its taking the cancel is kept")

        // The request lands after all on a hub that forgot: nothing of it is had, and the word is told.
        hub.remembered += "l1"
        pass(2_000)

        assertEquals(listOf(AbortedSendNotice.CANCEL_PENDING, AbortedSendNotice.CANCELLED), heard)
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `told again of a send the hub has neither a row nor a cancel of, until it says it remembers`() = runTest {
        start()
        hub.forgetsCancels = true
        ledger.mark(S, "l1")
        settle()

        pass(1_000)
        assertEquals(1, hub.cancels.size)
        assertEquals(1, hub.stateAsks.size)
        assertTrue(ledger.isAborted(S, "l1"))

        pass(2_000)
        assertEquals(2, hub.cancels.size)
        assertEquals(2, hub.stateAsks.size)

        hub.forgetsCancels = false
        pass(5_000)
        assertEquals(3, hub.cancels.size)
        assertTrue("l1" in hub.remembered)
        // Asked once more for its word to arrive.
        pass(5_000)
        assertEquals(3, hub.cancels.size)
        assertEquals(listOf(AbortedSendNotice.CANCEL_PENDING, AbortedSendNotice.CANCELLED), heard)
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `when the hub does not answer, it is said it could not be reached - claiming nothing of the cancel - and it is asked again until it does`() = runTest {
        start()
        hub.stateFailure = IllegalStateException("down")
        hub.holding += "l1"
        ledger.mark(S, "l1")
        settle()

        pass(1_000)
        assertEquals(1, hub.stateAsks.size)
        assertEquals(listOf(AbortedSendNotice.CANCEL_NOT_REACHED), heard)
        assertTrue(hub.cancels.isEmpty())
        assertTrue(ledger.isAborted(S, "l1"))

        pass(1_000)
        assertEquals(2, hub.stateAsks.size, "asked again after the usual pause")
        pass(4_000)
        assertEquals(3, hub.stateAsks.size, "and then after four times that")
        assertEquals(1, heard.size, "said once for the send")

        hub.stateFailure = null
        pass(16_000)
        assertEquals(4, hub.stateAsks.size)
        assertEquals(listOf("l1"), hub.cancels)
        assertEquals(listOf(AbortedSendNotice.CANCEL_NOT_REACHED, AbortedSendNotice.CANCELLED), heard)
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `the cancel stands once the hub took it, and nothing is said when the entry expires`() = runTest {
        start()
        ledger.mark(S, "l1")
        settle()
        pass(1_000)
        assertTrue("l1" in hub.remembered)
        assertEquals(listOf(AbortedSendNotice.CANCEL_PENDING), heard)

        clock += ABORTED_SEND_MAX_AGE_MS + 1
        pass(5_000)

        assertEquals(listOf(AbortedSendNotice.CANCEL_PENDING), heard)
        assertFalse(ledger.isAborted(S, "l1"))
        val asks = hub.stateAsks.size
        pass(60_000)
        assertEquals(asks, hub.stateAsks.size, "nothing left to ask about")
    }

    @Test
    fun `never heard from the hub in ten minutes - the user is told the cancel was never confirmed`() = runTest {
        start()
        hub.stateFailure = IllegalStateException("down")
        hub.cancelFailure = IllegalStateException("down")
        ledger.mark(S, "l1")
        settle()

        pass(1_000)
        assertEquals(listOf(AbortedSendNotice.CANCEL_NOT_REACHED), heard)

        clock += ABORTED_SEND_MAX_AGE_MS + 1
        pass(5_000)

        assertEquals(listOf(AbortedSendNotice.CANCEL_NOT_REACHED, AbortedSendNotice.CANCEL_UNCONFIRMED), heard)
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `a row cancel that does not reach the hub keeps the entry, says so, and asks again later`() = runTest {
        start()
        hub.holding += "l1"
        hub.cancelFailure = IllegalStateException("down")
        ledger.mark(S, "l1")
        settle()
        window.appendOptimistic(hubRow("l1"))
        settle()

        assertEquals(1, hub.cancels.size)
        assertEquals(1, rows().size, "the row goes back")
        assertEquals(listOf(AbortedSendNotice.CANCEL_NOT_REACHED), heard)
        assertTrue(ledger.isAborted(S, "l1"))

        // A cancel that did not reach the hub is asked about again at the slow pace, not at the usual one.
        hub.cancelFailure = null
        pass(2_000)

        assertEquals(2, hub.cancels.size)
        assertEquals(listOf("srv:l1", "l1"), hub.cancels)
        assertEquals(listOf(AbortedSendNotice.CANCEL_NOT_REACHED, AbortedSendNotice.CANCELLED), heard)
        assertFalse(ledger.isAborted(S, "l1"))
        assertTrue(rows().isEmpty(), "the hub's word of the row puts the window right")
    }

    @Test
    fun `said so when the hub could not cancel it, and the row comes back for the user to resolve`() = runTest {
        start()
        hub.busy += "l1"
        ledger.mark(S, "l1")
        settle()
        window.appendOptimistic(hubRow("l1"))
        settle()

        assertEquals(listOf(AbortedSendNotice.CANCEL_FAILED), heard)
        assertFalse(ledger.isAborted(S, "l1"), "the row is the user's to see now")
        assertEquals(MessageStatus.Indeterminate, rows().single().status)
    }

    @Test
    fun `does not repeat a cancel that is already on its way`() = runTest {
        start()
        hub.cancelGate = CompletableDeferred()
        ledger.mark(S, "l1")
        settle()
        window.appendOptimistic(hubRow("l1"))
        settle()
        assertEquals(1, hub.cancels.size)

        pass(3_000)

        assertEquals(1, hub.cancels.size)
        assertTrue(ledger.isAborted(S, "l1"))

        hub.cancelGate!!.complete(Unit)
        settle()
        assertEquals(listOf(AbortedSendNotice.CANCELLED), heard)
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `a message sent again stays watched after the hub's answer, and a row that lands later is cancelled without another word`() = runTest {
        start()
        hub.holding += "l1"
        ledger.mark(S, "l1", again = true)
        settle()
        pass(1_000)

        assertEquals(listOf("l1"), hub.cancels)
        assertEquals(listOf(AbortedSendNotice.CANCELLED), heard)
        assertTrue(ledger.isAborted(S, "l1"), "one more request of it may be on its way")
        assertEquals(AbortedSendWord.CANCELLED, ledger.list(S).single().word)
        assertFalse(ledger.isUnsettled(S, "l1"))

        // It lands, as a new row.
        hub.holding += "l1"
        window.appendOptimistic(hubRow("l1", serverId = "srv2:l1"))
        settle()

        assertEquals(listOf("l1", "srv2:l1"), hub.cancels)
        assertEquals(listOf(AbortedSendNotice.CANCELLED), heard, "not told again as news")
        assertTrue(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `a copy kept for an edit goes when the message turns out to have been taken`() = runTest {
        start()
        ledger.mark(S, "l1")
        val copy = KeptSend(id = "k1", text = "hello", createdAt = 1L, keptAsFailed = true)
        ledger.keepCopy(S, "l1", copy)
        window.appendOptimistic(copy.failedRow())
        settle()
        assertEquals(1, rows().size)

        hub.taken["l1"] = 9
        pass(1_000)

        assertEquals(listOf(AbortedSendNotice.CANCEL_TOO_LATE), heard)
        assertTrue(rows().isEmpty(), "nothing is left of the copy to retry")
        assertTrue(ledger.keptCopiesOf(S, "l1").isEmpty())
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `waits while the window only holds the device's own copy`() = runTest {
        start()
        ledger.mark(S, "l1")
        window.appendOptimistic(buildOptimisticMessage("l1", "hello", createdAt = 1))
        settle()
        assertTrue(hub.cancels.isEmpty())
        assertEquals(1, rows().size)
    }

    @Test
    fun `the chat closed - nothing of the window, the hub is asked all the same`() = runTest {
        start(chatOpen = false)
        hub.holding += "l1"
        ledger.mark(S, "l1")
        settle()

        pass(1_000)

        assertEquals(listOf("l1"), hub.cancels)
        assertEquals(listOf(AbortedSendNotice.CANCELLED), heard)
        assertFalse(ledger.isAborted(S, "l1"))
    }

    @Test
    fun `the copies kept as failed rows are brought back into a conversation just opened, once`() = runTest {
        start()
        ledger.mark(S, "l1")
        val copy = KeptSend(id = "k1", text = "hello", createdAt = 1L, keptAsFailed = true)
        ledger.keepCopy(S, "l1", copy)
        ledger.mark(S, "l2")
        ledger.keepCopy(S, "l2", KeptSend(id = "k2", text = "still waiting", createdAt = 2L))

        val fresh = MessageWindowStore(S, hub, backgroundScope)
        reconciler.bringBackKeptCopies(S, fresh)
        reconciler.bringBackKeptCopies(S, fresh)

        assertEquals(listOf("k1"), fresh.state.value.messages.map { it.localId })
        assertEquals(MessageStatus.Failed, fresh.state.value.messages.single().status)
    }
}

private const val S = "session-1"

/** What the hub has of a stopped send, and what it answers. */
private class FakeHub : AbortedSendApi, MessagesApi {
    /** The rows it holds, waiting for the agent, by local id. */
    val holding = HashSet<String>()

    /** The messages the agent took, by local id, and when. */
    val taken = HashMap<String, Long>()

    /** The cancels it remembers: a request of that message landing later is not taken in. */
    val remembered = HashSet<String>()

    /** The rows it answers a cancel of with `busy`: it cannot make out whether they were delivered. */
    val busy = HashSet<String>()

    /** Takes a cancel and remembers nothing of it (a hub that restarted). */
    var forgetsCancels = false
    var stateFailure: Exception? = null
    var cancelFailure: Exception? = null
    var stateGate: CompletableDeferred<Unit>? = null
    var cancelGate: CompletableDeferred<Unit>? = null

    /** Each question, with the local ids asked of; each cancel, with the id it was for. */
    val stateAsks = ArrayList<List<String>>()
    val cancels = ArrayList<String>()

    override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse {
        stateAsks += localIds
        stateGate?.await()
        stateFailure?.let { throw it }
        return QueuedStateResponse(
            queuedLocalIds = localIds.filter { it in holding },
            invokedLocalMessages = localIds.filter { it in taken }.map { InvokedLocalMessage(it, taken.getValue(it)) },
            cancelledBeforeArrivalLocalIds = localIds.filter { it in remembered },
        )
    }

    override suspend fun postMessage(sessionId: String, message: app.hapi.protocol.wire.SendMessageRequest): Boolean = true

    override suspend fun cancelMessageOfThePage(sessionId: String, messageId: String): CancelMessageResponse {
        cancels += messageId
        cancelGate?.await()
        cancelFailure?.let { throw it }
        val localId = messageId.substringAfter("srv2:").substringAfter("srv:")
        if (localId in taken) {
            val own = buildOptimisticMessage(localId, "hello", createdAt = 1)
            val row = own.copy(wire = own.wire.copy(id = "srv:$localId", seq = 1), status = null).withInvokedAt(taken.getValue(localId))
            return CancelMessageResponse("invoked", message = row.wire)
        }
        if (localId in busy) return CancelMessageResponse("busy", localId = localId)
        holding -= localId
        if (!forgetsCancels) remembered += localId
        return CancelMessageResponse("cancelled", localId = localId)
    }

    override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse =
        MessagesResponse(
            messages = emptyList(),
            page = MessagesPage(
                direction = when (query) {
                    is MessagesQuery.After -> "after"
                    is MessagesQuery.Before -> "before"
                    is MessagesQuery.Latest,
                    is MessagesQuery.Manifest,
                    is MessagesQuery.ByIds -> "latest"
                },
                limit = 200, epoch = 1, reset = false, hasMore = false,
            ),
        )

    override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? = null
}
