package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.AgentEvent
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessagesResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * P6s A — the prompt a stop interrupted goes back into the composer.
 *
 * Web `AbortRestoreConsumer` (`SessionChat.tsx:477-520`): the PTY launcher
 * emits an `abort-restore` event carrying the exact words of the interrupted
 * turn, the composer takes them back while it is empty, and a user message sent
 * after the event means the restore was already answered — so the same prompt
 * never comes back twice, and re-entering a session it already answered is
 * quiet. The event stays a composer side-effect: it is never a chat row.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class P6sAbortRestoreTest {
    private fun restoreEvent(id: String, at: Long, text: String): NormalizedMessage = NormalizedMessage.Event(
        id = id,
        localId = null,
        createdAt = at,
        event = AgentEvent.of(
            buildJsonObject {
                put("type", "abort-restore")
                put("text", text)
            },
        ),
        isSidechain = false,
        meta = null,
    )

    private fun userMessage(id: String, at: Long, text: String): NormalizedMessage = NormalizedMessage.User(
        id = id,
        localId = "local-$id",
        createdAt = at,
        text = text,
    )

    private fun readyEvent(id: String, at: Long): NormalizedMessage = NormalizedMessage.Event(
        id = id,
        localId = null,
        createdAt = at,
        event = AgentEvent.of(buildJsonObject { put("type", "ready") }),
        isSidechain = false,
        meta = null,
    )

    // ------------------------------------------------------------ pure rules --

    @Test
    fun `the launcher's event carries the exact prompt it took back`() {
        val prompt = abortRestorePrompt(listOf(readyEvent("a1", 1_000), restoreEvent("e1", 2_000, "fix the parser")))
        assertEquals(AbortRestorePrompt("e1", "fix the parser"), prompt)
    }

    @Test
    fun `a user message after the event means it was already answered`() {
        // Web: "user message after abort-restore → stale".
        assertNull(
            abortRestorePrompt(
                listOf(
                    restoreEvent("e1", 2_000, "fix the parser"),
                    userMessage("u2", 3_000, "fix the parser"),
                ),
            ),
        )
    }

    @Test
    fun `the newest event wins and a session without one asks for nothing`() {
        assertEquals(
            AbortRestorePrompt("e2", "second"),
            abortRestorePrompt(
                listOf(
                    restoreEvent("e1", 1_000, "first"),
                    readyEvent("a2", 2_000),
                    restoreEvent("e2", 3_000, "second"),
                ),
            ),
        )
        assertNull(abortRestorePrompt(listOf(readyEvent("a1", 1_000), userMessage("u1", 2_000, "hello"))))
        assertNull(abortRestorePrompt(emptyList()))
    }

    @Test
    fun `an event is applied once and never over the reader's own draft`() {
        val messages = listOf(restoreEvent("e1", 1_000, "fix the parser"))
        assertEquals(
            AbortRestoreVerdict.Restore(AbortRestorePrompt("e1", "fix the parser")),
            abortRestoreVerdict(messages, emptySet(), ""),
        )
        // Already handed back by this view model.
        assertEquals(AbortRestoreVerdict.Nothing, abortRestoreVerdict(messages, setOf("e1"), ""))
        // The composer is the reader's: the words are not doubled over a draft,
        // but the stop is still said.
        assertEquals(
            AbortRestoreVerdict.KeptOut(AbortRestorePrompt("e1", "fix the parser")),
            abortRestoreVerdict(messages, emptySet(), "half a draft"),
        )
        // An event with nothing to give asks for nothing at all.
        assertEquals(
            AbortRestoreVerdict.Nothing,
            abortRestoreVerdict(listOf(restoreEvent("e1", 1_000, "")), emptySet(), ""),
        )
    }

    // ------------------------------------------------------- through the model --

    @Test
    fun `a stop's prompt lands in an empty composer and is said above it`() = runTest {
        val api = FakeMessagesApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        api.tailResponses += MessagesResponse(
            listOf(abortRestoreMessage("e1", 2_000, "fix the parser")),
            page("tail", false),
        )
        h.viewModel.start()
        runCurrent()

        val composer = h.viewModel.composer.first { it.text.isNotEmpty() }
        assertEquals("fix the parser", composer.text)
        val notice = h.viewModel.interruptedPrompt.value
        assertNotNull(notice)
        assertTrue(notice.restored, "an empty composer takes the words back")
        h.close()
    }

    @Test
    fun `a draft already in the box keeps its words and no prompt is put back`() = runTest {
        val api = FakeMessagesApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        api.tailResponses += MessagesResponse(
            listOf(abortRestoreMessage("e1", 2_000, "fix the parser")),
            page("tail", false),
        )
        h.viewModel.setComposerText("my own draft")
        h.viewModel.start()
        runCurrent()

        assertEquals("my own draft", h.viewModel.composer.value.text)
        // The draft is untouched, and the line says the prompt stayed out of it.
        assertEquals(false, h.viewModel.interruptedPrompt.value?.restored)
        h.close()
    }

    @Test
    fun `a prompt the reader already resubmitted is never restored`() = runTest {
        val api = FakeMessagesApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        api.tailResponses += MessagesResponse(
            listOf(
                abortRestoreMessage("e1", 2_000, "fix the parser"),
                userWire("u2", 3_000, "fix the parser"),
            ),
            page("tail", false),
        )
        h.viewModel.start()
        runCurrent()

        assertFalse(h.viewModel.composer.value.text.isNotEmpty(), "the answered event restores nothing")
        assertNull(h.viewModel.interruptedPrompt.value)
        h.close()
    }

    /** A user's own send on the wire (web: the prompt resubmitted after the stop). */
    private fun userWire(id: String, at: Long, text: String): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = at,
        createdAt = at,
        content = buildJsonObject {
            put("role", "user")
            put("content", text)
        },
    )

    /** The event as the wire carries it: the launcher's `abort-restore` under an agent event payload. */
    private fun abortRestoreMessage(id: String, at: Long, text: String): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = at,
        createdAt = at,
        content = buildJsonObject {
            put("role", "agent")
            putJsonObject("content") {
                put("type", "event")
                putJsonObject("data") {
                    put("type", "abort-restore")
                    put("text", text)
                }
            }
        },
    )
}
