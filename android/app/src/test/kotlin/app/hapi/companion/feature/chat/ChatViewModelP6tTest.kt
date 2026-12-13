package app.hapi.companion.feature.chat

import app.hapi.companion.feature.settings.InMemoryChatPrefs
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.wire.MessagesResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6t A — the composer's own send, once the hub has taken it, brings the
 * reader back to the tail (web `SessionChat.tsx`'s `setForceScrollToken` in
 * `handleSend`), also from a stretch of history where the row is not on
 * screen. The boundary is the other half of that rule: a row the agent — or
 * anyone else — writes lands where the reader is and moves nothing.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelP6tTest {

    private fun harness(scope: TestScope) = Harness(
        scope,
        ScriptedTransport(listOf("ok")),
        FakeMessagesApi(),
        chatPrefs = InMemoryChatPrefs(),
    )

    private suspend fun Harness.openWithARow() {
        api.tailResponses += MessagesResponse(
            listOf(agentMessage("a-1", 1, 1_000, "First")),
            page("latest", false),
        )
        viewModel.start()
        viewModel.uiState.first { it.blocks.isNotEmpty() }
    }

    @Test
    fun `an accepted send brings a history reader back to the tail`() = runTest {
        val h = harness(this)
        h.openWithARow()
        val store = h.messageWindows.open(SESSION_ID)

        // The reader went back into the conversation: the window is a history one.
        h.viewModel.readingViewportChanged(followsTail = false, needsOlder = false)
        runCurrent()
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        assertEquals(0L, h.viewModel.jumpToken.value, "nothing has jumped yet")

        h.viewModel.setComposerText("hello from the composer")
        h.viewModel.sendMessage()
        runCurrent()
        advanceUntilIdle()

        assertEquals(1L, h.viewModel.jumpToken.value, "the send forces the thread back to the tail")
        assertEquals(MessageViewMode.Tail, store.state.value.viewMode)
        h.close()
    }

    @Test
    fun `a send accepted while already at the tail still forces the scroll`() = runTest {
        val h = harness(this)
        h.openWithARow()
        val store = h.messageWindows.open(SESSION_ID)
        assertEquals(MessageViewMode.Tail, store.state.value.viewMode)

        h.viewModel.setComposerText("one more")
        h.viewModel.sendMessage()
        runCurrent()
        advanceUntilIdle()

        // The web bumps the token unconditionally; the thread scrolls even though
        // it was following already.
        assertEquals(1L, h.viewModel.jumpToken.value)
        h.close()
    }

    @Test
    fun `a row someone else writes never moves the reader`() = runTest {
        val h = harness(this)
        h.openWithARow()
        val store = h.messageWindows.open(SESSION_ID)
        h.viewModel.readingViewportChanged(followsTail = false, needsOlder = false)
        runCurrent()
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        val before = h.viewModel.jumpToken.value

        // The agent's own words arrive over the stream, not from this composer.
        store.ingestSseMessages(listOf(agentMessage("a-2", 2, 2_000, "From the agent").asWindowMessage()))
        advanceUntilIdle()

        assertEquals(before, h.viewModel.jumpToken.value, "a message from elsewhere is not a jump")
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        h.close()
    }
}
