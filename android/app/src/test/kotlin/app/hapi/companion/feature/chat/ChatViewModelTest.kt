package app.hapi.companion.feature.chat

import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.data.api.ChatSessionApi
import app.hapi.data.api.MessagesQuery
import app.hapi.data.sse.SseEngine
import app.hapi.data.sse.SseRawEvent
import app.hapi.data.sse.SseTransport
import app.hapi.data.sse.TransportEvent
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.window.MessageViewMode
import app.hapi.companion.Routes
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.SessionDetailStore
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.CancelMessageResponse
import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.RetryIndeterminateMessageResponse
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.SteerQueuedMessageResponse
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SyncEvent
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.Job
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

internal const val SESSION_ID = "sess-1"

// ------------------------------------------------------------------ fakes --

internal class FakeSessionStore : SessionDetailStore {
    val summaries = MutableStateFlow<List<SessionSummary>>(emptyList())
    override val sessions: StateFlow<List<SessionSummary>> = summaries

    private val details = MutableStateFlow<Map<String, Session>>(emptyMap())
    var detailToLoad: Session? = null
    var failDetailLoad = false
    val calls = MutableStateFlow<List<String>>(emptyList())

    private fun record(call: String) {
        calls.value = calls.value + call
    }

    fun setDetail(session: Session) {
        details.value = details.value + (session.id to session)
    }

    override fun sessionDetail(sessionId: String): Flow<Session?> =
        details.map { it[sessionId] }.distinctUntilChanged()

    override suspend fun loadSessionDetail(sessionId: String): Session {
        record("loadDetail:$sessionId")
        if (failDetailLoad) throw RuntimeException("offline")
        val session = detailToLoad ?: throw RuntimeException("no scripted detail")
        details.value = details.value + (sessionId to session)
        return session
    }

    override fun currentDetail(sessionId: String): Session? = details.value[sessionId]

    override fun releaseDetail(sessionId: String) {
        details.value = details.value - sessionId
    }

    override fun updateDetailLocal(sessionId: String, transform: (Session) -> Session) {
        val current = details.value[sessionId] ?: return
        details.value = details.value + (sessionId to transform(current))
    }

    override suspend fun refresh() = record("refresh")
    override fun scheduleRefresh() = record("scheduleRefresh")
    override suspend fun fullResync() = record("fullResync")
    override fun applySessionEvent(scope: app.hapi.data.sse.SseSubscriptionKey, event: SyncEvent) =
        record("event:${event::class.simpleName}")

    override suspend fun setPinMode(sessionId: String, mode: String) = record("pin")
    override suspend fun archiveSession(sessionId: String) = record("archive")
    override suspend fun renameSession(sessionId: String, name: String) = record("rename")
    override suspend fun deleteSession(sessionId: String) = record("delete")
    override suspend fun reopenSession(sessionId: String): app.hapi.protocol.wire.ReopenSessionResponse {
        record("reopen")
        return app.hapi.protocol.wire.ReopenSessionResponse(sessionId = sessionId, resumed = true)
    }

    override suspend fun updateSessionSummary(sessionId: String, text: String) = record("summary")
    override suspend fun suggestSessionTitle(sessionId: String): String = "Suggested title"
    override suspend fun titleSuggestionAvailable(): Boolean = true
}

internal class FakeMachineStore : MachineListStore {
    override val machines: StateFlow<List<Machine>> = MutableStateFlow(emptyList())
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}

/** Scripted [ChatSessionApi]: `latest`/`after` serve [tailResponses] in order, `before` serves [beforePage]. */
internal open class FakeMessagesApi : ChatSessionApi {
    val queries = MutableStateFlow<List<MessagesQuery>>(emptyList())
    val tailResponses = ArrayDeque<MessagesResponse>()
    var beforePage: MessagesResponse? = null
    var tailFailure = false
    var tailGate: CompletableDeferred<Unit>? = null
    var beforeGate: CompletableDeferred<Unit>? = null

    override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
        queries.value = queries.value + query
        if (query is MessagesQuery.Before) {
            val response = beforePage ?: emptyLatest(direction = "before")
            beforeGate?.await()
            return response
        }
        if (query !is MessagesQuery.Before) {
            tailGate?.await()
            if (tailFailure) error("offline")
        }
        return when (query) {
            is MessagesQuery.Before -> beforePage ?: emptyLatest(direction = "before")
            // A drained script answers per query direction: an "after" query
            // answered with direction "latest" would (correctly!) reset the
            // window and wipe rows — real hubs answer after-queries "after".
            is MessagesQuery.After -> tailResponses.removeFirstOrNull() ?: emptyLatest(direction = "after")
            is MessagesQuery.Latest -> tailResponses.removeFirstOrNull() ?: emptyLatest(direction = "latest")
        }
    }

    override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse =
        QueuedStateResponse(queuedLocalIds = emptyList(), invokedLocalMessages = emptyList())

    override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? = null

    // Interaction endpoints are exercised by ChatViewModelInteractionTest.
    override suspend fun sendMessage(sessionId: String, message: SendMessageRequest) {}
    override suspend fun cancelMessage(sessionId: String, messageId: String): CancelMessageResponse =
        CancelMessageResponse(status = "cancelled", localId = messageId)
    override suspend fun retryIndeterminateMessage(sessionId: String, messageId: String): RetryIndeterminateMessageResponse =
        RetryIndeterminateMessageResponse(status = "retried", localId = messageId)

    override suspend fun steerMessage(sessionId: String, messageId: String): SteerQueuedMessageResponse =
        SteerQueuedMessageResponse(status = "steered", localId = messageId)
    override suspend fun abortSession(sessionId: String) {}
    override suspend fun resolveModelError(sessionId: String, eventId: String, bridge: Boolean) {}
    override suspend fun clearConversation(sessionId: String): ResumeSessionResponse = error("Unexpected clear")
    override suspend fun implementCodexPlan(sessionId: String, planId: String) = error("Unexpected plan implementation")
    override suspend fun getFeatures(): app.hapi.protocol.wire.FeaturesResponse =
        app.hapi.protocol.wire.FeaturesResponse()
    override suspend fun getHubSettings(): app.hapi.protocol.wire.HubSettingsResponse =
        app.hapi.protocol.wire.HubSettingsResponse()
    override suspend fun setSessionTranslateInput(sessionId: String, enabled: Boolean) {}

    override suspend fun resumeSession(sessionId: String, permissionMode: String?): ResumeSessionResponse =
        ResumeSessionResponse(sessionId = sessionId)
    override suspend fun getCursorChatStoreStatus(sessionId: String): app.hapi.protocol.wire.CursorChatStoreStatus =
        error("cursor chat-store probe not scripted")

    override suspend fun forkConversation(
        sessionId: String,
        messageLocalId: String?,
    ): app.hapi.protocol.wire.ForkConversationResponse = error("Unexpected fork")

    override suspend fun rewindConversation(
        sessionId: String,
        messageLocalId: String,
    ): app.hapi.protocol.wire.RewindConversationResponse = error("Unexpected rewind")
    override suspend fun approvePermission(sessionId: String, requestId: String, options: ApprovePermissionRequest) {}
    override suspend fun denyPermission(sessionId: String, requestId: String, decision: String?) {}
    override suspend fun setPermissionMode(sessionId: String, mode: String) {}
    override suspend fun setModel(sessionId: String, model: String?) {}
    override suspend fun setEffort(sessionId: String, effort: String?) {}
    override suspend fun setModelReasoningEffort(sessionId: String, modelReasoningEffort: String?) {}
    override suspend fun setServiceTier(sessionId: String, serviceTier: String) {}
    override suspend fun getSessionCodexModels(sessionId: String): CodexModelsResponse =
        CodexModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionOpencodeReasoningEffortOptions(sessionId: String): app.hapi.protocol.wire.OpencodeReasoningEffortResponse =
        app.hapi.protocol.wire.OpencodeReasoningEffortResponse(success = false, error = "not scripted")
    override suspend fun getSessionGrokReasoningEffortOptions(sessionId: String): app.hapi.protocol.wire.GrokReasoningEffortResponse =
        app.hapi.protocol.wire.GrokReasoningEffortResponse(success = false, error = "not scripted")
    override suspend fun getSessionPiModels(sessionId: String): app.hapi.protocol.wire.PiModelsResponse =
        app.hapi.protocol.wire.PiModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionCursorModels(sessionId: String) =
        app.hapi.protocol.wire.CursorModelsResponse(success = false, error = "not scripted")
    override suspend fun getMachineCursorModels(machineId: String) =
        app.hapi.protocol.wire.CursorModelsResponse(success = false, error = "not scripted")
    override suspend fun getSlashCommands(sessionId: String): app.hapi.protocol.wire.SlashCommandsResponse =
        app.hapi.protocol.wire.SlashCommandsResponse(success = false, error = "not scripted")
    override suspend fun getSkills(sessionId: String): app.hapi.protocol.wire.SkillsResponse =
        app.hapi.protocol.wire.SkillsResponse(success = false, error = "not scripted")
    override suspend fun searchSessionFiles(
        sessionId: String,
        query: String,
        limit: Int?,
    ): app.hapi.protocol.wire.FileSearchResponse =
        app.hapi.protocol.wire.FileSearchResponse(success = false, error = "not scripted")
    override suspend fun uploadFile(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
    ): app.hapi.protocol.wire.UploadFileResponse =
        app.hapi.protocol.wire.UploadFileResponse(success = true, path = "/uploads/$filename")
    override suspend fun deleteUpload(sessionId: String, path: String): app.hapi.protocol.wire.DeleteUploadResponse =
        app.hapi.protocol.wire.DeleteUploadResponse(success = true)
}

internal fun page(
    direction: String,
    hasMore: Boolean,
    nextBeforeAt: Long? = null,
    nextBeforeSeq: Long? = null,
    snapshotHeadAt: Long? = null,
    snapshotHeadSeq: Long? = null,
): MessagesPage = MessagesPage(
    direction = direction,
    limit = 200,
    epoch = 4,
    reset = false,
    nextBeforeAt = nextBeforeAt,
    nextBeforeSeq = nextBeforeSeq,
    snapshotHeadAt = snapshotHeadAt,
    snapshotHeadSeq = snapshotHeadSeq,
    hasMore = hasMore,
)

internal fun emptyLatest(direction: String) =
    MessagesResponse(messages = emptyList(), page = page(direction, hasMore = false))

/** Codex-flavor agent text message (the simplest renderable wire shape). */
internal fun agentMessage(id: String, seq: Long, at: Long, text: String): DecryptedMessage =
    DecryptedMessage(
        id = id,
        seq = seq,
        createdAt = at,
        content = buildJsonObject {
            put("role", "agent")
            putJsonObject("content") {
                put("type", "codex")
                putJsonObject("data") {
                    put("type", "message")
                    put("message", text)
                }
            }
        },
    )

internal fun summary(updatedAt: Long): SessionSummary = SessionSummary(
    id = SESSION_ID,
    active = true,
    thinking = false,
    activeAt = 0,
    updatedAt = updatedAt,
    metadata = SessionSummaryMetadata(name = "Chat session", path = "/repo/app", flavor = "codex"),
)

internal fun detailSession(): Session = Session(
    id = SESSION_ID,
    namespace = "default",
    seq = 1,
    createdAt = 1,
    updatedAt = 1,
    active = true,
    metadataVersion = 1,
    agentStateVersion = 1,
    thinking = false,
    thinkingAt = 0,
)

/** Transport that hands each connection a handshake verdict from [verdicts] (last repeats). */
internal class ScriptedTransport(private val verdicts: List<String>) : SseTransport {
    var connects = 0
        private set

    override fun open(url: String, lastEventId: String?) = flow<TransportEvent> {
        val verdict = verdicts.getOrElse(connects) { verdicts.last() }
        connects += 1
        emit(TransportEvent.Connected)
        emit(
            TransportEvent.Event(
                SseRawEvent(
                    id = null,
                    data = """{"type":"connection-changed","data":{"status":"connected","subscriptionId":"sub-1","resume":"$verdict"}}""",
                )
            )
        )
        awaitCancellation()
    }
}

/** Transport that waits for the test to release each frame (deterministic ordering). */
private class GatedTransport : SseTransport {
    val frames = Channel<String>(Channel.UNLIMITED)

    override fun open(url: String, lastEventId: String?) = flow<TransportEvent> {
        emit(TransportEvent.Connected)
        for (frame in frames) {
            emit(TransportEvent.Event(SseRawEvent(id = null, data = frame)))
        }
        awaitCancellation()
    }
}

internal class Harness(
    testScope: TestScope,
    transport: SseTransport,
    val api: FakeMessagesApi = FakeMessagesApi(),
    val scope: CoroutineScope = testScope.backgroundScope,
    uiDispatcher: CoroutineDispatcher = StandardTestDispatcher(testScope.testScheduler),
    pipelineDispatcher: CoroutineDispatcher = StandardTestDispatcher(testScope.testScheduler),
    val lifecycleForeground: MutableStateFlow<Boolean> = MutableStateFlow(true),
    val globalConnectionNotice: MutableStateFlow<app.hapi.companion.feature.home.GlobalConnectionNotice?> = MutableStateFlow(null),
) {
    val sessionStore = FakeSessionStore().apply { detailToLoad = detailSession() }
    val lastSeenStore = LastSeenStore(scope)
    val messageWindows = MessageWindowStores(api = api, scope = scope)
    val engine = SseEngine(
        baseUrl = "http://hub.test",
        transport = transport,
        tokenProvider = { "jwt" },
        scope = scope,
    )
    val viewModel = ChatViewModel(
        sessionId = SESSION_ID,
        api = api,
        sessionStore = sessionStore,
        machineStore = FakeMachineStore(),
        lastSeenStore = lastSeenStore,
        messageWindows = messageWindows,
        sseEngine = engine,
        syncTargets = StoreSyncTargets(sessionStore, FakeMachineStore(), scope, messageWindows),
        scope = scope,
        pipelineDispatcher = pipelineDispatcher,
        uiDispatcher = uiDispatcher,
        lifecycleForeground = lifecycleForeground,
        globalConnectionNotice = globalConnectionNotice,
    )
}

// ------------------------------------------------------------------ tests --

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class ChatViewModelTest {
    @Test
    fun `a stored message takes over the row of its live text`() = runTest {
        val transport = GatedTransport()
        val h = Harness(this, transport)
        h.api.tailResponses += MessagesResponse(listOf(agentMessage("m1", 1, 1_000, "before")), page("latest", false))
        transport.frames.trySend("""{"type":"connection-changed","data":{"status":"connected","subscriptionId":"sub-1","resume":"ok"}}""")
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.size == 1 }

        val delta = """"type":"message-delta","sessionId":"$SESSION_ID","streamId":"stream","kind":"text""""
        transport.frames.trySend("""{$delta,"offset":0,"text":"Hel"}""")
        transport.frames.trySend("""{$delta,"offset":3,"text":"lo"}""")
        val live = h.viewModel.uiState.first { (it.liveBlocks.singleOrNull() as? AgentTextBlock)?.text == "Hello" }
        assertEquals(1, live.blocks.size)

        val message = """{"id":"reply","seq":2,"createdAt":2000,"content":{"role":"agent","content":{"type":"output","data":{
            "type":"assistant","uuid":"u1","liveStreamIds":["stream"],
            "message":{"role":"assistant","content":[{"type":"text","text":"Hello."}]}}}}}""".replace("\n", "")
        transport.frames.trySend("""{"type":"message-received","sessionId":"$SESSION_ID","message":$message}""")
        val stored = h.viewModel.uiState.first { it.blocks.size == 2 }
        assertEquals(emptyList(), stored.liveBlocks)
        assertEquals(mapOf("reply:0" to "stream"), stored.liveRowIds)
        h.viewModel.stop()
    }

    @Test
    fun `inspection cancels hidden history demand and keeps one session subscription`() = runTest {
        val transport = ScriptedTransport(listOf("ok"))
        val gate = CompletableDeferred<Unit>()
        // Model an HTTP response already crossing the cancellation boundary.
        val api = object : FakeMessagesApi() {
            override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse =
                if (query is MessagesQuery.Before) withContext(kotlinx.coroutines.NonCancellable) {
                    super.getMessages(sessionId, query)
                } else super.getMessages(sessionId, query)
        }
        val h = Harness(this, transport, api)
        api.tailResponses += MessagesResponse(
            listOf(agentMessage("latest", 10, 10_000, "latest")),
            page("latest", true, nextBeforeAt = 10_000, nextBeforeSeq = 10),
        )
        api.beforePage = MessagesResponse(
            listOf(agentMessage("older", 9, 9_000, "older")),
            page("before", true, nextBeforeAt = 9_000, nextBeforeSeq = 9),
        )
        api.beforeGate = gate
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
        h.viewModel.readingViewportChanged(false, true)
        runCurrent()
        assertEquals(1, api.queries.value.filterIsInstance<MessagesQuery.Before>().size)
        h.viewModel.beginInspection()
        // Layout callbacks from the exiting destination must be ignored.
        h.viewModel.readingViewportChanged(true, true)
        gate.complete(Unit)
        runCurrent()
        val store = h.messageWindows.open(SESSION_ID)
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        assertEquals(listOf("latest"), store.state.value.messages.map { it.id })
        assertEquals(1, transport.connects)
        assertEquals(1, api.queries.value.filterIsInstance<MessagesQuery.Before>().size)
        h.viewModel.setTranscriptVisible(true)
        h.viewModel.start() // Host re-entry / rotation is idempotent.
        runCurrent()
        assertEquals(1, api.queries.value.filterIsInstance<MessagesQuery.Before>().size)
        h.viewModel.readingViewportChanged(false, true)
        h.viewModel.uiState.first { it.historyVersion == 1L }
        assertEquals(2, api.queries.value.filterIsInstance<MessagesQuery.Before>().size)
        assertEquals(1, transport.connects)
        h.viewModel.stop()
    }

    @Test
    fun `Default workers cannot mutate paging state outside the UI dispatcher`() = runTest {
        val workers = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val ui = Executors.newSingleThreadExecutor { Thread(it, "hapi-history-ui") }.asCoroutineDispatcher()
        try {
            // Real worker threads and a separate serial UI executor, not a
            // shared single-threaded TestDispatcher hiding producer/UI races.
            withContext(Dispatchers.Default) {
                withTimeout(10_000) {
                    val inFlight = AtomicInteger()
                    val peak = AtomicInteger()
                    val beforeCount = AtomicInteger()
                    val uiThread = withContext(ui) { Thread.currentThread() }
                    val requestThreads = CopyOnWriteArrayList<Thread>()
                    val api = object : FakeMessagesApi() {
                        override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse {
                            requestThreads += Thread.currentThread()
                            if (query is MessagesQuery.Before) {
                                beforeCount.incrementAndGet()
                                peak.accumulateAndGet(inFlight.incrementAndGet(), ::maxOf)
                                try {
                                    delay(1)
                                    val seq = query.beforeSeq - 1
                                    return MessagesResponse(
                                        listOf(agentMessage("row-$seq", seq, seq * 1000, "Row $seq")),
                                        page("before", seq > 1, nextBeforeAt = seq * 1000, nextBeforeSeq = seq),
                                    )
                                } finally {
                                    inFlight.decrementAndGet()
                                }
                            }
                            return if (query is MessagesQuery.Latest) MessagesResponse(
                                listOf(agentMessage("row-21", 21, 21_000, "Row 21")),
                                page("latest", true, nextBeforeAt = 21_000, nextBeforeSeq = 21),
                            ) else emptyLatest(direction = "after")
                        }
                    }
                    val h = Harness(this@runTest, ScriptedTransport(listOf("ok")), api,
                        scope = workers, uiDispatcher = ui, pipelineDispatcher = Dispatchers.Default)
                    val transitions = CopyOnWriteArrayList<Pair<ChatHistoryPagingState.Phase, Thread>>()
                    try {
                        withContext(ui) {
                            // Unconfined observation records the writer's
                            // thread rather than hopping to a collector thread.
                            workers.launch(Dispatchers.Unconfined) {
                                h.viewModel.historyPaging.collect {
                                    transitions += it.phase to Thread.currentThread()
                                }
                            }
                            h.viewModel.start()
                        }
                        h.viewModel.uiState.first { it.blocks.isNotEmpty() && !it.isSyncingTail }
                        val store = h.messageWindows.open(SESSION_ID)
                        store.syncTail(ensureAfterCurrent = true)
                        // Acknowledge the committed version immediately. This
                        // can beat fetchOlder's completion back to the UI queue.
                        workers.launch(Dispatchers.Unconfined) {
                            store.state.map { it.historyVersion }.distinctUntilChanged().collect { version ->
                                if (version > 0) withContext(ui) { h.viewModel.historyLaidOut(version, true) }
                            }
                        }
                        withContext(ui) { h.viewModel.readingViewportChanged(false, true) }
                        store.state.first { it.historyVersion == 20L }
                        h.viewModel.historyPaging.first {
                            it.phase == ChatHistoryPagingState.Phase.Idle && it.generation >= 20
                        }
                        assertEquals(20, beforeCount.get())
                        assertEquals(1, peak.get())
                        assertTrue(transitions.any { it.first == ChatHistoryPagingState.Phase.Loading })
                        assertTrue(transitions.all { it.second == uiThread }, transitions.toString())
                        assertTrue(requestThreads.all { it != uiThread }, "Message work must stay off the UI thread")
                    } finally {
                        withContext(ui) { h.viewModel.stop() }
                    }
                }
            }
        } finally {
            workers.cancel()
            workers.coroutineContext[Job]?.join()
            ui.close()
        }
    }

    @Test
    fun `invalidated older response restarts pending demand after tail sync finished`() = runTest {
        val h = Harness(this, ScriptedTransport(listOf("ok")))
        h.api.tailResponses += MessagesResponse(
            listOf(agentMessage("new", 10, 10_000, "new")),
            page("latest", true, nextBeforeAt = 10_000, nextBeforeSeq = 10),
        )
        h.api.beforePage = MessagesResponse(
            listOf(agentMessage("stale", 9, 9_000, "stale")),
            page("before", true, nextBeforeAt = 9_000, nextBeforeSeq = 9),
        )
        val gate = CompletableDeferred<Unit>()
        h.api.beforeGate = gate
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
        h.viewModel.readingViewportChanged(followsTail = false, needsOlder = true)
        runCurrent()
        assertEquals(1, h.api.queries.value.filterIsInstance<MessagesQuery.Before>().size)

        // Tail sync poisons the older generation, then finishes while the
        // slower HTTP response still owns the coordinator's olderJob.
        val store = h.messageWindows.open(SESSION_ID)
        store.syncTail(ensureAfterCurrent = true)
        runCurrent()
        assertEquals(false, store.state.value.isSyncingTail)
        assertEquals(ChatHistoryPagingState.Phase.Loading, h.viewModel.historyPaging.value.phase)
        h.api.beforePage = MessagesResponse(
            listOf(agentMessage("fresh", 8, 8_000, "fresh")),
            page("before", false, nextBeforeAt = 8_000, nextBeforeSeq = 8),
        )
        h.api.beforeGate = null
        gate.complete(Unit)
        runCurrent()

        // No new gesture, layout callback, or store event to unstick the pump.
        assertEquals(2, h.api.queries.value.filterIsInstance<MessagesQuery.Before>().size)
        assertEquals(listOf("fresh", "new"), store.state.value.messages.map { it.id })
        assertTrue(h.viewModel.historyPaging.value.phase is ChatHistoryPagingState.Phase.AwaitingLayout)
        h.viewModel.stop()
    }

    @Test
    fun `viewport demand waits for layout and resumes without another gesture`() = runTest {
        val h = Harness(this, ScriptedTransport(listOf("ok")))
        h.api.tailResponses += MessagesResponse(
            listOf(agentMessage("new", 10, 10_000, "new")),
            page("latest", true, nextBeforeAt = 10_000, nextBeforeSeq = 10),
        )
        h.api.beforePage = MessagesResponse(
            listOf(agentMessage("older", 9, 9_000, "older")),
            page("before", true, nextBeforeAt = 9_000, nextBeforeSeq = 9),
        )
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
        h.viewModel.readingViewportChanged(followsTail = false, needsOlder = true)
        val first = h.viewModel.uiState.first { it.historyVersion == 1L }
        runCurrent()
        assertEquals(1, h.api.queries.value.filterIsInstance<MessagesQuery.Before>().size)
        assertTrue(h.viewModel.historyPaging.value.phase is ChatHistoryPagingState.Phase.AwaitingLayout)
        h.api.beforePage = MessagesResponse(
            listOf(agentMessage("oldest", 8, 8_000, "oldest")),
            page("before", false, nextBeforeAt = 8_000, nextBeforeSeq = 8),
        )
        h.viewModel.historyLaidOut(first.historyVersion, madeProgress = true)
        h.viewModel.uiState.first { it.historyVersion == 2L }
        assertEquals(2, h.api.queries.value.filterIsInstance<MessagesQuery.Before>().size)
        h.viewModel.stop()
    }

    /**
     * The outline's "Load earlier" while the transcript sits at the tail
     * (review on #2196): the viewport demand stays `(following, no more)`,
     * so it never republishes. One tap must load exactly one page, even after
     * the page's layout is acknowledged, and the window must keep its tail.
     */
    @Test
    fun `outline paging loads one bounded page while the transcript stays at the tail`() = runTest {
        val h = Harness(this, ScriptedTransport(listOf("ok")))
        h.api.tailResponses += MessagesResponse(
            listOf(agentMessage("new", 10, 10_000, "new")),
            page("latest", true, nextBeforeAt = 10_000, nextBeforeSeq = 10),
        )
        // Every "before" answer still has more behind it, as a long session does.
        h.api.beforePage = MessagesResponse(
            listOf(agentMessage("older", 9, 9_000, "older")),
            page("before", true, nextBeforeAt = 9_000, nextBeforeSeq = 9),
        )
        h.viewModel.start()
        val loaded = h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
        val store = h.messageWindows.open(SESSION_ID)
        val beforeQueries = { h.api.queries.value.filterIsInstance<MessagesQuery.Before>().size }
        assertEquals(0, beforeQueries())

        h.viewModel.loadOlderForOutline()
        val first = h.viewModel.uiState.first { it.historyVersion == 1L }
        runCurrent()
        assertEquals(1, beforeQueries(), "one tap is one page")
        assertTrue(h.viewModel.historyPaging.value.phase is ChatHistoryPagingState.Phase.AwaitingLayout)
        assertEquals(MessageViewMode.History, store.state.value.viewMode, "the request enters history mode")

        // The page is laid out while the reader is still at the tail: the
        // transcript republishes nothing, so nothing may start another page.
        h.viewModel.historyLaidOut(first.historyVersion, madeProgress = true)
        runCurrent()
        advanceTimeBy(5_000)
        runCurrent()
        assertEquals(1, beforeQueries(), "the acknowledged layout does not page again")
        assertEquals(listOf("older", "new"), store.state.value.messages.map { it.id }, "the live tail stays in the window")

        // A second tap is a second bounded page (the hub's cursor moved on).
        h.api.beforePage = MessagesResponse(
            listOf(agentMessage("older-2", 8, 8_000, "older-2")),
            page("before", true, nextBeforeAt = 8_000, nextBeforeSeq = 8),
        )
        h.viewModel.loadOlderForOutline()
        val second = h.viewModel.uiState.first { it.historyVersion == 2L }
        runCurrent()
        assertEquals(2, beforeQueries())
        h.viewModel.historyLaidOut(second.historyVersion, madeProgress = true)
        runCurrent()
        advanceTimeBy(5_000)
        runCurrent()
        assertEquals(2, beforeQueries(), "still one page per tap")
        assertEquals(listOf("older-2", "older", "new"), store.state.value.messages.map { it.id }, "the tail is still there")
        h.viewModel.stop()
    }

    @Test
    fun `dismissing the outline drops the page it asked for that has not landed`() = runTest {
        val h = Harness(this, ScriptedTransport(listOf("ok")))
        h.api.tailResponses += MessagesResponse(
            listOf(agentMessage("new", 10, 10_000, "new")),
            page("latest", true, nextBeforeAt = 10_000, nextBeforeSeq = 10),
        )
        h.api.beforePage = MessagesResponse(
            listOf(agentMessage("older", 9, 9_000, "older")),
            page("before", true, nextBeforeAt = 9_000, nextBeforeSeq = 9),
        )
        val gate = CompletableDeferred<Unit>()
        h.api.beforeGate = gate
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()

        h.viewModel.loadOlderForOutline()
        runCurrent()
        assertEquals(1, h.api.queries.value.filterIsInstance<MessagesQuery.Before>().size)
        assertEquals(ChatHistoryPagingState.Phase.Loading, h.viewModel.historyPaging.value.phase)

        // The sheet closes before the response arrives: the request is cancelled,
        // and the late response must neither apply nor leave demand behind.
        h.viewModel.dismissOutlinePaging()
        runCurrent()
        assertEquals(ChatHistoryPagingState.Phase.Idle, h.viewModel.historyPaging.value.phase)
        gate.complete(Unit)
        runCurrent()
        advanceTimeBy(5_000)
        runCurrent()
        val store = h.messageWindows.open(SESSION_ID)
        assertEquals(listOf("new"), store.state.value.messages.map { it.id })
        assertEquals(1, h.api.queries.value.filterIsInstance<MessagesQuery.Before>().size)
        h.viewModel.stop()
    }

    /**
     * The outline's "Load earlier" while the reader sits at the tail: the
     * transcript's demand stays `(following, no more)` and is only
     * republished on a change, so the ViewModel must keep believing the
     * reader follows the tail — otherwise the next rendered tail is never
     * marked as displayed (independent review on #2196).
     */
    @Test
    fun `outline paging at the tail keeps marking the rendered tail as displayed`() = runTest {
        val h = Harness(this, ScriptedTransport(listOf("ok")))
        h.sessionStore.summaries.value = listOf(summary(updatedAt = 500).copy(contentRevision = 4))
        h.api.tailResponses += MessagesResponse(
            listOf(agentMessage("new", 10, 10_000, "new")),
            page("latest", true, nextBeforeAt = 10_000, nextBeforeSeq = 10).copy(readThroughRevision = 3),
        )
        h.api.beforePage = MessagesResponse(
            listOf(agentMessage("older", 9, 9_000, "older")),
            page("before", true, nextBeforeAt = 9_000, nextBeforeSeq = 9),
        )
        h.viewModel.start()
        val loaded = h.viewModel.uiState.first { it.blocks.isNotEmpty() && !it.isSyncingTail && it.readThroughRevision == 3L }
        runCurrent()
        val store = h.messageWindows.open(SESSION_ID)

        // At the tail, the rendered tail is marked as displayed.
        h.viewModel.markDisplayed(loaded.readThroughRevision, loaded.renderedReadState)
        h.lastSeenStore.state.first { it.lastSeen[SESSION_ID] == 3L }

        // The outline loads one page; the reader never moved, so the transcript
        // republishes nothing.
        h.viewModel.loadOlderForOutline()
        val paged = h.viewModel.uiState.first { it.historyVersion == 1L }
        runCurrent()
        h.viewModel.historyLaidOut(paged.historyVersion, madeProgress = true)
        runCurrent()
        advanceTimeBy(5_000)
        runCurrent()
        assertEquals(MessageViewMode.History, store.state.value.viewMode, "the request still enters history mode")
        assertEquals(listOf("older", "new"), store.state.value.messages.map { it.id }, "the live tail stays in the window")

        // The reader is still at the tail: the next rendered tail (revision 4) must still be marked.
        h.viewModel.markDisplayed(4L, paged.renderedReadState)
        runCurrent()
        // The store commits on IO; this wait runs in real time so a lost mark fails fast instead of idling.
        withContext(Dispatchers.Default.limitedParallelism(1)) {
            withTimeout(5_000) { h.lastSeenStore.state.first { it.lastSeen[SESSION_ID] == 4L } }
        }
        h.viewModel.stop()
    }

    /**
     * An outline page asked for while a jump to the latest is in flight is
     * not lost: the pump is held by the jump, and the window's return to tail
     * mode reschedules it once the jump has landed (independent review on #2196).
     */
    @Test
    fun `outline paging asked during a jump to the latest lands once the jump does`() = runTest {
        val h = Harness(this, ScriptedTransport(listOf("ok")))
        h.api.tailResponses += MessagesResponse(
            listOf(agentMessage("new", 10, 10_000, "new")),
            page("latest", true, nextBeforeAt = 10_000, nextBeforeSeq = 10),
        )
        h.api.beforePage = MessagesResponse(
            listOf(agentMessage("older", 9, 9_000, "older")),
            page("before", true, nextBeforeAt = 9_000, nextBeforeSeq = 9),
        )
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() && !it.isSyncingTail }
        runCurrent()
        val store = h.messageWindows.open(SESSION_ID)
        val beforeQueries = { h.api.queries.value.filterIsInstance<MessagesQuery.Before>().size }

        // Scrolled back, then "jump to latest"; the outline asks for a page while the jump is in flight.
        h.viewModel.readingViewportChanged(followsTail = false, needsOlder = false)
        runCurrent()
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        h.viewModel.jumpToLatest()
        assertTrue(h.viewModel.jumpingLatest.value, "the jump is in flight")
        h.viewModel.loadOlderForOutline()

        runCurrent()
        advanceTimeBy(5_000)
        runCurrent()
        assertEquals(false, h.viewModel.jumpingLatest.value)
        assertEquals(1, beforeQueries(), "the page lands once the jump does")
        h.viewModel.historyLaidOut(h.viewModel.uiState.value.historyVersion, madeProgress = true)
        runCurrent()
        advanceTimeBy(5_000)
        runCurrent()
        assertEquals(1, beforeQueries(), "and it is still one page")
        assertEquals(listOf("older", "new"), store.state.value.messages.map { it.id }, "the live tail stays in the window")
        h.viewModel.stop()
    }

    @Test
    fun `return from an overlay keeps history and failed latest sync remains retryable`() = runTest {
        val h = Harness(this, ScriptedTransport(listOf("ok")))
        h.api.tailResponses += MessagesResponse(
            listOf(agentMessage("old", 1, 1000, "old")),
            page("latest", false, nextBeforeAt = 1000, nextBeforeSeq = 1),
        )
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
        h.viewModel.readingViewportChanged(false, false)
        runCurrent()
        val store = h.messageWindows.open(SESSION_ID)
        val retained = store.state.value.messages
        val queries = h.api.queries.value.size
        h.viewModel.stop()
        runCurrent()
        h.viewModel.start()
        runCurrent()
        assertEquals(MessageViewMode.History, store.state.value.viewMode)
        assertEquals(retained, store.state.value.messages)
        assertEquals(queries, h.api.queries.value.size)

        // Seed an explicitly truncated window. Failure must not claim latest.
        val seed = h.messageWindows.open("seed")
        seed.seedFrom(store)
        store.seedFrom(seed)
        store.setViewMode(MessageViewMode.History)
        h.api.tailFailure = true
        h.viewModel.jumpToLatest()
        runCurrent()
        assertEquals(false, h.viewModel.jumpingLatest.value)
        assertEquals(0L, h.viewModel.jumpToken.value)
        assertTrue(store.state.value.requiresLatestReset)
        assertEquals(MessageViewMode.History, store.state.value.viewMode)

        // Cancelling a pending jump cannot leave a permanent spinner or
        // complete a newer screen's navigation when its HTTP response returns.
        h.api.tailFailure = false
        val gate = CompletableDeferred<Unit>()
        h.api.tailGate = gate
        h.viewModel.jumpToLatest()
        runCurrent()
        assertTrue(h.viewModel.jumpingLatest.value)
        h.viewModel.stop()
        h.viewModel.start()
        runCurrent()
        assertEquals(false, h.viewModel.jumpingLatest.value)
        gate.complete(Unit)
        runCurrent()
        assertEquals(0L, h.viewModel.jumpToken.value)
        h.viewModel.stop()
    }

    @Test
    fun `blocks flow from the window store through the pipeline`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.api.tailResponses += MessagesResponse(
            messages = listOf(
                agentMessage("a-1", seq = 1, at = 1000, text = "First answer"),
                agentMessage("a-2", seq = 2, at = 2000, text = "Second answer"),
            ),
            page = page("latest", hasMore = false, nextBeforeAt = 1000, nextBeforeSeq = 1),
        )
        harness.sessionStore.summaries.value = listOf(summary(updatedAt = 2000))

        harness.viewModel.start()
        val state = harness.viewModel.uiState.first { it.blocks.size == 2 }

        assertTrue(state.blocks.all { it is AgentTextBlock })
        assertEquals("Chat session", state.header.title)
        assertEquals(false, state.isInitialLoading)
        assertEquals("/repo/app", state.basePath)
        harness.viewModel.stop()
    }

    @Test
    fun `gap handshake triggers a window resync`() = runTest {
        val transport = GatedTransport()
        val harness = Harness(this, transport)
        harness.api.tailResponses += MessagesResponse(
            messages = listOf(agentMessage("a-1", seq = 1, at = 1000, text = "hello")),
            page = page(
                "latest", hasMore = false,
                nextBeforeAt = 1000, nextBeforeSeq = 1,
                snapshotHeadAt = 1000, snapshotHeadSeq = 1,
            ),
        )

        harness.viewModel.start()
        // Initial sync settles first, so the gap resync is attributable.
        harness.viewModel.uiState.first { it.blocks.isNotEmpty() }
        val callsBefore = harness.api.queries.value.size

        transport.frames.trySend(
            """{"type":"connection-changed","data":{"status":"connected","subscriptionId":"s","resume":"gap"}}"""
        )

        // Gap resync refreshes the open session's detail + session list + window catch-up.
        harness.sessionStore.calls.first { calls ->
            calls.contains("loadDetail:$SESSION_ID") && calls.contains("refresh")
        }
        harness.api.queries.first { it.size > callsBefore }
        harness.viewModel.stop()
    }

    @Test
    fun `loadOlder pages through the before cursor`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.api.tailResponses += MessagesResponse(
            messages = listOf(agentMessage("a-10", seq = 10, at = 10_000, text = "newest")),
            page = page(
                "latest", hasMore = true,
                nextBeforeAt = 10_000, nextBeforeSeq = 10,
                snapshotHeadAt = 10_000, snapshotHeadSeq = 10,
            ),
        )
        harness.api.beforePage = MessagesResponse(
            messages = listOf(agentMessage("a-9", seq = 9, at = 9_000, text = "older")),
            page = page("before", hasMore = false, nextBeforeAt = 9_000, nextBeforeSeq = 9),
        )

        harness.viewModel.start()
        val loaded = harness.viewModel.uiState.first { it.blocks.isNotEmpty() }
        assertTrue(loaded.hasMore)

        harness.viewModel.loadOlder()
        val after = harness.viewModel.uiState.first { it.blocks.size == 2 }

        assertEquals(false, after.hasMore)
        val beforeQuery = harness.api.queries.value.filterIsInstance<MessagesQuery.Before>().single()
        assertEquals(10_000, beforeQuery.beforeAt)
        assertEquals(10, beforeQuery.beforeSeq)
        harness.viewModel.stop()
    }

    @Test
    fun `reads only rendered tail and keeps newer summary output unread`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.sessionStore.summaries.value = listOf(summary(updatedAt = 500).copy(contentRevision = 4))
        harness.api.tailResponses.add(MessagesResponse(
            messages = listOf(agentMessage("a", 1, 100, "answer")),
            page = page("latest", hasMore = false).copy(readThroughRevision = 3),
        ))
        harness.viewModel.start()
        val rendered = harness.viewModel.uiState.first { !it.isSyncingTail && it.readThroughRevision == 3L }
        assertEquals(0, harness.lastSeenStore.lastSeenAt(SESSION_ID))
        harness.viewModel.readingViewportChanged(followsTail = false, needsOlder = false)
        harness.viewModel.markDisplayed(rendered.readThroughRevision, rendered.renderedReadState)
        assertEquals(0, harness.lastSeenStore.lastSeenAt(SESSION_ID))
        harness.viewModel.readingViewportChanged(followsTail = true, needsOlder = false)
        harness.viewModel.setTranscriptVisible(false)
        harness.viewModel.markDisplayed(rendered.readThroughRevision, rendered.renderedReadState)
        assertEquals(0, harness.lastSeenStore.lastSeenAt(SESSION_ID))
        harness.viewModel.setTranscriptVisible(true)
        harness.viewModel.markDisplayed(rendered.readThroughRevision, rendered.renderedReadState)
        harness.lastSeenStore.state.first { it.lastSeen[SESSION_ID] == 3L }
        assertTrue(LastSeenStore.isUnread(harness.sessionStore.summaries.value.single(), harness.lastSeenStore.state.value))
        harness.viewModel.stop()
    }

    /**
     * Review: "Preserve transcript visibility for self-citations" / "Suspend
     * source-chat read tracking while another chat is visible".
     *
     * ChatHost pauses reading before a citation pushes another chat over this
     * one (`beginInspection`), and must NOT pause for a citation to this very
     * session — nothing re-composes the screen then, so a pause would stick.
     * Both halves are decided by [Routes.isSelfCitation]; this pins the VM
     * consequence of each.
     */
    @Test
    fun `a paused transcript stays paused until explicitly resumed and a self citation does not pause it`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.sessionStore.summaries.value = listOf(summary(updatedAt = 500).copy(contentRevision = 4))
        harness.api.tailResponses.add(MessagesResponse(
            messages = listOf(agentMessage("a", 1, 100, "answer")),
            page = page("latest", hasMore = false).copy(readThroughRevision = 3),
        ))
        harness.viewModel.start()
        val rendered = harness.viewModel.uiState.first { !it.isSyncingTail && it.readThroughRevision == 3L }

        // Self-citation: ChatHost takes no pause branch at all, so the
        // rendered tail is still acknowledged (the hub's content revision
        // settles on the rendered one, i.e. nothing newer is pending).
        assertTrue(Routes.isSelfCitation(SESSION_ID, SESSION_ID))
        harness.sessionStore.summaries.value = listOf(summary(updatedAt = 500).copy(contentRevision = 3))
        harness.viewModel.markDisplayed(rendered.readThroughRevision, rendered.renderedReadState)
        harness.lastSeenStore.state.first { it.lastSeen[SESSION_ID] == 3L }
        assertTrue(!LastSeenStore.isUnread(harness.sessionStore.summaries.value.single(), harness.lastSeenStore.state.value))

        // Another session: ChatHost pauses first (the cited chat covers this
        // one). New activity arriving meanwhile must stay UNREAD — which is
        // the review's "activity in A remains unread after following a
        // citation to B".
        assertTrue(!Routes.isSelfCitation(SESSION_ID, "session-b"))
        harness.sessionStore.summaries.value = listOf(summary(updatedAt = 600).copy(contentRevision = 7))
        harness.viewModel.beginInspection()
        harness.viewModel.markDisplayed(7L, rendered.renderedReadState)
        assertEquals(3L, harness.lastSeenStore.lastSeenAt(SESSION_ID))
        assertTrue(LastSeenStore.isUnread(harness.sessionStore.summaries.value.single(), harness.lastSeenStore.state.value))

        // Back: the screen recomposes, visibility and tail-follow resume, and
        // the watermark catches up.
        harness.viewModel.setTranscriptVisible(true)
        harness.viewModel.readingViewportChanged(followsTail = true, needsOlder = false)
        harness.viewModel.markDisplayed(7L, rendered.renderedReadState)
        harness.lastSeenStore.state.first { it.lastSeen[SESSION_ID] == 7L }
        harness.viewModel.stop()
    }

    /** Pipeline smoke over real golden fixtures: wire JSON → visible blocks. */
    @Test
    fun `fixture transcripts render to visible blocks`() = runTest {
        val fixturesDir = File(
            System.getProperty("hapi.fixtures.dir")
                ?: error("hapi.fixtures.dir not set (app/build.gradle.kts testOptions)"),
        )
        val fixtures = listOf(
            "claude-tool-use-result-pair.json" to { blocks: List<app.hapi.protocol.chat.VisibleChatBlock> ->
                blocks.filterIsInstance<ToolCallBlock>().any { it.tool.name == "Bash" }
            },
            "claude-assistant-text.json" to { blocks -> blocks.any { it is AgentTextBlock } },
            "codex-plan-proposal-completed.json" to { blocks ->
                blocks.filterIsInstance<ToolCallBlock>().any {
                    app.hapi.companion.feature.chat.blocks.planProposalMarkdown(it.tool) != null
                }
            },
        )

        for ((name, expectation) in fixtures) {
            val document = HapiJson.parseToJsonElement(File(fixturesDir, "chat/$name").readText()).jsonObject
            val rawMessages = document.getValue("input").jsonObject.getValue("messages") as JsonArray
            var seq = 0L
            val messages = rawMessages.map { raw ->
                // Fixture inputs omit paging fields; stamp a seq so rows are pageable.
                seq += 1
                HapiJson.decodeFromJsonElement(DecryptedMessage.serializer(), raw).copy(seq = seq)
            }

            val harness = Harness(this, ScriptedTransport(listOf("ok")))
            harness.api.tailResponses += MessagesResponse(
                messages = messages,
                page = page(
                    "latest", hasMore = false,
                    nextBeforeAt = messages.first().positionAt, nextBeforeSeq = 1,
                ),
            )

            harness.viewModel.start()
            val state = harness.viewModel.uiState.first { it.blocks.isNotEmpty() }
            assertTrue(expectation(state.blocks), "fixture $name should satisfy its block expectation")
            for (block in state.blocks.filterIsInstance<ToolCallBlock>()) {
                app.hapi.companion.feature.chat.blocks.planProposalMarkdown(block.tool)?.let { plan ->
                    assertTrue(harness.viewModel.markdownCache.cached(plan) != null, "Plans must be prepared before publication")
                }
            }
            harness.viewModel.stop()
        }
    }

    @Test
    fun `cold-open failure auto-retries with 2s 4s 8s backoff, pauses in background, and resets on manual retry`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.api.tailFailure = true

        harness.viewModel.start()
        runCurrent()
        // Initial cold open attempt failed.
        val initialQueries = harness.api.queries.value.size
        assertTrue(initialQueries >= 1)

        // Before 2s: no auto-retry yet.
        advanceTimeBy(1_999L)
        runCurrent()
        assertEquals(initialQueries, harness.api.queries.value.size)

        // At 2s: auto-retry #1 fires.
        advanceTimeBy(1L)
        runCurrent()
        val afterRetry1 = harness.api.queries.value.size
        assertEquals(initialQueries + 1, afterRetry1)

        // At +3.999s: still waiting for 4s backoff.
        advanceTimeBy(3_999L)
        runCurrent()
        assertEquals(afterRetry1, harness.api.queries.value.size)

        // At +4s: auto-retry #2 fires.
        advanceTimeBy(1L)
        runCurrent()
        val afterRetry2 = harness.api.queries.value.size
        assertEquals(afterRetry1 + 1, afterRetry2)

        // Backgrounding pauses the 8s auto-retry even after 60s elapsed.
        harness.lifecycleForeground.value = false
        advanceTimeBy(60_000L)
        runCurrent()
        assertEquals(afterRetry2, harness.api.queries.value.size)

        // Returning to foreground fires the deferred retry, then manual retry resets backoff to 2s.
        harness.lifecycleForeground.value = true
        runCurrent()
        val afterForeground = harness.api.queries.value.size
        assertTrue(afterForeground > afterRetry2)

        // Manual retry executes immediately and resets backoff ladder back to 2s.
        harness.viewModel.retry()
        runCurrent()
        val afterManual = harness.api.queries.value.size
        assertEquals(afterForeground + 1, afterManual)

        // Because backoff reset to 2s, next auto-retry fires at +2s (not 16s).
        harness.api.tailFailure = false
        harness.api.tailResponses += MessagesResponse(
            messages = listOf(agentMessage("a-recovered", seq = 1, at = 1000, text = "Back online")),
            page = page("latest", hasMore = false, nextBeforeAt = 1000, nextBeforeSeq = 1),
        )
        advanceTimeBy(2_000L)
        runCurrent()
        val recovered = harness.viewModel.uiState.first { it.blocks.isNotEmpty() }
        assertTrue(recovered.blocks.isNotEmpty())
        assertEquals(false, recovered.loadFailed)

        harness.viewModel.stop()
    }

    @Test
    fun `localizedWindowWarningRes maps raw English errors to localized string resources`() {
        assertEquals(
            app.hapi.companion.R.string.chat_warning_sync_timeout,
            localizedWindowWarningRes("Request timed out"),
        )
        assertEquals(
            app.hapi.companion.R.string.chat_warning_network_error,
            localizedWindowWarningRes("Software caused connection abort"),
        )
        assertEquals(
            app.hapi.companion.R.string.chat_warning_refresh_tool_failed,
            localizedWindowWarningRes("Failed to refresh a merged tool call"),
        )
        assertEquals(
            app.hapi.companion.R.string.chat_warning_older_load_failed,
            localizedWindowWarningRes("Failed to load older messages"),
        )
        assertEquals(
            app.hapi.companion.R.string.chat_warning_sync_failed,
            localizedWindowWarningRes("Failed to synchronize messages"),
        )
    }

    @Test
    fun `cold-open auto-retry pauses while device is offline and resumes when online`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.api.tailFailure = true

        harness.viewModel.start()
        runCurrent()
        val initialQueries = harness.api.queries.value.size
        assertTrue(initialQueries >= 1)

        // Go offline: no auto-retry must fire even after 60s.
        harness.globalConnectionNotice.value = app.hapi.companion.feature.home.GlobalConnectionNotice.Offline
        advanceTimeBy(60_000L)
        runCurrent()
        assertEquals(initialQueries, harness.api.queries.value.size)

        // Return online: deferred cold-open retry fires promptly.
        harness.globalConnectionNotice.value = null
        runCurrent()
        assertEquals(initialQueries + 1, harness.api.queries.value.size)

        harness.viewModel.stop()
    }
}
