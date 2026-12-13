package app.hapi.data.store

import app.hapi.data.api.MessagesApi
import app.hapi.data.api.MessagesQuery
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.InvokedLocalMessage
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.window.asWindowMessage
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The queued-state reconciliation's dispatching word (web
 * `queued-state-reconciliation.ts`): the snapshot's `dispatchingLocalIds` hold
 * their rows as "delivery pending", the plain indeterminate ones stay unknown,
 * the invoked ones are stamped, and a row that changed while the request was
 * out is left to the newer word — a nonterminal snapshot never overrides newer
 * SSE.
 */
class QueuedDispatchingStoreTest {

    private class ScriptedApi(
        var queuedState: QueuedStateResponse = QueuedStateResponse(emptyList(), emptyList()),
        var queuedStateGate: CompletableDeferred<Unit>? = null,
    ) : MessagesApi {
        val queuedStateAsks = mutableListOf<List<String>>()

        override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse =
            MessagesResponse(
                messages = emptyList(),
                page = MessagesPage(direction = "latest", limit = 200, epoch = 1, reset = false, hasMore = false),
            )

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse {
            queuedStateAsks += localIds
            queuedStateGate?.await()
            return queuedState
        }

        override suspend fun getMessageContext(sessionId: String, messageId: String) = null
    }

    /** A stored, uninvoked user row the hub would echo (never an optimistic bubble). */
    private fun serverRow(localId: String, deliveryState: String? = null, deliveryPending: Boolean? = null): WindowMessageRow =
        WindowMessageRow(localId, deliveryState, deliveryPending)

    private data class WindowMessageRow(val localId: String, val deliveryState: String?, val deliveryPending: Boolean?)

    private suspend fun MessageWindowStore.seed(vararg rows: WindowMessageRow) {
        ingestSseMessages(
            rows.map { row ->
                DecryptedMessage(
                    id = "srv-${row.localId}",
                    seq = 1,
                    localId = row.localId,
                    createdAt = 1_000,
                    invokedAt = OptionalField.Present(null),
                    deliveryState = row.deliveryState,
                    deliveryPending = row.deliveryPending,
                    content = buildJsonObject {
                        put("role", "user")
                        put("content", buildJsonObject {
                            put("type", "text")
                            put("text", row.localId)
                        })
                    },
                ).asWindowMessage()
            },
        )
    }

    @Test
    fun `markDispatching returns the row its write took, not a re-read`() = runTest {
        val store = MessageWindowStore("s1", ScriptedApi(), backgroundScope)
        store.seed(serverRow("l-1"))
        val before = store.state.value.messages.single()

        val applied = store.markDispatching(listOf("l-1"))
        val written = applied["l-1"]
        assertEquals(true, written?.wire?.deliveryPending, "the row was taken by the write")
        assertSame(store.state.value.messages.single(), written, "the returned row is the written instance itself")

        // A write whose guard was refused (the row was replaced meanwhile)
        // takes nothing — a caller must not mistake the newer row for its hold.
        val stale = store.state.value.messages.single()
        store.markRequeued(listOf("l-1"))
        assertNotSame(stale, store.state.value.messages.single(), "the row was indeed replaced")
        assertTrue(store.markDispatching(listOf("l-1"), onlyIf = mapOf("l-1" to stale)).isEmpty())
    }

    @Test
    fun `a row two lists name is settled in the web's order - dispatching wins`() = runTest {
        // A contradictory snapshot (queued and dispatching at once): the web
        // runs its marks in order over the unchanged rows, so the dispatching
        // mark lands last and wins. The chained baseline keeps that order
        // here: the requeued write hands its row to the dispatching one.
        val api = ScriptedApi(
            queuedState = QueuedStateResponse(
                queuedLocalIds = listOf("l-1"),
                invokedLocalMessages = emptyList(),
                dispatchingLocalIds = listOf("l-1"),
            ),
        )
        val store = MessageWindowStore("s1", api, backgroundScope)
        store.seed(serverRow("l-1", deliveryState = "indeterminate"))

        store.reconcileQueuedState()

        val row = store.state.value.messages.single { it.localId == "l-1" }
        assertEquals(MessageStatus.Indeterminate, row.status, "the dispatching word landed last and won")
        assertEquals(true, row.wire.deliveryPending)
    }

    @Test
    fun `onMessageEvent holds dispatching rows and leaves unknown ones unknown`() = runTest {
        val store = MessageWindowStore("s1", ScriptedApi(), backgroundScope)
        store.seed(serverRow("l-dis"), serverRow("l-unk"))

        store.onMessageEvent(
            SyncEvent.MessagesIndeterminate(sessionId = "s1", localIds = listOf("l-dis"), dispatching = true),
        )
        val dispatching = store.state.value.messages.single { it.localId == "l-dis" }
        assertEquals(MessageStatus.Indeterminate, dispatching.status)
        assertEquals(true, dispatching.wire.deliveryPending)

        store.onMessageEvent(
            SyncEvent.MessagesIndeterminate(sessionId = "s1", localIds = listOf("l-unk"), dispatching = false),
        )
        val unknown = store.state.value.messages.single { it.localId == "l-unk" }
        assertEquals(MessageStatus.Indeterminate, unknown.status)
        assertNull(unknown.wire.deliveryPending)
    }

    @Test
    fun `reconciliation marks the dispatching subset, keeps the rest unknown, stamps the invoked, requeues the queued`() = runTest {
        val api = ScriptedApi(
            queuedState = QueuedStateResponse(
                queuedLocalIds = listOf("l-q"),
                indeterminateLocalIds = listOf("l-dis", "l-unk"),
                dispatchingLocalIds = listOf("l-dis"),
                invokedLocalMessages = listOf(InvokedLocalMessage("l-inv", invokedAt = 950)),
            ),
        )
        val store = MessageWindowStore("s1", api, backgroundScope)
        // l-q arrives already unknown: a plain-queued verdict must clear the unresolved mark.
        store.seed(serverRow("l-dis"), serverRow("l-unk"), serverRow("l-inv"), serverRow("l-q", deliveryState = "indeterminate"))

        store.reconcileQueuedState()
        advanceUntilIdle()

        val byLocalId = store.state.value.messages.associateBy { it.localId }
        val dispatching = byLocalId.getValue("l-dis")
        assertEquals(MessageStatus.Indeterminate, dispatching.status)
        assertEquals(true, dispatching.wire.deliveryPending)
        val unknown = byLocalId.getValue("l-unk")
        assertEquals(MessageStatus.Indeterminate, unknown.status)
        assertNull(unknown.wire.deliveryPending, "the unknown verdict never claims a dispatch is under way")
        val invoked = byLocalId.getValue("l-inv")
        assertEquals(950L, invoked.invokedAtOrNull)
        assertEquals(MessageStatus.Sent, invoked.status)
        val requeued = byLocalId.getValue("l-q")
        assertEquals(MessageStatus.Queued, requeued.status)
        assertNull(requeued.wire.deliveryPending)
        // Every held id counted as known: nothing was dropped.
        assertEquals(4, store.state.value.messages.size)
        assertEquals(listOf(listOf("l-dis", "l-inv", "l-q", "l-unk")), api.queuedStateAsks)
    }

    @Test
    fun `a row changed while the queued-state request was out keeps the newer word`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val api = ScriptedApi(
            queuedState = QueuedStateResponse(
                queuedLocalIds = emptyList(),
                invokedLocalMessages = emptyList(),
                indeterminateLocalIds = listOf("l-1"),
                dispatchingLocalIds = emptyList(),
            ),
            queuedStateGate = gate,
        )
        val store = MessageWindowStore("s1", api, backgroundScope)
        store.seed(serverRow("l-1"))

        val reconciliation = launch { store.reconcileQueuedState() }
        runCurrent()
        assertTrue(api.queuedStateAsks.isNotEmpty(), "the request is out")
        // Newer SSE lands first: the row is invoked while the snapshot is in flight.
        store.markConsumed(listOf("l-1"), invokedAt = 700)
        gate.complete(Unit)
        reconciliation.join()

        val row = store.state.value.messages.single { it.localId == "l-1" }
        assertEquals(700L, row.invokedAtOrNull, "a nonterminal snapshot does not override a newer consume")
        assertEquals(MessageStatus.Sent, row.status)
    }

    @Test
    fun `a row unchanged while the request was out is still settled by the snapshot`() = runTest {
        val api = ScriptedApi(
            queuedState = QueuedStateResponse(
                queuedLocalIds = emptyList(),
                invokedLocalMessages = emptyList(),
                indeterminateLocalIds = listOf("l-1"),
                dispatchingLocalIds = listOf("l-1"),
            ),
        )
        val store = MessageWindowStore("s1", api, backgroundScope)
        store.seed(serverRow("l-1"))

        store.reconcileQueuedState()
        advanceUntilIdle()

        val row = store.state.value.messages.single { it.localId == "l-1" }
        assertEquals(MessageStatus.Indeterminate, row.status)
        assertEquals(true, row.wire.deliveryPending)
    }
}
