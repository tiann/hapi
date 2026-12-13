package app.hapi.companion.feature.chat

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.MessagesResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext

/**
 * P6p A — the header's "Changing…" while a config change is on its way.
 *
 * The web reads it off the mutation cache (`SessionHeader.tsx:176-184`:
 * `useIsMutating(sessionModelMutationKey(session.id))`): the words are up for
 * exactly as long as a change is unanswered, and both of its exits clear them
 * — the hub taking the change, and the hub refusing it (the rollback whose
 * notice the settings sheet already speaks of).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelP6pTest {

    /** A hub whose model change waits on the test, then answers as scripted. */
    private class ConfigApi : FakeMessagesApi() {
        val modelGate = CompletableDeferred<Unit>()
        var modelArrivals = 0
        var refusal: Exception? = null

        override suspend fun setModel(sessionId: String, model: String?) {
            withContext(NonCancellable) {
                modelArrivals += 1
                modelGate.await()
            }
            refusal?.let { throw it }
        }

        override fun releaseGates() {
            super.releaseGates()
            modelGate.complete(Unit)
        }
    }

    private suspend fun Harness.openWithARow() {
        api.tailResponses += MessagesResponse(listOf(agentMessage("m1", 1, 1_000, "First")), page("tail", false))
        viewModel.start()
        viewModel.uiState.first { it.blocks.isNotEmpty() }
    }

    @Test
    fun `the header says Changing while the hub has not answered and stops when it does`() = runTest {
        val api = ConfigApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        h.openWithARow()
        assertFalse(h.viewModel.uiState.value.header.modelChangePending, "nothing is changing before a change is asked")

        h.viewModel.setModel("opus")
        val asking = h.viewModel.uiState.first { it.header.modelChangePending }

        // Up for the whole unanswered wait, on the frame the header is drawn from…
        assertTrue(asking.header.modelChangePending)
        // …and for whoever else asks (the settings sheet's latch is the same one).
        assertTrue(h.viewModel.configChangeInFlight.value)

        // The hub took it: the words go with the answer.
        api.modelGate.complete(Unit)
        assertFalse(h.viewModel.uiState.first { !it.header.modelChangePending }.header.modelChangePending)
        assertFalse(h.viewModel.configChangeInFlight.value)
        assertEquals(1, api.modelArrivals)
        h.close()
    }

    @Test
    fun `a change the hub refuses clears the words too`() = runTest {
        val api = ConfigApi()
        api.refusal = ApiError(500, body = """{"error":"model unknown"}""")
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        h.openWithARow()

        h.viewModel.setModel("opus")
        h.viewModel.uiState.first { it.header.modelChangePending }
        api.modelGate.complete(Unit)

        // A refusal is an answer: the change is rolled back (rolled forward to
        // server truth) and the header stops claiming one is coming.
        assertFalse(h.viewModel.uiState.first { !it.header.modelChangePending }.header.modelChangePending)
        assertFalse(h.viewModel.configChangeInFlight.value)
        h.close()
    }
}
