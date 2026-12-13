package app.hapi.companion.feature.chat

import app.hapi.companion.feature.chat.composer.AGENT_QUOTA_REFRESH_MS
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.feature.settings.ChatPrefs
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.InMemoryChatPrefs
import app.hapi.companion.testing.JvmClock
import app.hapi.companion.feature.settings.SessionHeaderMetadata
import app.hapi.data.api.ChatSessionApi
import app.hapi.data.api.MessagesQuery
import app.hapi.data.sse.SseEngine
import app.hapi.data.sse.SseRawEvent
import app.hapi.data.sse.SseTransport
import app.hapi.data.sse.TransportEvent
import app.hapi.data.store.BotApi
import app.hapi.data.store.BotListState
import app.hapi.data.store.BotStore
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.window.MessageViewMode
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.SessionDetailStore
import app.hapi.data.store.StoreSyncTargets
import app.hapi.data.send.SendOutbox
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.AgentQuotaAccount
import app.hapi.protocol.wire.AgentQuotaBucket
import app.hapi.protocol.wire.AgentStateRequest
import app.hapi.protocol.wire.BotDeletedResponse
import app.hapi.protocol.wire.BotItemCommentRequest
import app.hapi.protocol.wire.BotItemEventsResponse
import app.hapi.protocol.wire.BotItemListResponse
import app.hapi.protocol.wire.BotListResponse
import app.hapi.protocol.wire.BotResponse
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BotWorkersResponse
import app.hapi.protocol.wire.CreateBotItemRequest
import app.hapi.protocol.wire.CreateBotRequest
import app.hapi.protocol.wire.MachineAgentQuotasResponse
import app.hapi.protocol.wire.NeedsYouResponse
import app.hapi.protocol.wire.UpdateBotItemRequest
import app.hapi.protocol.wire.UpdateBotRequest
import app.hapi.protocol.wire.CancelMessageResponse
import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.RetryIndeterminateMessageResponse
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.SteerQueuedMessageResponse
import app.hapi.protocol.wire.DeliverQueuedMessageNowResponse
import app.hapi.protocol.wire.ForceStopOutcome
import app.hapi.protocol.wire.ForceStopRequest
import app.hapi.protocol.wire.ForceStopResponse
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.WorktreeMetadata
import app.hapi.protocol.wire.ZcodeModelsResponse
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.assertFalse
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
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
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
    var archiveFailure: Exception? = null
    override suspend fun archiveSession(sessionId: String) {
        record("archive")
        archiveFailure?.let { throw it }
    }
    var renameFailure: Exception? = null
    override suspend fun renameSession(sessionId: String, name: String) = renameSession(sessionId, name, null)

    /** (name, titleLocked) per rename — a null name is the dialog's cleared field. */
    val renames = mutableListOf<String>()
    override suspend fun renameSession(sessionId: String, name: String?, titleLocked: Boolean?) {
        record("rename")
        renames += "$name:$titleLocked"
        renameFailure?.let { throw it }
    }

    val locks = mutableListOf<Boolean>()
    override suspend fun setSessionTitleLock(sessionId: String, titleLocked: Boolean) {
        record("lock")
        locks += titleLocked
    }

    var clearStaleFailure: Exception? = null
    val clearedJobs = mutableListOf<app.hapi.protocol.wire.AttachedJob>()
    override suspend fun clearStaleSessionJob(sessionId: String, job: app.hapi.protocol.wire.AttachedJob) {
        record("clear-stale")
        clearedJobs += job
        clearStaleFailure?.let { throw it }
    }

    var deleteFailure: Exception? = null
    /** (sessionId, clearAttachedJobs) per delete — what the call layer asked of the store. */
    val deleteFlags = MutableStateFlow<List<Pair<String, Boolean>>>(emptyList())
    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {
        record("delete")
        deleteFlags.value = deleteFlags.value + (sessionId to clearAttachedJobs)
        deleteFailure?.let { throw it }
    }
    override suspend fun reopenSession(sessionId: String): app.hapi.protocol.wire.ReopenSessionResponse {
        record("reopen")
        return app.hapi.protocol.wire.ReopenSessionResponse(sessionId = sessionId, resumed = true)
    }

    override suspend fun updateSessionSummary(sessionId: String, text: String) = updateSessionSummary(sessionId, text, null)

    /** (text, titleLocked) per summary save. */
    val summarySaves = mutableListOf<String>()
    override suspend fun updateSessionSummary(sessionId: String, text: String, titleLocked: Boolean?) {
        record("summary")
        summarySaves += "$text:$titleLocked"
    }
    override suspend fun suggestSessionTitle(sessionId: String): String = "Suggested title"
    override suspend fun titleSuggestionAvailable(): Boolean = true
}

internal class FakeMachineStore : MachineListStore {
    val backing = MutableStateFlow<List<Machine>>(emptyList())
    override val machines: StateFlow<List<Machine>> = backing
    /** The machine-name cache the store would keep (web `hapi-machine-labels`). */
    val labelCache = MutableStateFlow<Map<String, String>>(emptyMap())
    override val machineLabels: StateFlow<Map<String, String>> = labelCache
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}

/** Scripted `/api/bots` surface for the bot-home-chat linkage (`deleteBot` is the archive). */
internal class FakeChatBotApi : BotApi {
    var listed: List<BotSummary> = emptyList()
    val archivedIds = MutableStateFlow<List<String>>(emptyList())
    var archiveFailure: Exception? = null

    override suspend fun listBots(): BotListResponse = BotListResponse(listed)
    override suspend fun archiveBot(botId: String): BotDeletedResponse {
        archiveFailure?.let { throw it }
        archivedIds.value = archivedIds.value + botId
        // A hub that answers the list as it stands: an archived bot is gone from it.
        listed = listed.filterNot { it.id == botId }
        return BotDeletedResponse(ok = true)
    }
    override suspend fun createBot(request: CreateBotRequest): BotResponse = error("not scripted")
    override suspend fun getBot(botId: String): BotResponse = error("not scripted")
    override suspend fun updateBot(botId: String, request: UpdateBotRequest): BotResponse = error("not scripted")
    override suspend fun listBotItems(botId: String): BotItemListResponse = error("not scripted")
    override suspend fun createBotItem(botId: String, request: CreateBotItemRequest) = error("not scripted")
    override suspend fun updateBotItem(botId: String, itemId: String, request: UpdateBotItemRequest) = error("not scripted")
    override suspend fun commentBotItem(botId: String, itemId: String, request: BotItemCommentRequest) = error("not scripted")
    override suspend fun listBotItemEvents(botId: String, itemId: String): BotItemEventsResponse = error("not scripted")
    override suspend fun getBotNeedsYou(botId: String): NeedsYouResponse = error("not scripted")
    override suspend fun listBotWorkers(botId: String): BotWorkersResponse = error("not scripted")
}

internal fun chatHomeBot(
    id: String = "b1",
    name: String = "Release manager",
    homeChatSessionId: String? = SESSION_ID,
    state: String = "active",
): BotSummary = BotSummary(
    id = id,
    name = name,
    machineId = "m1",
    homeDir = "~/.hapi/bots/release-manager",
    agent = "claude",
    homeChatSessionId = homeChatSessionId,
    state = state,
)

/** Scripted [ChatSessionApi]: `latest`/`after` serve [tailResponses] in order, `before` serves [beforePage]. */
internal open class FakeMessagesApi : ChatSessionApi {
    val queries = MutableStateFlow<List<MessagesQuery>>(emptyList())
    val tailResponses = ArrayDeque<MessagesResponse>()
    var beforePage: MessagesResponse? = null
    var tailFailure = false
    var tailGate: CompletableDeferred<Unit>? = null
    var beforeGate: CompletableDeferred<Unit>? = null

    /**
     * Un-parks everything this fake is holding (see `Harness.close`): a request or an ask a
     * test gated and did not let go of is finished, not left waiting past its verdict. The
     * fakes that gate a surface of their own override this and call it too.
     */
    open fun releaseGates() {
        tailGate?.complete(Unit)
        beforeGate?.complete(Unit)
    }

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
            is MessagesQuery.Latest,
            is MessagesQuery.Manifest,
            is MessagesQuery.ByIds -> tailResponses.removeFirstOrNull() ?: emptyLatest(direction = "latest")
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
    override suspend fun deliverQueuedMessageNow(sessionId: String, messageId: String): DeliverQueuedMessageNowResponse =
        DeliverQueuedMessageNowResponse(status = "delivered", localId = messageId)
    override suspend fun abortSession(sessionId: String) {}
    override suspend fun forceStopSession(sessionId: String, request: ForceStopRequest): ForceStopResponse =
        ForceStopResponse(outcome = ForceStopOutcome.KILLED)
    override suspend fun clearConversation(sessionId: String): ResumeSessionResponse = error("Unexpected clear")
    override suspend fun implementCodexPlan(sessionId: String, planId: String) = error("Unexpected plan implementation")
    override suspend fun getFeatures(): app.hapi.protocol.wire.FeaturesResponse =
        app.hapi.protocol.wire.FeaturesResponse()
    override suspend fun getPublicHubSettings(): app.hapi.protocol.wire.HubSettingsResponse =
        app.hapi.protocol.wire.HubSettingsResponse()
    override suspend fun setSessionTranslateInput(sessionId: String, enabled: Boolean) {}

    override suspend fun resumeSession(sessionId: String, permissionMode: String?): ResumeSessionResponse =
        ResumeSessionResponse(sessionId = sessionId)
    override suspend fun getCursorChatStoreStatus(sessionId: String): app.hapi.protocol.wire.CursorChatStoreStatus =
        error("cursor chat-store probe not scripted")

    override suspend fun forkPreview(
        sessionId: String,
        intent: String,
        messageLocalId: String?,
    ): app.hapi.protocol.wire.ForkPreviewResponse = throw app.hapi.data.api.ApiError(404)

    override suspend fun forkConversation(
        sessionId: String,
        messageLocalId: String?,
        latestCompleted: Boolean?,
        boundary: app.hapi.protocol.wire.ForkBoundary?,
    ): app.hapi.protocol.wire.ForkConversationResponse = error("Unexpected fork")

    override suspend fun rewindConversation(
        sessionId: String,
        messageLocalId: String,
        boundary: app.hapi.protocol.wire.ForkBoundary?,
    ): app.hapi.protocol.wire.RewindConversationResponse = error("Unexpected rewind")

    override suspend fun approvePermission(sessionId: String, requestId: String, options: ApprovePermissionRequest) {}
    override suspend fun denyPermission(sessionId: String, requestId: String, decision: String?) {}
    override suspend fun setPermissionMode(sessionId: String, mode: String) {}
    override suspend fun setModel(sessionId: String, model: String?) {}
    override suspend fun setEffort(sessionId: String, effort: String?) {}
    override suspend fun setModelReasoningEffort(sessionId: String, modelReasoningEffort: String?) {}
    override suspend fun setServiceTier(sessionId: String, serviceTier: String?) {}
    override suspend fun getSessionCodexModels(sessionId: String): CodexModelsResponse =
        CodexModelsResponse(success = false, error = "not scripted")
    override suspend fun getMachineCodexModels(machineId: String): CodexModelsResponse =
        CodexModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionOpencodeReasoningEffortOptions(sessionId: String): app.hapi.protocol.wire.OpencodeReasoningEffortResponse =
        app.hapi.protocol.wire.OpencodeReasoningEffortResponse(success = false, error = "not scripted")
    override suspend fun getSessionGrokReasoningEffortOptions(sessionId: String): app.hapi.protocol.wire.GrokReasoningEffortResponse =
        app.hapi.protocol.wire.GrokReasoningEffortResponse(success = false, error = "not scripted")
    override suspend fun getSessionPiModels(sessionId: String): app.hapi.protocol.wire.PiModelsResponse =
        app.hapi.protocol.wire.PiModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionDshModels(sessionId: String): app.hapi.protocol.wire.DshModelsResponse =
        app.hapi.protocol.wire.DshModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionHermesModels(sessionId: String): app.hapi.protocol.wire.HermesModelsResponse =
        app.hapi.protocol.wire.HermesModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionZcodeModels(sessionId: String): app.hapi.protocol.wire.ZcodeModelsResponse =
        app.hapi.protocol.wire.ZcodeModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionCursorModels(sessionId: String): app.hapi.protocol.wire.CursorModelsResponse =
        app.hapi.protocol.wire.CursorModelsResponse(success = false, error = "not scripted")
    override suspend fun getMachineCursorModels(machineId: String): app.hapi.protocol.wire.CursorModelsResponse =
        app.hapi.protocol.wire.CursorModelsResponse(success = false, error = "not scripted")
    override suspend fun getSlashCommands(sessionId: String): app.hapi.protocol.wire.SlashCommandsResponse =
        app.hapi.protocol.wire.SlashCommandsResponse(success = false, error = "not scripted")

    /** Scripted skills list; `null` skills ⇒ RPC-shaped failure. */
    var skillsResult: app.hapi.protocol.wire.SkillsResponse =
        app.hapi.protocol.wire.SkillsResponse(success = false, error = "not scripted")
    val skillsCalls = MutableStateFlow(0)
    override suspend fun getSkills(sessionId: String): app.hapi.protocol.wire.SkillsResponse {
        skillsCalls.value += 1
        return skillsResult
    }
    override suspend fun searchSessionFiles(
        sessionId: String,
        query: String,
        limit: Int?,
    ): app.hapi.protocol.wire.FileSearchResponse =
        app.hapi.protocol.wire.FileSearchResponse(success = false, error = "not scripted")
    val fullMessages = mutableMapOf<String, app.hapi.protocol.wire.DecryptedMessage>()
    val requestedFullMessageIds = MutableStateFlow<List<String>>(emptyList())
    override suspend fun getMessage(
        sessionId: String,
        messageId: String,
    ): app.hapi.protocol.wire.SingleMessageResponse? {
        requestedFullMessageIds.value = requestedFullMessageIds.value + messageId
        return fullMessages[messageId]?.let { app.hapi.protocol.wire.SingleMessageResponse(it) }
    }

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
    nextAfterAt: Long? = null,
    nextAfterSeq: Long? = null,
): MessagesPage = MessagesPage(
    direction = direction,
    limit = 200,
    epoch = 4,
    reset = false,
    nextBeforeAt = nextBeforeAt,
    nextBeforeSeq = nextBeforeSeq,
    nextAfterAt = nextAfterAt,
    nextAfterSeq = nextAfterSeq,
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
    private val testScope: TestScope,
    transport: SseTransport,
    val api: FakeMessagesApi = FakeMessagesApi(),
    val scope: CoroutineScope = testScope.backgroundScope,
    uiDispatcher: CoroutineDispatcher = StandardTestDispatcher(testScope.testScheduler),
    pipelineDispatcher: CoroutineDispatcher = StandardTestDispatcher(testScope.testScheduler),
    /**
     * The chat posts its requests here (production: `Dispatchers.IO`, so a request out
     * outlives the screen that made it). On the test scheduler the POST is a step of the
     * same timeline as everything else the test awaits: a scripted answer lands before any
     * of the send path's own timers — the 10 s send watchdog, the ordering grace — can run
     * ahead of it and cancel the request the test is characterizing. On a real dispatcher
     * the scheduler runs those timers while a POST is merely on its way on another thread,
     * and a loaded CI runner loses that race: the row is failed by the watchdog, the state
     * the test waits for never comes, and `runTest` ends in
     * `UncompletedCoroutinesError` ("the test body did not run to completion") a minute later.
     */
    wireDispatcher: CoroutineDispatcher = StandardTestDispatcher(testScope.testScheduler),
    headerMetadata: Flow<SessionHeaderMetadata> = flowOf(SessionHeaderMetadata()),
    chatPrefs: ChatPrefs? = null,
    agentQuotas: (suspend (machineId: String) -> MachineAgentQuotasResponse)? = null,
    val lifecycleForeground: MutableStateFlow<Boolean> = MutableStateFlow(true),
    initialTarget: ChatOpenTarget? = null,
    botApi: FakeChatBotApi? = null,
    /** The hub's persistent send outbox; null ⇒ nothing is carried across restarts. */
    val sendOutbox: SendOutbox? = null,
    /** The wall clock the model reads (tests of the outbox's replay age inject theirs). */
    now: () -> Long = System::currentTimeMillis,
    /** The local id maker; the outbox tests want deterministic ids. */
    localIdGenerator: () -> String = { "local-${java.util.UUID.randomUUID()}" },
) {
    val sessionStore = FakeSessionStore().apply { detailToLoad = detailSession() }
    val machineStore = FakeMachineStore()
    val lastSeenStore = LastSeenStore(scope)
    val messageWindows = MessageWindowStores(api = api, scope = scope)
    val engine = SseEngine(
        baseUrl = "http://hub.test",
        transport = transport,
        tokenProvider = { "jwt" },
        scope = scope, nowMs = JvmClock.monotonicMs,
    )
    val botStore: BotStore? = botApi?.let { BotStore(it, scope, coalesceDelayMs = 0L) }
    val viewModel = ChatViewModel(
        sessionId = SESSION_ID,
        api = api,
        sessionStore = sessionStore,
        machineStore = machineStore,
        lastSeenStore = lastSeenStore,
        messageWindows = messageWindows,
        sseEngine = engine,
        syncTargets = StoreSyncTargets(sessionStore, FakeMachineStore(), scope, messageWindows),
        scope = scope,
        pipelineDispatcher = pipelineDispatcher,
        wireDispatcher = wireDispatcher,
        uiDispatcher = uiDispatcher,
        headerMetadata = headerMetadata,
        lifecycleForeground = lifecycleForeground,
        chatPrefs = chatPrefs,
        agentQuotas = agentQuotas,
        initialTarget = initialTarget,
        botStore = botStore,
        sendOutbox = sendOutbox,
        now = now,
        localIdGenerator = localIdGenerator,
    )

    /** Loads the scripted list, which need not contain a bot that owns this session. */
    suspend fun botsLoaded(): List<BotSummary> {
        val store = checkNotNull(botStore)
        store.refresh()
        return assertIs<BotListState.Loaded>(store.bots.value).bots
    }

    /** Collectors and probes a test started on this harness, ended with it (see [own]). */
    private val owned = ArrayList<Job>()

    /** Brings a job this test started under [close]'s care, and hands it back. */
    fun <T : Job> own(job: T): T {
        owned += job
        return job
    }

    /**
     * Ends the chat and settles everything it left running, so that no coroutine of this
     * test is still on the test scheduler (or parked on a scripted gate) when the scope is
     * torn down:
     *
     *  - the gates a fake answers through are released: a request or an ask still held is
     *    finished rather than left waiting for a test that has already given its verdict —
     *    a POST is posted through a `SupervisorJob` of the chat's own, which `runTest`
     *    cancels nothing of, so one left parked outlives the test;
     *  - [viewModel.stop] runs (the screen goes, and says so);
     *  - the scheduler is drained: what `stop` scheduled — the hand-offs, the exit flush,
     *    the wire's last turns — runs now, while the test's fakes are still here to answer;
     *  - the collectors this harness was given are cancelled, and nothing of them is left
     *    to the next test.
     *
     * A test that ends with [close] passes or fails on its own choreography, not on what
     * the teardown happened to interleave.
     */
    fun close() {
        api.releaseGates()
        viewModel.stop()
        testScope.advanceUntilIdle()
        owned.forEach { it.cancel() }
        testScope.advanceUntilIdle()
    }
}

// ------------------------------------------------------------------ tests --

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class ChatViewModelTest {
    @Test
    fun `the voice context snapshot carries the messages, the pending requests and the agent label`() = runTest {
        val api = FakeMessagesApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api)
        api.tailResponses += MessagesResponse(
            listOf(agentMessage("m1", 1, 1_000, "First"), agentMessage("m2", 2, 2_000, "Second")),
            page("tail", false),
        )
        h.sessionStore.detailToLoad = detailSession().copy(
            metadata = SessionMetadata(path = "/data/github/hapi", host = "box", flavor = "claude"),
            agentState = AgentState(requests = mapOf("req_bash" to AgentStateRequest(tool = "Bash"))),
            thinking = true,
        )
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()

        val context = h.viewModel.voiceContextSnapshot()
        // Web `registerVoiceHooksStore` + `getAgentLabel` + the `agentState.requests` the
        // permission tool resolves its decision against.
        assertEquals(SESSION_ID, context.session.id)
        assertEquals("/data/github/hapi", context.session.projectPath)
        assertEquals("Claude", context.session.agentLabel)
        assertNull(context.session.title, "no name and no summary: the header prints no title line")
        assertEquals(listOf("m1", "m2"), context.messages.map { it.id })
        assertEquals(listOf("req_bash"), context.pendingRequests.map { it.requestId })
        assertEquals("Bash", context.pendingRequests.single().toolName)
        assertTrue(context.thinking)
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
    fun `an offline machine keeps its cached name in the chat header`() = runTest {
        val gates = MutableStateFlow(SessionHeaderMetadata(project = false))
        val h = Harness(this, ScriptedTransport(listOf("ok")), headerMetadata = gates)
        h.sessionStore.detailToLoad = detailSession().copy(
            metadata = SessionMetadata(path = "/data/github/hapi", host = "box", flavor = "claude", machineId = "machine-1"),
        )
        // The hub lists online runners only, so the row is gone — the cache is
        // what still names it (web `useMachineLabels`), not an id prefix.
        h.machineStore.backing.value = emptyList()
        h.machineStore.labelCache.value = mapOf("machine-1" to "Beef box")
        h.viewModel.start()

        val machine = h.viewModel.uiState.first { it.header.secondary?.kind == HeaderSecondary.Kind.MACHINE }
        assertEquals("Beef box", machine.header.secondary?.value)

        // A live row still wins over its stale cached name.
        h.machineStore.backing.value = listOf(
            Machine(
                id = "machine-1",
                namespace = "default",
                seq = 1,
                createdAt = 1,
                updatedAt = 1,
                active = true,
                activeAt = 1,
                metadata = MachineMetadata(host = "box", platform = "linux", happyCliVersion = "1.0.0", displayName = "Renamed box"),
                metadataVersion = 1,
                runnerState = null,
                runnerStateVersion = 1,
            ),
        )
        val renamed = h.viewModel.uiState.first { it.header.secondary?.value == "Renamed box" }
        assertEquals(HeaderSecondary.Kind.MACHINE, renamed.header.secondary?.kind)

        h.viewModel.stop()
    }

    @Test
    fun `header metadata switches pick the chat header's one item`() = runTest {
        val gates = MutableStateFlow(SessionHeaderMetadata())
        val h = Harness(this, ScriptedTransport(listOf("ok")), headerMetadata = gates)
        h.sessionStore.detailToLoad = detailSession().copy(
            metadata = SessionMetadata(
                path = "/data/github/hapi",
                host = "box",
                flavor = "claude",
                machineId = "machine-1",
                worktree = WorktreeMetadata(
                    basePath = "/data/github/hapi",
                    branch = "fix/insets",
                    name = "231",
                ),
            ),
        )
        h.machineStore.backing.value = listOf(
            Machine(
                id = "machine-1",
                namespace = "default",
                seq = 1,
                createdAt = 1,
                updatedAt = 1,
                active = true,
                activeAt = 1,
                metadata = MachineMetadata(host = "box", platform = "linux", happyCliVersion = "1.0.0", displayName = "Beef box"),
                metadataVersion = 1,
                runnerState = null,
                runnerStateVersion = 1,
            ),
        )
        h.viewModel.start()

        // The web's phone header: the agent, then the one item that comes first
        // in its order — the project before the machine.
        val initial = h.viewModel.uiState.first { it.header.secondary != null }
        assertEquals("claude", initial.header.agentLabel)
        assertEquals(HeaderSecondary.Kind.PROJECT, initial.header.secondary?.kind)
        assertEquals("github/hapi", initial.header.secondary?.value)
        assertTrue(initial.header.showLabels)

        // Project off: the machine comes next.
        gates.value = SessionHeaderMetadata(project = false)
        val machine = h.viewModel.uiState.first { it.header.secondary?.kind == HeaderSecondary.Kind.MACHINE }
        assertEquals("Beef box", machine.header.secondary?.value)

        // Machine off too: the active time.
        gates.value = SessionHeaderMetadata(project = false, machine = false)
        h.viewModel.uiState.first { it.header.secondary?.kind == HeaderSecondary.Kind.LAST_ACTIVE }

        // Every switch off: no agent, no second item.
        gates.value = SessionHeaderMetadata(
            showLabels = false, agent = false, project = false, machine = false, lastActive = false, model = false,
            reasoning = false, fastMode = false, createdAt = false, updatedAt = false, worktree = false,
        )
        val none = h.viewModel.uiState.first { it.header.agentLabel == null && it.header.secondary == null }
        assertFalse(none.header.showLabels)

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
            val markdownSources = state.blocks.mapNotNull { block ->
                when (block) {
                    is AgentTextBlock -> block.text
                    is ToolCallBlock -> app.hapi.companion.feature.chat.blocks.planProposalMarkdown(block.tool)
                    else -> null
                }
            }
            for (source in markdownSources) {
                assertNull(harness.viewModel.markdownCache.cached(source), "Publication must not prepare Markdown: $name")
            }
            harness.viewModel.stop()
        }
    }

    /**
     * The concise view in the pipeline (web `filterConciseChatBlocks` before
     * `buildVisibleChatBlocks`): a round keeps the user's message and the
     * reply; the narration before the tool call, the tool call and its result
     * go. Turned off, the work is back — the stored blocks were not touched.
     */
    @Test
    fun `concise view keeps a round's message and reply, and turns off again`() = runTest {
        val fixturesDir = File(
            System.getProperty("hapi.fixtures.dir")
                ?: error("hapi.fixtures.dir not set (app/build.gradle.kts testOptions)"),
        )
        val document = HapiJson.parseToJsonElement(File(fixturesDir, "chat/claude-tool-use-result-pair.json").readText()).jsonObject
        val rawMessages = document.getValue("input").jsonObject.getValue("messages") as JsonArray
        var seq = 0L
        val messages = rawMessages.map { raw ->
            seq += 1
            HapiJson.decodeFromJsonElement(DecryptedMessage.serializer(), raw).copy(seq = seq)
        }
        val harness = Harness(this, ScriptedTransport(listOf("ok")), chatPrefs = InMemoryChatPrefs(ChatSettings(conciseView = true)))
        harness.api.tailResponses += MessagesResponse(
            messages = messages,
            page = page("latest", hasMore = false, nextBeforeAt = messages.first().positionAt, nextBeforeSeq = 1),
        )

        harness.viewModel.start()
        harness.viewModel.uiState.first { it.blocks.size == 2 && !it.isInitialLoading }
        fun said() = harness.viewModel.uiState.value.blocks.map { block -> when (block) {
            is UserTextBlock -> block.text
            is AgentTextBlock -> block.text
            else -> block.javaClass.simpleName
        } }
        assertEquals(listOf("Run the unit tests.", "All 420 tests pass."), said())
        assertTrue(harness.viewModel.uiState.value.blocks.none { it is ToolCallBlock })

        harness.viewModel.setConciseView(false)
        val full = harness.viewModel.uiState.first { it.blocks.any { it is ToolCallBlock } }
        // The tool call is back, and with it the narration that preceded it.
        assertTrue(full.blocks.size > 2)
        assertEquals("Run the unit tests.", (full.blocks.first() as UserTextBlock).text)
        assertEquals("All 420 tests pass.", (full.blocks.last() as AgentTextBlock).text)
        harness.viewModel.stop()
    }
    /**
     * The goal-mode banner in the pipeline (web `useGoalModeTransitionBanner`): opening a conversation that has no
     * goal says nothing; the goal set under it → entered; cleared under it → exited; gone by itself five seconds
     * after. The goals are the two fixtures', the later syncs are the gap handshake's.
     */
    @Test
    fun `the goal-mode banner comes and goes as the session's goal changes under the open conversation`() = runTest {
        val fixturesDir = File(
            System.getProperty("hapi.fixtures.dir")
                ?: error("hapi.fixtures.dir not set (app/build.gradle.kts testOptions)"),
        )
        fun wire(name: String): List<DecryptedMessage> {
            val document = HapiJson.parseToJsonElement(File(fixturesDir, "chat/$name.json").readText()).jsonObject
            val rawMessages = document.getValue("input").jsonObject.getValue("messages") as JsonArray
            return rawMessages.map { HapiJson.decodeFromJsonElement(DecryptedMessage.serializer(), it.jsonObject) }
        }
        val (ask, goalSet) = wire("codex-thread-goal-updated")
        // The cleared event is the other fixture's, made a moment older than nothing: it comes after the goal was set.
        val goalCleared = wire("codex-thread-goal-cleared").last().copy(createdAt = goalSet.createdAt + 1000)
        val first = listOf(ask.copy(seq = 1))
        val withGoal = listOf(ask.copy(seq = 1), goalSet.copy(seq = 2))
        val cleared = withGoal + goalCleared.copy(seq = 3)
        fun response(messages: List<DecryptedMessage>, seq: Long) = MessagesResponse(
            messages = messages,
            page = page(
                "latest", hasMore = false,
                nextBeforeAt = messages.first().positionAt, nextBeforeSeq = 1,
                snapshotHeadAt = messages.last().positionAt, snapshotHeadSeq = seq,
            ),
        )
        val transport = GatedTransport()
        val harness = Harness(this, transport)
        harness.api.tailResponses += response(first, 1)
        harness.viewModel.start()
        harness.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
        assertNull(harness.viewModel.goalBanner.value, "opening a conversation without a goal says nothing")

        fun syncAgain() = transport.frames.trySend(
            """{"type":"connection-changed","data":{"status":"connected","subscriptionId":"s","resume":"gap"}}"""
        )
        harness.api.tailResponses += response(withGoal, 2)
        val queriesSeen = harness.api.queries.value.size + 1
        syncAgain()
        assertEquals(GoalBanner(GoalBannerKind.ENTERED, "Ship the pagination fix"), harness.viewModel.goalBanner.first { it != null })
        harness.viewModel.uiState.first { it.sessionStatus?.goal != null }

        // The goal event falls out of the tail window (it trims its oldest messages): not a goal that was cleared — no banner.
        harness.viewModel.dismissGoalBanner()
        harness.api.tailResponses += response(first, 3)
        syncAgain()
        val queriesSeen2 = harness.api.queries.value.size + 1
        harness.api.queries.first { it.size > queriesSeen2 }
        advanceTimeBy(500)
        runCurrent()
        assertEquals(listOf("msg-user-541"), harness.messageWindows.open(SESSION_ID).state.value.messages.map { it.id }, "the goal event did leave the window")
        assertNull(harness.viewModel.goalBanner.value, "a goal that merely left the window says nothing")

        harness.api.tailResponses += response(cleared, 4)
        syncAgain()
        assertEquals(GoalBanner(GoalBannerKind.EXITED, "Ship the pagination fix"), harness.viewModel.goalBanner.first { it?.kind == GoalBannerKind.EXITED })
        advanceTimeBy(GOAL_BANNER_AUTO_DISMISS_MS + 1)
        runCurrent()
        assertNull(harness.viewModel.goalBanner.value, "the banner goes by itself")
        harness.viewModel.stop()
    }

    /**
     * The questions the agent asked without waiting for them (web the `AsyncQuestionsPanel`'s list) come to the page from the
     * detail's live requests — those and only those, oldest first — and go as they are answered. A session whose detail
     * is not in yet lists none, whatever its list summary counts.
     */
    @Test
    fun `the header carries the agent's non-blocking questions from the live requests, and only those`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.api.tailResponses += MessagesResponse(
            listOf(agentMessage("latest", 10, 10_000, "latest")),
            page("latest", true, nextBeforeAt = 10_000, nextBeforeSeq = 10),
        )
        fun request(arguments: String, createdAt: Long) =
            AgentStateRequest(tool = "request_user_input", arguments = HapiJson.parseToJsonElement(arguments), createdAt = createdAt)
        val async = """{"isBlocking":false,"questions":[{"id":"q","question":"Which?"}]}"""
        val blocking = """{"questions":[{"id":"q","question":"Which?"}]}"""

        harness.viewModel.start()
        val before = harness.viewModel.uiState.first { it.blocks.isNotEmpty() && !it.isInitialLoading }
        assertTrue(before.header.asyncQuestions.isEmpty(), "no request, no question listed")

        harness.sessionStore.setDetail(
            detailSession().copy(
                agentState = AgentState(
                    requests = linkedMapOf(
                        "req-name" to request(async, 20),
                        "req-blocking" to request(blocking, 5),
                        "req-theme" to request(async, 10),
                    ),
                ),
            ),
        )
        val listed = harness.viewModel.uiState.first { it.header.asyncQuestions.size == 2 }
        assertEquals(listOf("req-theme", "req-name"), listed.header.asyncQuestions.map { it.id })
        assertEquals(3, listed.header.pendingRequestsCount, "the line over the composer counts all three, as before")
        assertEquals("Which?", asyncQuestions(linkedMapOf("x" to request(async, 1))).single().let { question ->
            app.hapi.companion.feature.chat.permissions.parseRequestUserInputQuestions(question.request.arguments).single().question
        })

        // Answered on another screen: the agent state no longer carries it.
        harness.sessionStore.setDetail(
            detailSession().copy(agentState = AgentState(requests = linkedMapOf("req-blocking" to request(blocking, 5)))),
        )
        val after = harness.viewModel.uiState.first { it.header.asyncQuestions.isEmpty() }
        assertEquals(1, after.header.pendingRequestsCount)
        harness.viewModel.stop()
    }

    /**
     * The quota chip's numbers (web `AgentQuotaStatus`): asked of the session's machine every two minutes while the conversation is
     * open, and of no machine once it is closed; a first answer that fails shows nothing, one that fails later keeps the numbers.
     */
    @Test
    fun `the quota chip's numbers are asked of the session's machine every two minutes, and stay when a later answer fails`() = runTest {
        var fail = true
        var asked = 0
        val response = MachineAgentQuotasResponse(
            accounts = listOf(
                AgentQuotaAccount(
                    agent = "codex", available = true, status = "ok",
                    buckets = listOf(
                        AgentQuotaBucket("5h window", 58.0, 42.0, 10_000, id = "a", window = "5h"),
                        AgentQuotaBucket("Weekly (7d)", 36.6, 63.4, 90_000, id = "b", window = "weekly"),
                    ),
                ),
            ),
            fetchedAt = 1,
        )
        val harness = Harness(
            this, ScriptedTransport(listOf("ok")),
            agentQuotas = { machineId ->
                asked += 1
                check(machineId == "machine-1") { "asked of $machineId" }
                if (fail) throw RuntimeException("offline") else response
            },
        )
        harness.sessionStore.detailToLoad = detailSession().copy(
            metadata = SessionMetadata(path = "/repo/app", host = "ref-local", flavor = "codex", machineId = "machine-1"),
        )
        harness.api.tailResponses += MessagesResponse(
            listOf(agentMessage("latest", 10, 10_000, "latest")),
            page("latest", true, nextBeforeAt = 10_000, nextBeforeSeq = 10),
        )
        harness.viewModel.start()
        harness.viewModel.uiState.first { it.blocks.isNotEmpty() }
        runCurrent()
        assertEquals(1, asked)
        assertNull(harness.viewModel.agentQuotaBuckets.value, "a first answer that fails shows nothing")

        fail = false
        advanceTimeBy(AGENT_QUOTA_REFRESH_MS)
        runCurrent()
        assertEquals(2, asked)
        assertEquals(listOf("a", "b"), harness.viewModel.agentQuotaBuckets.value?.map { it.id })

        fail = true
        advanceTimeBy(AGENT_QUOTA_REFRESH_MS)
        runCurrent()
        assertEquals(3, asked)
        assertEquals(listOf("a", "b"), harness.viewModel.agentQuotaBuckets.value?.map { it.id }, "a later answer that fails keeps the numbers")

        harness.viewModel.stop()
        advanceTimeBy(AGENT_QUOTA_REFRESH_MS * 2)
        runCurrent()
        assertEquals(3, asked, "nothing is asked once the conversation is closed")
    }

    @Test
    fun `OPT-27 cold-open failure auto-retries with 2s 4s 8s backoff, pauses in background, and resets on manual retry`() = runTest {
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

        // Returning to foreground fires the deferred retry, then manual retry resets backoff to 2s!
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

    /**
     * P6m: a cold open that failed keeps its notice while the retry is out —
     * web `getMessageWindowLoadStatus` reads `failed`, then `retrying`, then
     * `failed` again — and the skeleton (the first page's alone) never comes
     * back between them. Only a sync that settles without a warning trades
     * the notice for rows.
     */
    @Test
    fun `P6m a failed cold open keeps its notice through the retry, and only a successful sync brings rows`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.api.tailFailure = true
        harness.viewModel.start()
        runCurrent()

        // Settled failure: the notice, never the skeleton.
        val failed = harness.viewModel.uiState.first { it.loadFailed && !it.isSyncingTail }
        assertFalse(failed.loadRetrying, "no retry is out yet")
        assertFalse(failed.isInitialLoading, "a settled failure is the notice, not the skeleton")

        // The automatic retry (2 s) is out and its request is still on the wire:
        // the notice stays up and its button says the attempt is running.
        val gate = CompletableDeferred<Unit>()
        harness.api.tailGate = gate
        advanceTimeBy(2_000L)
        runCurrent()
        val retrying = harness.viewModel.uiState.value
        assertTrue(retrying.isSyncingTail, "the retry really is in flight")
        assertTrue(retrying.loadRetrying, "the retry is out — the notice says so")
        assertFalse(retrying.loadFailed, "the settled word gives way to the running one")
        assertFalse(retrying.isInitialLoading, "never the skeleton: the first page already failed")

        // It fails too: the notice is back, settled, and Retry is offered again.
        gate.complete(Unit)
        harness.api.tailGate = null
        runCurrent()
        val failedAgain = harness.viewModel.uiState.first { it.loadFailed && !it.isSyncingTail }
        assertFalse(failedAgain.loadRetrying)

        // Only a sync that settles without a warning swaps the notice for rows.
        harness.api.tailFailure = false
        harness.api.tailResponses += MessagesResponse(
            messages = listOf(agentMessage("a-recovered", seq = 1, at = 1000, text = "Back online")),
            page = page("latest", hasMore = false, nextBeforeAt = 1000, nextBeforeSeq = 1),
        )
        harness.viewModel.retry()
        runCurrent()
        val recovered = harness.viewModel.uiState.first { it.blocks.isNotEmpty() }
        assertFalse(recovered.loadFailed)
        assertFalse(recovered.loadRetrying)
        assertFalse(recovered.isInitialLoading)

        harness.viewModel.stop()
    }

    @Test
    fun `OPT-27 localizedWindowWarningRes maps raw English errors to localized string resources`() {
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
    fun `R3-12 ensureFullMessageForBlock expands truncated reasoning block on demand in place`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        val truncatedMsg = app.hapi.protocol.wire.DecryptedMessage(
            id = "msg-r-1",
            seq = 1L,
            createdAt = 1000L,
            invokedAt = app.hapi.protocol.wire.OptionalField.Present(1000L),
            truncatedContent = app.hapi.protocol.wire.TruncatedContentMeta(
                originalBytes = 4096L,
                fields = listOf("reasoning"),
            ),
            content = kotlinx.serialization.json.buildJsonObject {
                put("role", kotlinx.serialization.json.JsonPrimitive("agent"))
                put("content", kotlinx.serialization.json.buildJsonObject {
                    put("type", kotlinx.serialization.json.JsonPrimitive("codex"))
                    put("data", kotlinx.serialization.json.buildJsonObject {
                        put("type", kotlinx.serialization.json.JsonPrimitive("reasoning"))
                        put("id", kotlinx.serialization.json.JsonPrimitive("reason-stream-1"))
                        put("message", kotlinx.serialization.json.JsonPrimitive("short preview…[truncated]"))
                    })
                })
            },
        )
        val fullMsg = truncatedMsg.copy(
            truncatedContent = null,
            content = kotlinx.serialization.json.buildJsonObject {
                put("role", kotlinx.serialization.json.JsonPrimitive("agent"))
                put("content", kotlinx.serialization.json.buildJsonObject {
                    put("type", kotlinx.serialization.json.JsonPrimitive("codex"))
                    put("data", kotlinx.serialization.json.buildJsonObject {
                        put("type", kotlinx.serialization.json.JsonPrimitive("reasoning"))
                        put("id", kotlinx.serialization.json.JsonPrimitive("reason-stream-1"))
                        put("message", kotlinx.serialization.json.JsonPrimitive("full reasoning details expanded on demand"))
                    })
                })
            },
        )
        harness.api.tailResponses += MessagesResponse(
            messages = listOf(truncatedMsg),
            page = page("latest", hasMore = false, nextBeforeAt = 1000, nextBeforeSeq = 1),
        )
        harness.api.fullMessages["msg-r-1"] = fullMsg

        harness.viewModel.start()
        val initialState = harness.viewModel.uiState.first { state ->
            state.blocks.filterIsInstance<app.hapi.protocol.chat.AgentReasoningBlock>().isNotEmpty()
        }
        val reasoning = initialState.blocks.filterIsInstance<app.hapi.protocol.chat.AgentReasoningBlock>().single()
        assertEquals("reason-stream-1", reasoning.id)
        assertEquals("short preview…[truncated]", reasoning.text)
        assertTrue(harness.api.requestedFullMessageIds.value.isEmpty())

        // Expanding the reasoning card calls ensureFullMessageForBlock(block.id) -> fetches full message in place
        harness.viewModel.ensureFullMessageForBlock(reasoning.id)
        runCurrent()

        val expandedState = harness.viewModel.uiState.first { state ->
            state.blocks.filterIsInstance<app.hapi.protocol.chat.AgentReasoningBlock>()
                .any { it.text == "full reasoning details expanded on demand" }
        }
        assertEquals(listOf("msg-r-1"), harness.api.requestedFullMessageIds.value)
        assertEquals(
            "full reasoning details expanded on demand",
            expandedState.blocks.filterIsInstance<app.hapi.protocol.chat.AgentReasoningBlock>().single().text,
        )

        harness.viewModel.stop()
    }

    // ------------------------------------- a bot lives in its home chat --

    @Test
    fun `deleting the conversation archives the bot that lived in it, and only then does the screen leave`() = runTest {
        val botApi = FakeChatBotApi().apply { listed = listOf(chatHomeBot()) }
        val harness = Harness(this, ScriptedTransport(listOf("ok")), botApi = botApi)
        harness.botsLoaded()
        val events = mutableListOf<ChatEvent>()
        backgroundScope.launch { harness.viewModel.events.collect { events += it } }

        harness.viewModel.deleteSession()

        assertTrue(harness.sessionStore.calls.value.contains("delete"))
        // The conversation first; only once it is gone does the bot go with it.
        assertEquals(listOf("b1"), botApi.archivedIds.value)
        // And only after the bot's request settles does the screen leave (web:
        // onSessionDeleted runs after archiveBotAfterRemoval).
        assertEquals(1, events.filterIsInstance<ChatEvent.SessionDeleted>().size)
    }

    @Test
    fun `a bot the hub would not archive is said in a toast and the delete that succeeded is not a failure`() = runTest {
        val botApi = FakeChatBotApi().apply {
            listed = listOf(chatHomeBot())
            archiveFailure = RuntimeException("bot is busy")
        }
        val harness = Harness(this, ScriptedTransport(listOf("ok")), botApi = botApi)
        harness.botsLoaded()
        val events = mutableListOf<ChatEvent>()
        backgroundScope.launch { harness.viewModel.events.collect { events += it } }

        val resolved = runCatching { harness.viewModel.deleteSession() }

        assertTrue(resolved.isSuccess)
        val botFailed = events.filterIsInstance<ChatEvent.Notice>()
            .map { it.notice }
            .filterIsInstance<ChatNotice.BotArchiveFailed>()
            .singleOrNull()
        assertEquals("Release manager", botFailed?.botName)
        // The screen still leaves: the conversation is gone either way.
        assertEquals(1, events.filterIsInstance<ChatEvent.SessionDeleted>().size)
    }

    @Test
    fun `a delete the hub refused throws for the dialog and leaves the bot with its conversation`() = runTest {
        val botApi = FakeChatBotApi().apply { listed = listOf(chatHomeBot()) }
        val harness = Harness(this, ScriptedTransport(listOf("ok")), botApi = botApi)
        harness.botsLoaded()
        val refusal = app.hapi.data.api.ApiError(409, code = "session_active")
        harness.sessionStore.deleteFailure = refusal
        val events = mutableListOf<ChatEvent>()
        backgroundScope.launch { harness.viewModel.events.collect { events += it } }

        val thrown = runCatching { harness.viewModel.deleteSession() }.exceptionOrNull()

        assertEquals(refusal, thrown)
        assertTrue(botApi.archivedIds.value.isEmpty())
        assertTrue(events.isEmpty())
    }

    @Test
    fun `the delete clears the attached jobs only when the confirmation named them`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        // The list row carries a running job; whether it is cleared is the
        // confirmation's word, not the row's (web `clearAttachedJobs`).
        harness.sessionStore.summaries.value = listOf(
            summary(updatedAt = 1_000).copy(
                attachedJob = app.hapi.protocol.wire.AttachedJob(
                    key = "import",
                    label = "Import",
                    heartbeatAt = 1_000,
                    startedAt = 900,
                    updatedAt = 1_000,
                ),
            ),
        )

        harness.viewModel.deleteSession()
        harness.viewModel.deleteSession(null, clearAttachedJobs = true)

        assertEquals(
            listOf(SESSION_ID to false, SESSION_ID to true),
            harness.sessionStore.deleteFlags.value,
            "no flag is the web's plain delete: the jobs are left for the 409 to say",
        )
    }

    @Test
    fun `the rename dialog's padlock reaches the store with the name, and a cleared field as a clear`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.viewModel.renameSession("Pinned title", titleLocked = true)
        harness.viewModel.renameSession("Another")
        // Web `onRename(null, false)`: the cleared field on a custom-named session.
        harness.viewModel.renameSession(null, titleLocked = false)
        harness.viewModel.renameSession("   ") // blank: never sent

        assertEquals(listOf("Pinned title:true", "Another:null", "null:false"), harness.sessionStore.renames)

        harness.sessionStore.renameFailure = RuntimeException("boom")
        val thrown = runCatching { harness.viewModel.renameSession(null, titleLocked = false) }.exceptionOrNull()
        assertEquals("boom", thrown?.message)
    }

    @Test
    fun `the padlock alone goes to the store as a lock-only save, and a generated title carries it to the summary`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.viewModel.setSessionTitleLock(true)
        assertEquals(listOf(true), harness.sessionStore.locks)
        assertTrue(harness.sessionStore.renames.isEmpty(), "no name is sent along")

        harness.viewModel.updateSessionSummary(" AI title ", titleLocked = true)
        assertEquals(listOf("AI title:true"), harness.sessionStore.summarySaves)
    }

    @Test
    fun `the header carries the padlock for the rename dialog`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.sessionStore.detailToLoad = detailSession().copy(
            metadata = SessionMetadata(path = "/repo/app", host = "box", name = "Pinned", titleLocked = true),
        )
        harness.viewModel.start()

        val locked = harness.viewModel.uiState.first { it.header.titleLocked }
        assertEquals("Pinned", locked.header.name)
        assertTrue(locked.header.titleLocked)
    }

    @Test
    fun `runningAttachedJob reads the live list row the header has no job on`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        val job = app.hapi.protocol.wire.AttachedJob(
            key = "import",
            label = "Import",
            heartbeatAt = 1_000,
            startedAt = 900,
            updatedAt = 1_000,
        )

        assertNull(harness.viewModel.runningAttachedJob.value, "no row, no job — the hub's 409 fallback covers it")
        harness.sessionStore.summaries.value = listOf(summary(updatedAt = 1_000).copy(attachedJob = job))
        assertEquals(job, harness.viewModel.runningAttachedJob.first { it != null })
        // The hub's clear lands as a versioned patch: the row drops the job.
        harness.sessionStore.summaries.value = listOf(summary(updatedAt = 2_000))
        assertNull(harness.viewModel.runningAttachedJob.first { it == null })
    }

    @Test
    fun `archiving from the header keeps the page and archives the bot that lived in it`() = runTest {
        val botApi = FakeChatBotApi().apply { listed = listOf(chatHomeBot()) }
        val harness = Harness(this, ScriptedTransport(listOf("ok")), botApi = botApi)
        harness.botsLoaded()
        runCurrent()
        assertEquals("b1", harness.viewModel.homeBot.value?.id, "the bot ledger is attached before archive")
        val events = mutableListOf<ChatEvent>()
        backgroundScope.launch { harness.viewModel.events.collect { events += it } }

        harness.viewModel.archiveSession()
        runCurrent()

        assertTrue(harness.sessionStore.calls.value.contains("archive"))
        // The page stays on the session: the detail is reloaded to the archived
        // state, and no navigation event fires.
        assertTrue(harness.sessionStore.calls.value.any { it.startsWith("loadDetail:") })
        assertEquals(listOf("b1"), botApi.archivedIds.value)
        assertNull(harness.viewModel.homeBot.value, "the ledger that lived here is gone")
        assertTrue(events.isEmpty())
    }

    @Test
    fun `a header archive the hub refused is the failure dialog's to say`() = runTest {
        val botApi = FakeChatBotApi().apply { listed = listOf(chatHomeBot()) }
        val harness = Harness(this, ScriptedTransport(listOf("ok")), botApi = botApi)
        harness.botsLoaded()
        harness.sessionStore.archiveFailure = app.hapi.data.api.ApiError(500, body = """{"error":"archive cleanup failed"}""")
        val events = mutableListOf<ChatEvent>()
        backgroundScope.launch { harness.viewModel.events.collect { events += it } }

        val resolved = runCatching { harness.viewModel.archiveSession() }

        assertTrue(resolved.isSuccess, "the refusal is said, not thrown for the dialog to reword")
        val refusal = events.filterIsInstance<ChatEvent.Notice>()
            .map { it.notice }
            .filterIsInstance<ChatNotice.ArchiveRefused>()
            .singleOrNull()
        assertEquals("archive cleanup failed", refusal?.message)
        assertEquals(false, refusal?.neverAnswered)
        assertTrue(botApi.archivedIds.value.isEmpty(), "the conversation is still there; the bot stays in it")
        // The page and the sidebar are reconciled with server truth: the hub
        // may have archived the session even though its answer never came
        // back (web invalidates the session and the list on error).
        assertTrue(harness.sessionStore.calls.value.any { it.startsWith("loadDetail:") })
        assertTrue("scheduleRefresh" in harness.sessionStore.calls.value)
    }

    @Test
    fun `a loaded bot whose home is another session is not archived with this conversation`() = runTest {
        val otherBot = chatHomeBot(homeChatSessionId = "other-session")
        val botApi = FakeChatBotApi().apply { listed = listOf(otherBot) }
        val harness = Harness(this, ScriptedTransport(listOf("ok")), botApi = botApi)
        assertEquals(listOf(otherBot), harness.botsLoaded())
        runCurrent()
        assertNull(harness.viewModel.homeBot.value)

        harness.viewModel.archiveSession()
        harness.viewModel.deleteSession()

        assertTrue(harness.sessionStore.calls.value.containsAll(listOf("archive", "delete")))
        assertTrue(botApi.archivedIds.value.isEmpty())
    }

    @Test
    fun `archive and delete do not cascade while the bot list has not answered`() = runTest {
        val botApi = FakeChatBotApi().apply { listed = listOf(chatHomeBot()) }
        val harness = Harness(this, ScriptedTransport(listOf("ok")), botApi = botApi)
        assertEquals(BotListState.Loading, harness.botStore?.bots?.value)

        harness.viewModel.archiveSession()
        harness.viewModel.deleteSession()

        assertTrue(harness.sessionStore.calls.value.containsAll(listOf("archive", "delete")))
        assertTrue(botApi.archivedIds.value.isEmpty())
    }

    @Test
    fun `the header's archive gate follows the live lifecycle values`() = runTest {
        val harness = Harness(this, ScriptedTransport(listOf("ok")))
        harness.viewModel.start()

        // A CLI still owns the session (web `canArchive`): connected…
        harness.sessionStore.setDetail(detailSession().copy(active = true))
        assertTrue(harness.viewModel.uiState.first { it.header.canArchive }.header.canArchive)

        // …or a live lifecycle value, transport or not.
        harness.sessionStore.setDetail(
            detailSession().copy(
                active = false,
                metadata = SessionMetadata(path = "/repo/app", host = "box", lifecycleState = "idle"),
            ),
        )
        assertTrue(harness.viewModel.uiState.first { !it.header.active }.header.canArchive)

        // A closed session is not archivable.
        harness.sessionStore.setDetail(
            detailSession().copy(
                active = false,
                metadata = SessionMetadata(path = "/repo/app", host = "box", lifecycleState = "archived"),
            ),
        )
        assertFalse(harness.viewModel.uiState.first { !it.header.active && !it.header.canArchive }.header.canArchive)

        harness.viewModel.stop()
    }
}
