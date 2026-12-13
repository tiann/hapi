package app.hapi.companion.feature.chat

import app.hapi.companion.feature.chat.composer.ComposerSegment
import app.hapi.companion.feature.chat.composer.MentionSuggestion
import app.hapi.data.send.OutboxSendInput
import app.hapi.data.send.SEND_OUTBOX_CAPACITY
import app.hapi.data.send.SendOutbox
import app.hapi.data.send.SendOutboxStore
import org.junit.Rule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.QueuedStateResponse

/**
 * The web's `lib/sendOutbox` as the chat wears it: a send is carried from the
 * moment it leaves the composer until its fate is no longer this device's to
 * know — kept across process death, brought back as rows, retried behind the
 * line, and let go of when the hub answers.
 */
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class ChatViewModelOutboxTest {

    /**
     * The fixture the attempts share: a retry is a fresh `runTest` scope, not a fresh
     * instance, so the clock a test advanced and the ids it minted go back with it — an
     * attempt that started from the last one's clock and counter could only fail for the
     * last one's reason.
     */
    @get:Rule
    val retryOnTimingRace = RetryOnTimingRace(maxAttempts = 5) {
        clock = 10_000L
        localIdCounter = 0
    }

    private var clock = 10_000L

    private fun TestScope.outbox() = SendOutbox(
        store = SendOutboxStore.InMemory(),
        scope = backgroundScope,
        now = { clock },
    )

    private var localIdCounter = 0

    private fun TestScope.harness(api: OutboxApi, outbox: SendOutbox) = Harness(
        this,
        ScriptedTransport(listOf("ok")),
        api,
        sendOutbox = outbox,
        now = { clock },
        localIdGenerator = { "local-${++localIdCounter}" },
    )

    private fun input(localId: String, text: String = "m", createdAt: Long = clock) =
        OutboxSendInput(sessionId = SESSION_ID, text = text, localId = localId, createdAt = createdAt)

    @Test
    fun `a send is carried while its request is out, and let go of when the hub answers`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        val h = harness(api, outbox)
        api.sendGate = CompletableDeferred()
        h.viewModel.start()

        h.viewModel.setComposerText("on its way")
        h.viewModel.sendMessage()
        // The request is out and held: this device is the only one holding the message.
        api.sendCalls.first { it.isNotEmpty() }
        runCurrent()
        val entry = outbox.list(SESSION_ID).single()
        assertEquals("on its way", entry.input.text)
        assertEquals("local-1", entry.input.localId)
        assertNotNull(entry.attemptedAt, "its request left this device")
        assertNull(entry.failed)
        assertTrue(h.viewModel.composer.value.text.isEmpty(), "the composer is free for the next one")

        api.sendGate!!.complete(Unit)
        val window = h.messageWindows.open(SESSION_ID)
        outbox.version.first { outbox.list(SESSION_ID).isEmpty() }
        assertTrue(
            window.state.value.messages.any { it.localId == "local-1" && it.status == MessageStatus.Sent },
            "the hub has the message: it is no longer this device's to carry",
        )
        h.close()
    }

    @Test
    fun `outbox carries a session atom as wire markdown and failure edit rehydrates it`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        val h = harness(api, outbox)
        val id = "12345678-full-peer"
        val wire = "see [Peer \\[A\\]](/sessions/$id)"
        api.sendGate = CompletableDeferred()
        api.sendFailures += RuntimeException("line is down")
        h.viewModel.start()
        h.viewModel.setComposerText("see @peer")
        val picked = h.viewModel.selectMentionSuggestion(MentionSuggestion.SessionMention(
            id, "Peer [A]", "session:$id", "@Peer [A]", "Session · 12345678",
        ))
        assertEquals("see \uFFFC ", picked.mirror)
        h.viewModel.sendMessage()
        assertEquals(wire, api.sendCalls.first { it.isNotEmpty() }.single().second.text)
        runCurrent()
        assertEquals(wire, outbox.list(SESSION_ID).single().input.text)
        api.sendGate!!.complete(Unit)
        outbox.version.first { outbox.list(SESSION_ID).singleOrNull()?.failed != null }
        assertEquals(wire, outbox.list(SESSION_ID).single().input.text)
        h.viewModel.editFailedMessage("local-1")
        val restored = assertNotNull(h.viewModel.composer.first { it.text == wire }.input)
        assertEquals("see \uFFFC", restored.mirror)
        assertEquals(id, restored.edit.segments.filterIsInstance<ComposerSegment.Session>().single().id)
        assertTrue(outbox.list(SESSION_ID).isEmpty())
        h.close()
    }

    @Test
    fun `a failed send is carried as a failed one with its reason, and comes back as its failed row`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        val h = harness(api, outbox)
        api.sendFailures += RuntimeException("the line is down")
        h.viewModel.start()

        h.viewModel.setComposerText("try me")
        h.viewModel.sendMessage()
        val window = h.messageWindows.open(SESSION_ID)
        outbox.version.first { outbox.list(SESSION_ID).singleOrNull()?.failed != null }
        val entry = outbox.list(SESSION_ID).single()
        assertEquals("the line is down", entry.failed)
        assertEquals("try me", entry.input.text)
        assertEquals("the line is down", h.viewModel.sendFailures.value["local-1"])
        assertEquals(
            MessageStatus.Failed,
            window.state.value.messages.single { it.localId == "local-1" }.status,
            "the row says why, as a live failure does",
        )

        // The process dies; another one opens the chat with what was carried.
        val reopenedApi = OutboxApi()
        val reopened = Harness(
            this, ScriptedTransport(listOf("ok")), reopenedApi,
            sendOutbox = outbox, now = { clock }, localIdGenerator = { "local-${++localIdCounter}" },
        )
        reopened.viewModel.start()
        reopened.viewModel.sendFailures.first { it.containsKey("local-1") }
        val reopenedWindow = reopened.messageWindows.open(SESSION_ID)
        assertEquals(
            MessageStatus.Failed,
            reopenedWindow.state.value.messages.single { it.localId == "local-1" }.status,
            "brought back as its failed row",
        )
        assertEquals("the line is down", reopened.viewModel.sendFailures.value["local-1"])
        assertTrue(reopenedApi.queuedStateAsks.value.isEmpty(), "a failed one is not asked of the hub before its retry")
        h.close()
        reopened.close()
    }

    @Test
    fun `a retry goes behind the line, and its success lets the outbox go of it`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        val h = harness(api, outbox)
        api.sendFailures += RuntimeException("first one failed")
        api.sendFailures += RuntimeException("second one failed")
        h.viewModel.start()

        h.viewModel.setComposerText("first")
        h.viewModel.sendMessage()
        val window = h.messageWindows.open(SESSION_ID)
        window.state.first { state -> state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Failed } }
        clock += 1_000
        h.viewModel.setComposerText("second")
        h.viewModel.sendMessage()
        window.state.first { state -> state.messages.any { it.localId == "local-2" && it.status == MessageStatus.Failed } }
        assertEquals(listOf("local-1", "local-2"), outbox.list(SESSION_ID).map { it.input.localId })

        // The first one's row is retried: its entry takes its place at the end of the line,
        // behind what was typed since.
        h.viewModel.retryFailedMessage("local-1")
        outbox.version.first { outbox.list(SESSION_ID).map { it.input.localId } == listOf("local-2", "local-1") }
        assertEquals(listOf("local-2", "local-1"), outbox.list(SESSION_ID).map { it.input.localId })
        assertEquals(listOf("local-1"), outbox.line(SESSION_ID).onTheirWay)
        assertEquals(setOf("local-2"), outbox.line(SESSION_ID).failed)
        outbox.version.first { outbox.list(SESSION_ID).none { it.input.localId == "local-1" } }
        // The retried one is the hub's now; the second one stays, as the failed one it is.
        assertTrue(
            window.state.value.messages.any { it.localId == "local-1" && it.status == MessageStatus.Sent },
        )
        assertEquals(listOf("local-2"), outbox.list(SESSION_ID).map { it.input.localId })
        h.close()
    }

    @Test
    fun `what was on its way goes out again after a restart, the hub asked first when its request had left`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        // Two sends were on their way when the process died: the first's request had left,
        // the second's had not.
        outbox.remember(input("local-a", text = "first"))
        outbox.markAttempted(SESSION_ID, "local-a")
        outbox.remember(input("local-b", text = "second"))
        val h = harness(api, outbox)
        h.viewModel.start()

        // The hub is asked about the first only; it has nothing of either.
        api.queuedStateAsks.first { it.isNotEmpty() }
        assertEquals(listOf(listOf("local-a")), api.queuedStateAsks.value)
        // Both go out again, in the order they were sent.
        api.sendCalls.first { it.size == 2 }
        assertEquals(listOf("local-a", "local-b"), api.sentIds())
        h.close()
    }

    @Test
    fun `what the hub has is not sent again, and is no longer this device's to carry`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        outbox.remember(input("local-a", text = "first"))
        outbox.markAttempted(SESSION_ID, "local-a")
        val h = harness(api, outbox)
        // The hub holds it, waiting for the agent.
        api.queuedStateScript = { localIds -> QueuedStateResponse(queuedLocalIds = localIds, invokedLocalMessages = emptyList()) }
        h.viewModel.start()

        api.queuedStateAsks.first { it.isNotEmpty() }
        outbox.version.first { outbox.list(SESSION_ID).isEmpty() }
        assertTrue(api.sentIds().isEmpty(), "the hub has it: it is not sent again")
        h.close()
    }

    @Test
    fun `a send the hub remembers a cancel of is dropped with its row`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        outbox.remember(input("local-a", text = "cancelled elsewhere"))
        outbox.markAttempted(SESSION_ID, "local-a")
        val h = harness(api, outbox)
        api.queuedStateScript = { localIds ->
            QueuedStateResponse(
                queuedLocalIds = emptyList(),
                invokedLocalMessages = emptyList(),
                cancelledBeforeArrivalLocalIds = localIds,
            )
        }
        h.viewModel.start()

        api.queuedStateAsks.first { it.isNotEmpty() }
        outbox.version.first { outbox.list(SESSION_ID).isEmpty() }
        runCurrent()
        assertTrue(api.sentIds().isEmpty(), "the hub will not be had: it is not sent again")
        h.close()
    }

    @Test
    fun `one too old for a cancel of it to be remembered comes back as a failed row, not sent again`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        outbox.remember(input("local-a", text = "left long ago", createdAt = 1_000))
        outbox.markAttempted(SESSION_ID, "local-a")
        clock += 11 * 60_000
        val h = harness(api, outbox)
        h.viewModel.start()

        outbox.version.first { outbox.list(SESSION_ID).singleOrNull()?.failed != null }
        val window = h.messageWindows.open(SESSION_ID)
        assertEquals(
            MessageStatus.Failed,
            window.state.value.messages.single { it.localId == "local-a" }.status,
            "back as its failed row, to be retried by hand",
        )
        assertTrue(api.sentIds().isEmpty(), "the user's hand retries it: it is not sent again")
        assertEquals("", outbox.list(SESSION_ID).single().failed, "failed with no reason of its own")
        h.close()
    }

    @Test
    fun `a hub that cannot be asked is taken as having nothing, and the send goes out again`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        outbox.remember(input("local-a", text = "first"))
        outbox.markAttempted(SESSION_ID, "local-a")
        val h = harness(api, outbox)
        api.queuedStateFailure = RuntimeException("offline")
        h.viewModel.start()

        api.sendCalls.first { it.size == 1 }
        assertEquals("local-a", api.sentIds().single())
        h.close()
        runCurrent()
    }

    @Test
    fun `a send sent again after a restart keeps what its earlier attempt left here`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        outbox.remember(input("local-a", text = "first"))
        outbox.markAttempted(SESSION_ID, "local-a")
        val h = harness(api, outbox)
        api.sendGate = CompletableDeferred()
        h.viewModel.start()

        // It is on its way again, its request held out: what the earlier attempt left here is
        // still with it, so a process that dies now asks the hub once more before sending it.
        api.sendCalls.first { it.isNotEmpty() }
        runCurrent()
        assertNotNull(outbox.list(SESSION_ID).single().attemptedAt)
        api.sendGate!!.complete(Unit)
        advanceUntilIdle()
        outbox.version.first { outbox.list(SESSION_ID).isEmpty() }
        val window = h.messageWindows.open(SESSION_ID)
        assertTrue(window.state.value.messages.any { it.localId == "local-a" && it.status == MessageStatus.Sent })
        h.close()
    }

    @Test
    fun `a full outbox refuses a send before it leaves the composer, which keeps it`() = runTest {
        val api = OutboxApi()
        val outbox = SendOutbox(SendOutboxStore.InMemory(), backgroundScope, now = { clock })
        repeat(SEND_OUTBOX_CAPACITY) { index ->
            outbox.remember(OutboxSendInput(sessionId = "other", text = "m", localId = "l$index", createdAt = 1))
        }
        val h = harness(api, outbox)
        h.viewModel.start()
        val notices = ArrayList<ChatNotice>()
        h.own(backgroundScope.launch { h.viewModel.events.collect { if (it is ChatEvent.Notice) notices += it.notice } })
        runCurrent()

        h.viewModel.setComposerText("one more")
        h.viewModel.sendMessage()
        runCurrent()
        assertEquals(ChatNotice.SendOutboxFull(kept = true), notices.lastOrNull())
        runCurrent()
        assertEquals("one more", h.viewModel.composer.value.text, "the composer holds it: it never left")
        assertTrue(api.sentIds().isEmpty(), "nothing was posted")
        assertEquals(SEND_OUTBOX_CAPACITY, outbox.size())
        h.close()
    }

    @Test
    fun `a full outbox refuses a voice send, and its caller keeps what it holds`() = runTest {
        val api = OutboxApi()
        val outbox = SendOutbox(SendOutboxStore.InMemory(), backgroundScope, now = { clock })
        repeat(SEND_OUTBOX_CAPACITY) { index ->
            outbox.remember(OutboxSendInput(sessionId = "other", text = "m", localId = "l$index", createdAt = 1))
        }
        val h = harness(api, outbox)
        h.viewModel.start()
        val notices = ArrayList<ChatNotice>()
        h.own(backgroundScope.launch { h.viewModel.events.collect { if (it is ChatEvent.Notice) notices += it.notice } })
        runCurrent()

        assertTrue(!h.viewModel.sendVoiceMessage("a voice note"))
        runCurrent()
        assertEquals(ChatNotice.SendOutboxFull(kept = false), notices.lastOrNull())
        assertTrue(api.sentIds().isEmpty())
        assertEquals(SEND_OUTBOX_CAPACITY, outbox.size())
        h.close()
    }

    @Test
    fun `a message typed while the hub is asked about a recovered send waits behind it`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        outbox.remember(input("local-a", text = "recovered"))
        outbox.markAttempted(SESSION_ID, "local-a")
        val h = harness(api, outbox)
        // The hub's answer for the recovered send is held: the ask is slow.
        api.queuedStateGate = CompletableDeferred()
        h.viewModel.start()

        // The hub is being asked, and its answer has not come.
        api.queuedStateAsks.first { it.isNotEmpty() }
        runCurrent()
        // A message is typed meanwhile: its row goes up, but nothing is posted while the hub is
        // being asked — the wire is the recovery's (web `pipeline.recovery`).
        h.viewModel.setComposerText("typed meanwhile")
        h.viewModel.sendMessage()
        runCurrent()
        val window = h.messageWindows.open(SESSION_ID)
        window.state.first { it.messages.any { row -> row.localId == "local-1" } }
        assertTrue(
            window.state.value.messages.any { it.localId == "local-1" },
            "its row is up anyway: what waits is the posting, not the row",
        )
        assertTrue(api.sentIds().isEmpty(), "nothing is posted while the hub is being asked")

        // The hub has nothing of the recovered send: it goes out again — ahead of what was
        // typed meanwhile, not behind it.
        api.queuedStateGate!!.complete(Unit)
        advanceUntilIdle()
        api.sendCalls.first { it.size == 2 }
        assertEquals(listOf("local-a", "local-1"), api.sentIds())
        h.close()
    }

    @Test
    fun `a send is on disk, with its attempt, before its request leaves`() = runTest {
        val dir = java.nio.file.Files.createTempDirectory("vm-outbox")
        val file = dir.resolve("send-outbox.json").toFile()
        val outbox = SendOutbox(SendOutboxStore.OnDisk(file), backgroundScope, now = { clock })
        val api = OutboxApi()
        val h = harness(api, outbox)
        api.sendGate = CompletableDeferred()
        h.viewModel.start()

        h.viewModel.setComposerText("durable")
        h.viewModel.sendMessage()
        api.sendCalls.first { it.isNotEmpty() }
        // The request is out (and held): the next process already finds the send, and that its
        // request had left — a death between the composer clearing and this would otherwise
        // lose the message, and one between the request and the attempt's write would have it
        // posted again unasked (web: rememberSend and markSendAttempted both answer before
        // their moment passes).
        val next = SendOutbox(SendOutboxStore.OnDisk(file), backgroundScope, now = { clock })
        next.whenLoaded()
        val entry = next.list(SESSION_ID).single()
        assertEquals("durable", entry.input.text)
        assertEquals("local-1", entry.input.localId)
        assertNotNull(entry.attemptedAt)
        assertNull(entry.failed)

        api.sendGate!!.complete(Unit)
        advanceUntilIdle()
        outbox.version.first { outbox.list(SESSION_ID).isEmpty() }
        h.close()
    }

    @Test
    fun `a send stopped on its wire is not carried any more`() = runTest {
        val api = OutboxApi()
        val outbox = outbox()
        val h = harness(api, outbox)
        api.sendGate = CompletableDeferred()
        h.viewModel.start()

        h.viewModel.setComposerText("stop me")
        h.viewModel.sendMessage()
        api.sendCalls.first { it.isNotEmpty() }
        runCurrent()
        assertEquals(1, outbox.list(SESSION_ID).size)

        // ✕ on the row whose request is still this device's to stop.
        h.viewModel.cancelQueuedMessage("local-1")
        outbox.version.first { outbox.list(SESSION_ID).isEmpty() }
        h.close()
    }
}

/** Scripted sends and hub words for the outbox's lifecycle. */
private class OutboxApi : FakeMessagesApi() {
    val sendCalls = MutableStateFlow<List<Pair<String, SendMessageRequest>>>(emptyList())
    val sendFailures = ArrayDeque<Exception>()
    var sendGate: CompletableDeferred<Unit>? = null

    fun sentIds(): List<String> = sendCalls.value.map { it.second.localId ?: "?" }

    override suspend fun sendMessage(sessionId: String, message: SendMessageRequest) {
        sendCalls.value = sendCalls.value + (sessionId to message)
        sendGate?.await()
        sendFailures.removeFirstOrNull()?.let { throw it }
    }

    val queuedStateAsks = MutableStateFlow<List<List<String>>>(emptyList())
    var queuedStateScript: ((List<String>) -> QueuedStateResponse)? = null
    var queuedStateFailure: Exception? = null

    /** When set, a queued-state ask parks here until it is completed (a slow hub). */
    var queuedStateGate: CompletableDeferred<Unit>? = null

    /** Nothing of this fake stays parked past the verdict a test gave (`Harness.close`). */
    override fun releaseGates() {
        super.releaseGates()
        sendGate?.complete(Unit)
        queuedStateGate?.complete(Unit)
    }

    override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse {
        queuedStateAsks.value = queuedStateAsks.value + listOf(localIds)
        queuedStateGate?.await()
        queuedStateFailure?.let { throw it }
        return queuedStateScript?.invoke(localIds)
            ?: QueuedStateResponse(queuedLocalIds = emptyList(), invokedLocalMessages = emptyList())
    }
}
