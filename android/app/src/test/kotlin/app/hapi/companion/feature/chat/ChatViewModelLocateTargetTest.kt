package app.hapi.companion.feature.chat

import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.InMemoryChatPrefs
import app.hapi.data.api.ApiError
import app.hapi.data.api.MessagesQuery
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.AgentStateRequest
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.MessageContextPage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.QueuedStateResponse
import java.io.File
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject

@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelLocateTargetTest {
    @Test
    fun `cold message ignores the session SSE gap tail fallback and keeps the context through consumption`() = runTest {
        val api = ContextApi()
        val historical = agentMessage("historical", 3, 3_000, "historical result")
        val latestRow = agentMessage("latest", 10, 10_000, "latest result")
        val transport = ScriptedTransport(listOf("gap"))
        val h = Harness(this, transport, api, initialTarget = ChatOpenTarget("historical", "result"))

        h.viewModel.start()
        assertEquals("historical", api.arrivals.receive())
        runCurrent()
        assertEquals(1, transport.connects, "the cold session pipe did receive its gap handshake")
        assertTrue(api.queries.value.isEmpty(), "neither open nor gap recovery should download the first tail page")
        assertFalse(h.viewModel.initialTargetConsumed.value)
        api.reply(context(historical))

        val ready = h.viewModel.awaitMessageAnchor("historical:0")
        h.viewModel.uiState.first { it.blocks.any { row -> row.stableId == "historical:0" } }
        assertFalse(h.viewModel.initialTargetConsumed.value, "wait for the reader to reach the target")
        val store = h.messageWindows.open(SESSION_ID)
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        assertTrue(store.state.value.requiresLatestReset)
        h.viewModel.consumeLocateTarget(ready.version)
        assertEquals(LocateTarget.Applied(ready.version, "historical:0", SearchMatchTarget("result", 11)), h.viewModel.locateTarget.value)
        assertTrue(h.viewModel.initialTargetConsumed.value)
        h.viewModel.start() // Already retained by the holder: nothing restarts after the route is replaced.
        assertTrue(api.queries.value.isEmpty())
        assertTrue(api.arrivals.tryReceive().isFailure)

        api.tailResponses += latest(latestRow)
        h.viewModel.jumpToLatest()
        h.viewModel.jumpToken.first { it > 0 }
        assertNull(h.viewModel.locateTarget.value)
        assertTrue(api.queries.value.single() is MessagesQuery.Latest)
        assertEquals(MessageViewMode.Tail, store.state.value.viewMode)
        assertEquals(listOf("latest"), store.state.value.messages.map { it.id })
        h.viewModel.stop()
    }

    @Test
    fun `reconnected gap still reconciles queued messages without leaving the applied History window`() = runTest {
        val api = ContextApi()
        val transport = ScriptedTransport(listOf("gap", "gap"))
        val h = Harness(this, transport, api, initialTarget = ChatOpenTarget("historical", "find"))
        val historical = agentMessage("historical", 3, 3_000, "result")
        val queued = DecryptedMessage(
            id = "queued", localId = "local-queued", seq = 11, createdAt = 11_000, invokedAt = OptionalField.Present(null),
            content = HapiJson.parseToJsonElement("""{"role":"user","content":{"type":"text","text":"queued"}}"""),
        )
        h.viewModel.start()
        assertEquals("historical", api.arrivals.receive())
        runCurrent()
        assertEquals(1, transport.connects)
        api.reply(context(historical).copy(messages = listOf(historical, queued)))
        val ready = h.viewModel.awaitMessageAnchor("historical:0")
        h.viewModel.consumeLocateTarget(ready.version)
        val store = h.messageWindows.open(SESSION_ID)
        assertTrue(api.queries.value.isEmpty())
        assertTrue(store.state.value.messages.any { it.id == "queued" })

        h.engine.requestReconnect(SseSubscriptionKey.Session(SESSION_ID))
        assertEquals(listOf("local-queued"), api.queuedLookups.receive())
        store.state.first { window -> window.messages.none { it.id == "queued" } }
        assertEquals(2, transport.connects)
        assertTrue(api.queries.value.any { it is MessagesQuery.Latest })
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        assertEquals(listOf("historical"), store.state.value.messages.map { it.id })
        assertEquals(LocateTarget.Applied(ready.version, "historical:0", SearchMatchTarget("find", -1)), h.viewModel.locateTarget.value)
        assertEquals(0L, h.viewModel.jumpToken.value)
        h.viewModel.stop()
    }

    @Test
    fun `warm target uses the loaded window and temporarily reveals concise-hidden rows`() = runTest {
        val api = ContextApi()
        val fixtures = File(checkNotNull(System.getProperty("hapi.fixtures.dir")))
        val fixture = HapiJson.parseToJsonElement(fixtures.resolve("chat/claude-tool-use-result-pair.json").readText())
        val messages = fixture.jsonObject.getValue("input").jsonObject.getValue("messages").jsonArray.map {
            HapiJson.decodeFromJsonElement(DecryptedMessage.serializer(), it)
        }
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs(ChatSettings(conciseView = true)))
        api.tailResponses += latest(*messages.toTypedArray())
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.size == 2 && !it.isSyncingTail }

        h.viewModel.openLocateTarget(ChatOpenTarget("msg-agent-022", "Running the suite"))
        val resolved = h.viewModel.awaitMessageAnchor("msg-agent-022:0")
        h.viewModel.consumeLocateTarget(resolved.version)
        h.viewModel.uiState.first { state -> state.blocks.any { it.stableId == "msg-agent-022:0" } }
        assertTrue(api.arrivals.tryReceive().isFailure, "cached, projected hit must not ask for context")

        h.viewModel.jumpToLatest()
        h.viewModel.jumpToken.first { it > 0 }
        h.viewModel.uiState.first { it.blocks.size == 2 }
        assertNull(h.viewModel.locateTarget.value)
        h.viewModel.stop()
    }

    @Test
    fun `pending question resolves by live request id and expired request consumes silently`() = runTest {
        val api = ContextApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget(pendingRequestId = "question"))
        h.sessionStore.detailToLoad = detailSession().copy(agentState = AgentState(requests = mapOf(
            "question" to AgentStateRequest(
                tool = "request_user_input",
                arguments = HapiJson.parseToJsonElement("""{"isBlocking":false,"questions":[{"id":"q","question":"Which?"}]}"""),
            ),
        )))
        h.viewModel.start()
        val question = assertIs<LocateTarget.Resolving>(h.viewModel.locateTarget.first {
            (it as? LocateTarget.Resolving)?.destination is LocateTarget.Destination.AsyncQuestion
        })
        assertEquals(LocateTarget.Destination.AsyncQuestion("question"), question.destination)
        assertFalse(h.viewModel.initialTargetConsumed.value)

        h.sessionStore.setDetail(detailSession())
        val missing = assertIs<LocateTarget.Missing>(h.viewModel.locateTarget.first { it is LocateTarget.Missing })
        assertFalse(missing.messageUnavailable)
        assertTrue(h.viewModel.initialTargetConsumed.value)
        h.viewModel.consumeLocateTarget(question.version)
        assertNull(h.viewModel.locateTarget.value)
        assertEquals(0, api.answers)
        assertTrue(api.arrivals.tryReceive().isFailure, "async requests never load message context")
        h.viewModel.stop()
    }

    @Test
    fun `an old pending tool falls back to context under its tool-call id`() = runTest {
        val api = ContextApi()
        val fixtures = File(checkNotNull(System.getProperty("hapi.fixtures.dir")))
        val fixture = HapiJson.parseToJsonElement(fixtures.resolve("chat/claude-tool-use-result-pair.json").readText())
        val wire = fixture.jsonObject.getValue("input").jsonObject.getValue("messages").jsonArray[1]
        val toolMessage = HapiJson.decodeFromJsonElement(DecryptedMessage.serializer(), wire).copy(createdAt = 3_000)
        val toolId = "toolu_01VqSg8Q3rTests"
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget(pendingRequestId = "permission"))
        h.sessionStore.detailToLoad = detailSession().copy(agentState = AgentState(requests = mapOf(
            "permission" to AgentStateRequest(tool = "Bash", createdAt = 3_000, toolCallId = toolId),
        )))
        api.tailResponses += latest(agentMessage("latest", 10, 10_000, "tail"))

        h.viewModel.start()
        assertEquals("tool-call:$toolId", api.arrivals.receive())
        api.reply(context(toolMessage))
        val resolved = h.viewModel.awaitMessageAnchor(toolId)
        h.viewModel.consumeLocateTarget(resolved.version)
        assertEquals(LocateTarget.Applied(resolved.version, toolId), h.viewModel.locateTarget.value)
        assertTrue(h.viewModel.initialTargetConsumed.value)
        assertEquals(0, api.answers)
        h.viewModel.stop()
    }

    @Test
    fun `unavailable cold target consumes and opens the ordinary tail instead of stranding a loader`() = runTest {
        val api = ContextApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("missing", "find"))
        api.tailResponses += latest(agentMessage("latest", 10, 10_000, "tail"))
        h.viewModel.start()
        assertEquals("missing", api.arrivals.receive())
        assertTrue(api.queries.value.isEmpty())
        api.reply(null)

        val missing = assertIs<LocateTarget.Missing>(h.viewModel.locateTarget.first { it is LocateTarget.Missing })
        assertTrue(missing.messageUnavailable)
        assertTrue(h.viewModel.initialTargetConsumed.value)
        h.viewModel.consumeLocateTarget(missing.version)
        h.viewModel.uiState.first { it.blocks.any { row -> row.stableId == "latest:0" } }
        assertNull(h.viewModel.locateTarget.value)
        assertTrue(api.queries.value.single() is MessagesQuery.Latest)
        h.viewModel.stop()
    }

    @Test
    fun `null after an in-flight tail drains is authoritative and never retried`() = runTest {
        val api = ContextApi()
        val h = Harness(this, ScriptedTransport(listOf("gap")), api, initialTarget = ChatOpenTarget("missing", "find"))
        val store = h.messageWindows.open(SESSION_ID)
        val tailGate = CompletableDeferred<Unit>()
        api.tailGate = tailGate
        api.tailResponses += latest(agentMessage("latest", 10, 10_000, "tail"))
        val alreadyRunningTail = launch { store.syncTail() }
        api.queries.first { it.any { query -> query is MessagesQuery.Latest } }

        h.viewModel.start()
        advanceTimeBy(200)
        assertTrue(store.state.value.isSyncingTail)
        assertIs<LocateTarget.Resolving>(h.viewModel.locateTarget.value)
        assertTrue(api.arrivals.tryReceive().isFailure, "context must wait for the running tail")
        tailGate.complete(Unit)
        alreadyRunningTail.join()
        assertEquals("missing", api.arrivals.receive())
        api.reply(null)

        val missing = assertIs<LocateTarget.Missing>(h.viewModel.locateTarget.first { it is LocateTarget.Missing })
        assertTrue(missing.messageUnavailable)
        assertTrue(h.viewModel.initialTargetConsumed.value)
        assertTrue(store.state.value.requiresLatestReset, "keep the retained rows until an explicit latest reset")
        advanceTimeBy(2_000)
        assertTrue(api.arrivals.tryReceive().isFailure)
        assertEquals(1, api.queries.value.size)
        h.viewModel.stop()
    }

    @Test
    fun `missing target in a successful context payload does not spend the retry budget`() = runTest {
        val api = ContextApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("missing", "find"))
        h.viewModel.start()
        assertEquals("missing", api.arrivals.receive())
        api.reply(context(agentMessage("other", 3, 3_000, "different result")).copy(targetMessageId = "missing"))

        val missing = assertIs<LocateTarget.Missing>(h.viewModel.locateTarget.first { it is LocateTarget.Missing })
        assertTrue(missing.messageUnavailable)
        assertTrue(h.viewModel.initialTargetConsumed.value)
        assertTrue(api.arrivals.tryReceive().isFailure)
        h.viewModel.stop()
    }

    @Test
    fun `busy window revisits the target instead of treating the unissued context as missing`() = runTest {
        val api = ContextApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("historical", "find"))
        val store = h.messageWindows.open(SESSION_ID)
        val tail = latest(agentMessage("latest", 10, 10_000, "tail"))
        api.tailResponses += tail.copy(page = tail.page.copy(hasMore = true))
        store.syncTail()
        val beforeGate = CompletableDeferred<Unit>()
        api.beforeGate = beforeGate
        val older = launch { store.fetchOlder() }
        api.queries.first { queries -> queries.any { it is MessagesQuery.Before } }
        h.viewModel.start()
        advanceTimeBy(200)
        assertIs<LocateTarget.Resolving>(h.viewModel.locateTarget.value)
        assertFalse(h.viewModel.initialTargetConsumed.value)
        assertTrue(api.arrivals.tryReceive().isFailure, "the older load still owns the reservation")

        beforeGate.complete(Unit)
        older.join()
        assertEquals("historical", api.arrivals.receive())
        api.reply(context(agentMessage("historical", 3, 3_000, "result")))
        val resolved = h.viewModel.awaitMessageAnchor("historical:0")
        h.viewModel.consumeLocateTarget(resolved.version)
        assertTrue(h.viewModel.initialTargetConsumed.value)
        h.viewModel.stop()
    }

    @Test
    fun `offline and HTTP failures back off three times then allow explicit retry of the consumed route`() = runTest {
        val api = ContextApi()
        val target = ChatOpenTarget("historical", "find")
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = target)
        val backoffs = listOf(250L, 500L, 1_000L)
        val errors = listOf(IOException("offline"), ApiError(500), IOException("no route"), ApiError(502))
        h.viewModel.start()
        val store = h.messageWindows.open(SESSION_ID)
        errors.forEachIndexed { attempt, error ->
            assertEquals("historical", api.arrivals.receive())
            assertFalse(h.viewModel.initialTargetConsumed.value, "still resolving attempt $attempt")
            api.fail(error)
            backoffs.getOrNull(attempt)?.let { delay ->
                store.state.first { it.warning == error.message }
                runCurrent()
                assertIs<LocateTarget.Resolving>(h.viewModel.locateTarget.value)
                advanceTimeBy(delay - 1)
                assertTrue(api.arrivals.tryReceive().isFailure, "retry must wait for its exponential backoff")
            }
        }
        val failure = assertIs<LocateTarget.Failed>(h.viewModel.locateTarget.first { it is LocateTarget.Failed })
        assertEquals(target, failure.target)
        assertNull(failure.messageAnchorId, "the reader is no longer locating/highlighting")
        assertTrue(h.viewModel.initialTargetConsumed.value)
        advanceTimeBy(2_000)
        assertTrue(api.arrivals.tryReceive().isFailure, "no automatic fifth attempt")

        h.viewModel.retryLocateTarget(failure.version)
        assertEquals("historical", api.arrivals.receive())
        api.reply(context(agentMessage("historical", 3, 3_000, "result")))
        val resolved = h.viewModel.awaitMessageAnchor("historical:0")
        h.viewModel.retryLocateTarget(failure.version)
        assertEquals(resolved, h.viewModel.locateTarget.value, "a stale retry callback cannot override a newer target")
        h.viewModel.consumeLocateTarget(resolved.version)
        assertEquals(LocateTarget.Applied(resolved.version, "historical:0", SearchMatchTarget("find", -1)), h.viewModel.locateTarget.value)
        h.viewModel.stop()
    }

    @Test
    fun `superseded context and scroll callbacks cannot settle a newer target`() = runTest {
        val api = ContextApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, initialTarget = ChatOpenTarget("old", "find"))
        h.viewModel.start()
        assertEquals("old", api.arrivals.receive())
        val oldVersion = checkNotNull(h.viewModel.locateTarget.value).version
        h.viewModel.openLocateTarget(ChatOpenTarget("new", "find"))
        runCurrent()
        api.reply(context(agentMessage("old", 3, 3_000, "stale")))
        assertEquals("new", api.arrivals.receive())
        api.reply(context(agentMessage("new", 4, 4_000, "current")))

        val current = h.viewModel.awaitMessageAnchor("new:0")
        h.viewModel.consumeLocateTarget(oldVersion)
        assertEquals(current, h.viewModel.locateTarget.value)
        assertEquals(listOf("new"), h.messageWindows.open(SESSION_ID).state.value.messages.map { it.id })
        h.viewModel.consumeLocateTarget(current.version)
        assertEquals(LocateTarget.Applied(current.version, "new:0", SearchMatchTarget("find", -1)), h.viewModel.locateTarget.value)
        h.viewModel.stop()
    }

    private suspend fun ChatViewModel.awaitMessageAnchor(blockId: String): LocateTarget.Resolving =
        assertIs<LocateTarget.Resolving>(locateTarget.first {
            ((it as? LocateTarget.Resolving)?.destination as? LocateTarget.Destination.Message)?.blockId == blockId
        })

    private fun latest(vararg messages: DecryptedMessage) = MessagesResponse(
        messages.toList(),
        page(
            "latest", false, nextBeforeAt = messages.first().positionAt, nextBeforeSeq = messages.first().seq,
            snapshotHeadAt = messages.last().positionAt, snapshotHeadSeq = messages.last().seq,
        ),
    )

    private fun context(message: DecryptedMessage) = MessageContextResponse(
        messages = listOf(message),
        targetMessageId = message.id,
        page = MessageContextPage(epoch = 4, snapshotHeadAt = 10_000, snapshotHeadSeq = 10, hasMore = false),
    )

    private class ContextApi : FakeMessagesApi() {
        val arrivals = Channel<String>(Channel.UNLIMITED)
        val queuedLookups = Channel<List<String>>(Channel.UNLIMITED)
        private val contexts = Channel<Result<MessageContextResponse?>>(Channel.UNLIMITED)
        var answers = 0

        fun reply(value: MessageContextResponse?) {
            check(contexts.trySend(Result.success(value)).isSuccess)
        }

        fun fail(error: Exception) {
            check(contexts.trySend(Result.failure(error)).isSuccess)
        }

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? =
            withContext(NonCancellable) {
                arrivals.send(messageId)
                contexts.receive().getOrThrow()
            }

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse {
            queuedLookups.send(localIds)
            return super.getQueuedState(sessionId, localIds)
        }

        override suspend fun approvePermission(sessionId: String, requestId: String, options: ApprovePermissionRequest) {
            answers++
        }
    }
}
