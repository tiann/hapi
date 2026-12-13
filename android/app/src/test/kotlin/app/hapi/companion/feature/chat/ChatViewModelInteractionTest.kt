package app.hapi.companion.feature.chat

import app.hapi.companion.feature.chat.attachments.ComposerAttachmentStatus
import app.hapi.companion.feature.chat.attachments.PreparedAttachment
import app.hapi.companion.feature.chat.attachments.ScratchlistPromoter
import app.hapi.companion.feature.chat.composer.ChatDrafts
import app.hapi.companion.feature.chat.composer.ComposerSegment
import app.hapi.companion.feature.chat.composer.ComposerSegments
import app.hapi.companion.feature.chat.composer.ComposerSelection
import app.hapi.companion.feature.chat.composer.InMemoryMentionPrefs
import app.hapi.companion.feature.chat.composer.Mentions
import app.hapi.companion.feature.chat.composer.MentionPrefs
import app.hapi.companion.feature.chat.composer.MentionSuggestion
import app.hapi.companion.feature.chat.composer.InMemoryRecentSkills
import app.hapi.companion.feature.chat.composer.PendingSchedule
import app.hapi.companion.feature.chat.composer.RecentSkills
import app.hapi.companion.feature.sessions.CursorReopenGateReason
import app.hapi.companion.feature.chat.attachments.PrepareResult
import app.hapi.companion.feature.share.PendingShare
import app.hapi.companion.feature.share.SharedFile
import app.hapi.companion.feature.share.SharedFileStatus
import app.hapi.companion.testing.JvmClock
import app.hapi.companion.feature.sessions.DialogRefusal
import app.hapi.data.api.ApiError
import app.hapi.data.api.ChatSessionApi
import app.hapi.data.api.MessagesQuery
import app.hapi.data.api.ScratchlistAttachmentFile
import app.hapi.data.send.AbortedSendNotice
import app.hapi.data.send.AbortedSendStore
import app.hapi.data.send.AbortedSends
import app.hapi.data.send.AbortedSendWord
import app.hapi.data.sse.SseEngine
import app.hapi.data.sse.SseRawEvent
import app.hapi.data.sse.SseTransport
import app.hapi.data.sse.TransportEvent
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.ScratchlistAttachmentDeleteResult
import app.hapi.data.store.ScratchlistCreateResult
import app.hapi.data.store.ScratchlistEntryOps
import app.hapi.data.store.ScratchlistMoveDirection
import app.hapi.data.store.ScratchlistSessionState
import app.hapi.data.store.ScratchlistUploadResult
import app.hapi.data.store.SessionDetailStore
import app.hapi.data.store.SessionScratchlist
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.catalog.ClaudeModels
import app.hapi.protocol.catalog.ModelCatalog
import app.hapi.protocol.catalog.CodexCollaborationMode
import app.hapi.protocol.catalog.CopilotAgentMode
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.buildOptimisticMessage
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.AgentStateRequest
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.CancelMessageResponse
import app.hapi.protocol.wire.DeliverQueuedMessageNowResponse
import app.hapi.protocol.wire.ForceStopOutcome
import app.hapi.protocol.wire.ForceStopRequest
import app.hapi.protocol.wire.ForceStopResponse
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.normalizeDecryptedMessage
import app.hapi.protocol.wire.AcpCatalogModelSummary
import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.CursorModelsResponse
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.DeleteUploadResponse
import app.hapi.protocol.wire.DshModelsResponse
import app.hapi.protocol.wire.ClaudeModelSummary
import app.hapi.protocol.wire.ClaudeModelsResponse
import app.hapi.protocol.wire.DshModelSummary
import app.hapi.protocol.wire.GrokReasoningEffortResponse
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.InputTranslationFeature
import app.hapi.protocol.wire.FileSearchItem
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.HermesModelsResponse
import app.hapi.protocol.wire.ZcodeModelsResponse
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MessagesPage
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OpencodeReasoningEffortResponse
import app.hapi.protocol.wire.OpencodeModelSummary
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.PiModelsResponse
import app.hapi.protocol.wire.PiModelSummary
import app.hapi.protocol.wire.PiSelectedModelRef
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.RetryIndeterminateMessageResponse
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.ScratchlistAttachment
import app.hapi.protocol.wire.ScratchlistEntry
import app.hapi.protocol.wire.SessionCapabilities
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SlashCommand
import app.hapi.protocol.wire.SkillSummary
import app.hapi.protocol.wire.SkillsResponse
import app.hapi.protocol.wire.SlashCommandsResponse
import app.hapi.protocol.wire.SteerQueuedMessageResponse
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.UploadFileResponse
import app.hapi.protocol.chat.UserTextBlock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.coroutines.ContinuationInterceptor
import kotlin.coroutines.coroutineContext
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

private const val IX_SESSION = "sess-1"

// ------------------------------------------------------------------ fakes --

private class InteractionSessionStore : SessionDetailStore {
    val summaries = MutableStateFlow<List<SessionSummary>>(emptyList())
    override val sessions: StateFlow<List<SessionSummary>> = summaries

    private val details = MutableStateFlow<Map<String, Session>>(emptyMap())
    var detailToLoad: Session? = null
    val calls = MutableStateFlow<List<String>>(emptyList())

    private fun record(call: String) {
        calls.value = calls.value + call
    }

    fun setDetail(session: Session) {
        details.value = details.value + (session.id to session)
    }

    override fun sessionDetail(sessionId: String): Flow<Session?> =
        details.map { it[sessionId] }.distinctUntilChanged()

    override fun currentDetail(sessionId: String): Session? = details.value[sessionId]

    override suspend fun loadSessionDetail(sessionId: String): Session {
        record("loadDetail:$sessionId")
        val session = detailToLoad ?: throw RuntimeException("no scripted detail")
        details.value = details.value + (sessionId to session.copy(id = sessionId))
        return session
    }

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
    override fun applySessionEvent(scope: app.hapi.data.sse.SseSubscriptionKey, event: SyncEvent) = record("event")
    override suspend fun setPinMode(sessionId: String, mode: String) = record("pin")
    override suspend fun archiveSession(sessionId: String) = record("archive")

    var renameFailure: Exception? = null
    override suspend fun renameSession(sessionId: String, name: String) {
        record("rename:$sessionId:$name")
        renameFailure?.let { throw it }
    }

    var deleteFailure: Exception? = null
    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {
        record("delete:$sessionId" + if (clearAttachedJobs) ":clear" else "")
        deleteFailure?.let { throw it }
    }

    var reopenResult: ReopenSessionResponse? = null
    var reopenFailure: Exception? = null
    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse {
        record("reopen:$sessionId")
        reopenFailure?.let { throw it }
        return reopenResult ?: ReopenSessionResponse(sessionId = sessionId, resumed = true)
    }

    override suspend fun updateSessionSummary(sessionId: String, text: String) = record("summary:$sessionId")
    override suspend fun suggestSessionTitle(sessionId: String): String = "Suggested title"
    override suspend fun titleSuggestionAvailable(): Boolean = true
}

private class InteractionMachineStore : MachineListStore {
    override val machines: StateFlow<List<Machine>> = MutableStateFlow(emptyList())
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}

/** Records every interaction call; failures/results are scriptable per endpoint. */
private class RecordingChatApi : ChatSessionApi {
    val sendCalls = MutableStateFlow<List<Pair<String, SendMessageRequest>>>(emptyList())
    val sendFailures = ArrayDeque<Exception?>()

    var resumeResult: ResumeSessionResponse? = null

    /** When set, `resumeSession` throws it (a resume the hub refused or the line failed). */
    var resumeFailure: Exception? = null
    val resumeCalls = MutableStateFlow<List<Pair<String, String?>>>(emptyList())

    var cancelResult: CancelMessageResponse = CancelMessageResponse(status = "cancelled")
    val cancelCalls = MutableStateFlow<List<String>>(emptyList())
    /** Hold cancel round-trips open to interleave schedule picks mid-edit. */
    var cancelGate: CompletableDeferred<Unit>? = null

    var steerResult: SteerQueuedMessageResponse = SteerQueuedMessageResponse(status = "steered")
    val steerCalls = MutableStateFlow<List<String>>(emptyList())

    var deliverNowResult: DeliverQueuedMessageNowResponse = DeliverQueuedMessageNowResponse(status = "delivered")
    val deliverNowCalls = MutableStateFlow<List<String>>(emptyList())

    val approveCalls = MutableStateFlow<List<Pair<String, ApprovePermissionRequest>>>(emptyList())
    var approveFailure: Exception? = null
    val denyCalls = MutableStateFlow<List<Pair<String, String?>>>(emptyList())

    val configCalls = MutableStateFlow<List<String>>(emptyList())
    var configFailure: Exception? = null

    var codexModelsResult: CodexModelsResponse = CodexModelsResponse(success = false, error = "not scripted")
    var sessionCodexFailure: Exception? = null
    var machineCodexModelsResult: CodexModelsResponse = CodexModelsResponse(success = false, error = "not scripted")
    var machineCodexFailure: Exception? = null

    /** What was asked for the models, in order: `machine:<id>` or `session:<id>`. */
    val codexModelCalls = MutableStateFlow<List<String>>(emptyList())

    override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse =
        MessagesResponse(
            messages = emptyList(),
            page = MessagesPage(
                // Direction must match the query: a "latest" answer to an
                // after-query means reset and would wipe ingested rows.
                direction = when (query) {
                    is MessagesQuery.After -> "after"
                    is MessagesQuery.Before -> "before"
                    is MessagesQuery.Latest,
                    is MessagesQuery.Manifest,
                    is MessagesQuery.ByIds -> "latest"
                },
                limit = 200,
                epoch = 1,
                reset = false,
                hasMore = false,
            ),
        )

    /** The hub's word on messages it may hold, by local id; the default is that it holds them all, waiting. */
    var queuedState: ((List<String>) -> QueuedStateResponse)? = null
    var queuedStateFailure: Exception? = null
    val queuedStateAsks = MutableStateFlow<List<List<String>>>(emptyList())

    override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse {
        queuedStateAsks.value = queuedStateAsks.value + listOf(localIds)
        queuedStateFailure?.let { throw it }
        return queuedState?.invoke(localIds) ?: QueuedStateResponse(queuedLocalIds = localIds, invokedLocalMessages = emptyList())
    }

    /** The page's own cancels (`?automatic=1`), each by the id it was for, held while [pageCancelGate] is set. */
    val pageCancels = MutableStateFlow<List<String>>(emptyList())
    var pageCancelGate: CompletableDeferred<Unit>? = null
    var pageCancelFailure: Exception? = null
    var pageCancelResult: CancelMessageResponse = CancelMessageResponse(status = "cancelled")

    /** Local ids the hub turns away: it had been told of a cancel for them before their request arrived. */
    val turnedAway = MutableStateFlow<Set<String>>(emptySet())

    override suspend fun postMessage(sessionId: String, message: SendMessageRequest): Boolean {
        val taken = super.postMessage(sessionId, message)
        return taken && (message.localId ?: "") !in turnedAway.value
    }

    override suspend fun cancelMessageOfThePage(sessionId: String, messageId: String): CancelMessageResponse {
        pageCancels.value = pageCancels.value + messageId
        pageCancelGate?.await()
        pageCancelFailure?.let { throw it }
        return pageCancelResult
    }

    override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? = null

    /** When set, a send parks here — on its wire — until it is completed; a send stopped there is recorded by local id. */
    var sendGate: CompletableDeferred<Unit>? = null
    val sendsStopped = MutableStateFlow<List<String>>(emptyList())

    override suspend fun sendMessage(sessionId: String, message: SendMessageRequest) {
        sendCalls.value = sendCalls.value + (sessionId to message)
        try {
            sendGate?.await()
        } catch (stopped: CancellationException) {
            sendsStopped.value = sendsStopped.value + (message.localId ?: "?")
            throw stopped
        }
        sendFailures.removeFirstOrNull()?.let { throw it }
    }

    override suspend fun cancelMessage(sessionId: String, messageId: String): CancelMessageResponse {
        cancelCalls.value = cancelCalls.value + messageId
        cancelGate?.await()
        return cancelResult
    }

    override suspend fun retryIndeterminateMessage(sessionId: String, messageId: String): RetryIndeterminateMessageResponse =
        RetryIndeterminateMessageResponse(status = "retried", localId = messageId)

    override suspend fun steerMessage(sessionId: String, messageId: String): SteerQueuedMessageResponse {
        steerCalls.value = steerCalls.value + messageId
        return steerResult
    }

    override suspend fun deliverQueuedMessageNow(sessionId: String, messageId: String): DeliverQueuedMessageNowResponse {
        deliverNowCalls.value = deliverNowCalls.value + messageId
        return deliverNowResult
    }

    /** Each abort, in order; held while [abortGate] is set, and failing with [abortFailure] when set. */
    val abortCalls = MutableStateFlow<List<String>>(emptyList())
    var abortGate: CompletableDeferred<Unit>? = null
    var abortFailure: Exception? = null
    override suspend fun abortSession(sessionId: String) {
        configCalls.value = configCalls.value + "abort:$sessionId"
        abortCalls.value = abortCalls.value + sessionId
        abortGate?.await()
        abortFailure?.let { throw it }
    }

    /** Each force-stop with the `kill` it asked with; held while [forceStopGate] is set, failing with [forceStopFailure] when set. */
    val forceStopCalls = MutableStateFlow<List<Pair<String, Boolean>>>(emptyList())
    var forceStopGate: CompletableDeferred<Unit>? = null
    var forceStopFailure: Exception? = null
    var forceStopResult: ForceStopResponse? = null
    override suspend fun forceStopSession(sessionId: String, request: ForceStopRequest): ForceStopResponse {
        forceStopCalls.value = forceStopCalls.value + (sessionId to request.kill)
        forceStopGate?.await()
        forceStopFailure?.let { throw it }
        return forceStopResult ?: error("no scripted force-stop answer")
    }

    override suspend fun clearConversation(sessionId: String): ResumeSessionResponse = error("Unexpected clear")

    var featuresResult: FeaturesResponse = FeaturesResponse()
    override suspend fun getFeatures(): FeaturesResponse = featuresResult

    var hubSettingsResult: app.hapi.protocol.wire.HubSettingsResponse = app.hapi.protocol.wire.HubSettingsResponse()
    override suspend fun getPublicHubSettings(): app.hapi.protocol.wire.HubSettingsResponse = hubSettingsResult

    val translateCalls = MutableStateFlow<List<Pair<String, Boolean>>>(emptyList())
    var translateFailure: Exception? = null
    override suspend fun setSessionTranslateInput(sessionId: String, enabled: Boolean) {
        translateCalls.value = translateCalls.value + (sessionId to enabled)
        translateFailure?.let { throw it }
    }

    val planCalls = MutableStateFlow<List<Pair<String, String>>>(emptyList())
    var planGate: CompletableDeferred<Unit>? = null
    val planFailures = ArrayDeque<Exception?>()
    override suspend fun implementCodexPlan(sessionId: String, planId: String) {
        planCalls.value = planCalls.value + (sessionId to planId)
        planGate?.await()
        planFailures.removeFirstOrNull()?.let { throw it }
    }

    /** When set, a resume parks here until completed (a send stopped while its session comes back). */
    var resumeGate: CompletableDeferred<Unit>? = null

    override suspend fun resumeSession(sessionId: String, permissionMode: String?): ResumeSessionResponse {
        resumeCalls.value = resumeCalls.value + (sessionId to permissionMode)
        resumeGate?.await()
        resumeFailure?.let { throw it }
        return resumeResult ?: throw RuntimeException("resume not scripted")
    }

    /** Cursor chat-store probe script: null → not-applicable default is erroring. */
    var cursorChatStoreResult: app.hapi.protocol.wire.CursorChatStoreStatus? = null
    var cursorChatStoreFailure: Exception? = null
    val cursorChatStoreCalls = MutableStateFlow(0)
    override suspend fun getCursorChatStoreStatus(sessionId: String): app.hapi.protocol.wire.CursorChatStoreStatus {
        cursorChatStoreCalls.value += 1
        cursorChatStoreFailure?.let { throw it }
        return cursorChatStoreResult ?: error("cursor chat-store probe not scripted")
    }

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

    override suspend fun approvePermission(sessionId: String, requestId: String, options: ApprovePermissionRequest) {
        approveCalls.value = approveCalls.value + (requestId to options)
        approveFailure?.let { throw it }
    }

    override suspend fun denyPermission(sessionId: String, requestId: String, decision: String?) {
        denyCalls.value = denyCalls.value + (requestId to decision)
    }

    override suspend fun setPermissionMode(sessionId: String, mode: String) {
        configCalls.value = configCalls.value + "mode:$mode"
        configFailure?.let { throw it }
    }

    override suspend fun setModel(sessionId: String, model: String?) {
        configCalls.value = configCalls.value + "model:$model"
        configFailure?.let { throw it }
    }

    override suspend fun setEffort(sessionId: String, effort: String?) {
        configCalls.value = configCalls.value + "effort:$effort"
        configFailure?.let { throw it }
    }

    override suspend fun setModelReasoningEffort(sessionId: String, modelReasoningEffort: String?) {
        configCalls.value = configCalls.value + "modelReasoningEffort:$modelReasoningEffort"
        configFailure?.let { throw it }
    }

    override suspend fun setServiceTier(sessionId: String, serviceTier: String?) {
        configCalls.value = configCalls.value + "serviceTier:$serviceTier"
        configFailure?.let { throw it }
    }

    override suspend fun setPiModel(sessionId: String, provider: String, modelId: String) {
        configCalls.value = configCalls.value + "piModel:$provider:$modelId"
        configFailure?.let { throw it }
    }

    override suspend fun setCollaborationMode(sessionId: String, mode: String) {
        configCalls.value = configCalls.value + "collaboration:$mode"
        configFailure?.let { throw it }
    }

    override suspend fun setCopilotAgentMode(sessionId: String, mode: String) {
        configCalls.value = configCalls.value + "agentMode:$mode"
        configFailure?.let { throw it }
    }

    override suspend fun getSessionCodexModels(sessionId: String): CodexModelsResponse {
        codexModelCalls.value = codexModelCalls.value + "session:$sessionId"
        sessionCodexFailure?.let { throw it }
        return codexModelsResult
    }

    override suspend fun getMachineCodexModels(machineId: String): CodexModelsResponse {
        codexModelCalls.value = codexModelCalls.value + "machine:$machineId"
        machineCodexFailure?.let { throw it }
        return machineCodexModelsResult
    }

    var opencodeEffortsResult: OpencodeReasoningEffortResponse =
        OpencodeReasoningEffortResponse(success = false, error = "not scripted")
    override suspend fun getSessionOpencodeReasoningEffortOptions(sessionId: String): OpencodeReasoningEffortResponse =
        opencodeEffortsResult

    var grokEffortsResult: GrokReasoningEffortResponse =
        GrokReasoningEffortResponse(success = false, error = "not scripted")
    override suspend fun getSessionGrokReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        grokEffortsResult

    var piModelsResult: PiModelsResponse = PiModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionPiModels(sessionId: String): PiModelsResponse = piModelsResult

    var dshModelsResult: DshModelsResponse = DshModelsResponse(success = false, error = "not scripted")
    /** The dispatcher each call of the DSH list ran on (the screen's or the wire's: AND-5). */
    val dshModelsDispatchers = mutableListOf<ContinuationInterceptor?>()
    override suspend fun getSessionDshModels(sessionId: String): DshModelsResponse {
        dshModelsDispatchers += coroutineContext[ContinuationInterceptor]
        return dshModelsResult
    }

    var claudeModelsResult: ClaudeModelsResponse = ClaudeModelsResponse(success = false, error = "not scripted")
    var claudeModelsFailure: Exception? = null
    val claudeModelCalls = MutableStateFlow(0)
    /** The dispatcher each call of the Claude list ran on (AND-5). */
    val claudeModelsDispatchers = mutableListOf<ContinuationInterceptor?>()
    override suspend fun getMachineClaudeModels(machineId: String): ClaudeModelsResponse {
        claudeModelCalls.value += 1
        claudeModelsDispatchers += coroutineContext[ContinuationInterceptor]
        claudeModelsFailure?.let { throw it }
        return claudeModelsResult
    }

    var hermesModelsResult: HermesModelsResponse = HermesModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionHermesModels(sessionId: String): HermesModelsResponse = hermesModelsResult

    var zcodeModelsResult: ZcodeModelsResponse = ZcodeModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionZcodeModels(sessionId: String): ZcodeModelsResponse = zcodeModelsResult

    var sessionCursorModelsResult: CursorModelsResponse =
        CursorModelsResponse(success = false, error = "not scripted")
    override suspend fun getSessionCursorModels(sessionId: String): CursorModelsResponse = sessionCursorModelsResult

    var machineCursorModelsResult: CursorModelsResponse =
        CursorModelsResponse(success = false, error = "not scripted")
    override suspend fun getMachineCursorModels(machineId: String): CursorModelsResponse = machineCursorModelsResult

    var slashCommandsResult: SlashCommandsResponse = SlashCommandsResponse(success = false, error = "not scripted")
    val slashCommandsCalls = MutableStateFlow(0)
    override suspend fun getSlashCommands(sessionId: String): SlashCommandsResponse {
        slashCommandsCalls.value += 1
        return slashCommandsResult
    }

    var skillsResult: SkillsResponse = SkillsResponse(success = false, error = "not scripted")
    val skillsCalls = MutableStateFlow(0)
    override suspend fun getSkills(sessionId: String): SkillsResponse {
        skillsCalls.value += 1
        return skillsResult
    }

    var fileSearchResult: FileSearchResponse = FileSearchResponse(success = false, error = "not scripted")
    var fileSearchFailure: Exception? = null
    /** Non-null ⇒ the file RPC records its call then parks until completed. */
    var fileSearchGate: CompletableDeferred<Unit>? = null
    val fileSearchCalls = MutableStateFlow<List<Triple<String, String, Int?>>>(emptyList())
    override suspend fun searchSessionFiles(sessionId: String, query: String, limit: Int?): FileSearchResponse {
        fileSearchCalls.value = fileSearchCalls.value + Triple(sessionId, query, limit)
        fileSearchGate?.await()
        fileSearchFailure?.let { throw it }
        return fileSearchResult
    }

    var uploadResult: UploadFileResponse = UploadFileResponse(success = true, path = "/uploads/ok")

    /** When set, uploads park here (in-flight chip tests). */
    var uploadGate: CompletableDeferred<Unit>? = null
    val uploadCalls = MutableStateFlow<List<String>>(emptyList())
    override suspend fun uploadFile(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
    ): UploadFileResponse {
        uploadCalls.value = uploadCalls.value + filename
        uploadGate?.await()
        return uploadResult
    }

    val deleteUploadCalls = MutableStateFlow<List<String>>(emptyList())
    override suspend fun deleteUpload(sessionId: String, path: String): DeleteUploadResponse {
        deleteUploadCalls.value = deleteUploadCalls.value + path
        return DeleteUploadResponse(success = true)
    }
}

private class FakeDrafts : ChatDrafts {
    val map = mutableMapOf<String, String>()
    val sharedReceipts = mutableSetOf<Pair<String, String>>()
    var loadGate: CompletableDeferred<Unit>? = null
    override suspend fun load(sessionId: String): String? {
        loadGate?.await()
        return map[sessionId]
    }
    override suspend fun appendSharedText(sessionId: String, requestId: String, currentText: String, text: String): String {
        if (!sharedReceipts.add(sessionId to requestId)) return currentText
        return app.hapi.companion.feature.chat.composer.appendSharedText(currentText, text).also { save(sessionId, it) }
    }
    override suspend fun save(sessionId: String, text: String) {
        if (text.isBlank()) map.remove(sessionId) else map[sessionId] = text
    }

    override suspend fun clear(sessionId: String) {
        map.remove(sessionId)
    }

    override suspend fun move(fromSessionId: String, toSessionId: String) {
        val moved = map.remove(fromSessionId) ?: return
        if (map[toSessionId].isNullOrEmpty()) map[toSessionId] = moved
    }
}

private fun okTransport(): SseTransport = object : SseTransport {
    override fun open(url: String, lastEventId: String?) = flow<TransportEvent> {
        emit(TransportEvent.Connected)
        emit(
            TransportEvent.Event(
                SseRawEvent(
                    id = null,
                    data = """{"type":"connection-changed","data":{"status":"connected","subscriptionId":"sub-1","resume":"ok"}}""",
                ),
            ),
        )
        awaitCancellation()
    }
}

private fun detail(
    id: String = IX_SESSION,
    flavor: String = "claude",
    active: Boolean = true,
    thinking: Boolean = false,
    permissionMode: String? = "default",
    model: String? = null,
    effort: String? = null,
    agentState: AgentState? = null,
    machineId: String? = null,
    /** A session several clients may drive at once: it lists Codex models from its own app server. */
    sharedBySeveralClients: Boolean = false,
    collaborationMode: String? = null,
    copilotAgentMode: String? = null,
): Session = Session(
    id = id,
    namespace = "default",
    seq = 1,
    createdAt = 1,
    updatedAt = 1,
    active = active,
    metadata = SessionMetadata(
        path = "/repo/app", host = "devbox", flavor = flavor, machineId = machineId,
        capabilities = if (sharedBySeveralClients) SessionCapabilities(concurrentClients = true) else null,
    ),
    metadataVersion = 1,
    agentState = agentState,
    agentStateVersion = 1,
    thinking = thinking,
    thinkingAt = 0,
    model = model,
    effort = effort,
    permissionMode = permissionMode,
    collaborationMode = collaborationMode,
    copilotAgentMode = copilotAgentMode,
)

private fun bashRequest(command: String = "rm -rf build") = AgentStateRequest(
    tool = "Bash",
    arguments = buildJsonObject { put("command", command) },
)

/** Recording [SessionScratchlist] fake for the park/badge seam (B-M4d). */
private class FakeScratchlist : SessionScratchlist {
    val created = mutableListOf<Pair<String, String>>()
    val createdAttachments = mutableListOf<List<ScratchlistAttachment>>()
    var createResult: (String) -> ScratchlistCreateResult = { text ->
        ScratchlistCreateResult.Created(
            app.hapi.protocol.wire.ScratchlistEntry(entryId = "hub-1", text = text, createdAt = 1, updatedAt = 2)
        )
    }

    /** Park-migration uploads: filename to mimeType, in order. */
    val uploaded = mutableListOf<Pair<String, String>>()
    private var uploadSequence = 0
    var uploadResult: (String) -> ScratchlistUploadResult = { filename ->
        ScratchlistUploadResult.Uploaded(
            ScratchlistAttachment(
                id = "hub-att-${uploadSequence++}",
                filename = filename,
                mimeType = "image/jpeg",
                size = 4,
                path = "hapi-hub:scratchlist/$filename",
            )
        )
    }
    val deletedAttachments = mutableListOf<String>()
    val sessionState = MutableStateFlow(ScratchlistSessionState())

    override fun state(sessionId: String): Flow<ScratchlistSessionState> = sessionState
    override fun currentState(sessionId: String): ScratchlistSessionState = sessionState.value
    override fun open(sessionId: String) = Unit
    override fun release(sessionId: String) = Unit
    override suspend fun refresh(sessionId: String) = Unit
    override suspend fun createEntry(
        sessionId: String,
        text: String,
        attachments: List<app.hapi.protocol.wire.ScratchlistAttachment>,
    ): ScratchlistCreateResult {
        created += sessionId to text.trim()
        createdAttachments += attachments
        return createResult(text)
    }
    override suspend fun updateEntry(
        sessionId: String,
        entryId: String,
        text: String?,
        attachments: List<app.hapi.protocol.wire.ScratchlistAttachment>?,
    ): Boolean = true
    override suspend fun deleteEntry(sessionId: String, entryId: String): Boolean = true
    override fun moveEntry(sessionId: String, entryId: String, direction: ScratchlistMoveDirection) {
        sessionState.value = sessionState.value.copy(
            entries = ScratchlistEntryOps.moveEntry(sessionState.value.entries, entryId, direction)
        )
    }
    override suspend fun uploadAttachment(
        sessionId: String,
        filename: String,
        bytes: ByteArray,
        mimeType: String,
    ): ScratchlistUploadResult {
        uploaded += filename to mimeType
        return uploadResult(filename)
    }
    override suspend fun deleteAttachment(
        sessionId: String,
        attachmentId: String,
    ): ScratchlistAttachmentDeleteResult {
        deletedAttachments += attachmentId
        return ScratchlistAttachmentDeleteResult.Removed
    }
    override suspend fun limits(sessionId: String) = app.hapi.protocol.wire.ScratchlistAttachmentLimits.DEFAULT
}

private class InteractionHarness(
    testScope: TestScope,
    detail: Session = detail(),
    val scratchlist: FakeScratchlist? = null,
    val recentSkills: RecentSkills = InMemoryRecentSkills(),
    blobFetcher: ScratchlistPromoter.AttachmentFetcher? = null,
    pickPreparer: ScratchlistPromoter.PickPreparer? = null,
    /** The wall clock the model reads; a test that parks a row moves it. */
    clock: () -> Long = { 1_000L },
    /** With the ledger of sends stopped on their wire (web `lib/abortedSends`), or that very one. */
    withStoppedSends: Boolean = false,
    stoppedSends: AbortedSends? = null,
    /** The model's own scope; by default the test's background scope. A test that ends the screen for good cancels one of its own. */
    ownScope: CoroutineScope? = null,
    /** The two dispatchers a test may tell apart: the one the screen's work runs on and the one the wire's requests are read on. */
    screenDispatcher: CoroutineDispatcher = StandardTestDispatcher(testScope.testScheduler),
    wireDispatcher: CoroutineDispatcher = StandardTestDispatcher(testScope.testScheduler),
    sseTransport: SseTransport = okTransport(),
    /** The composer's mention fold (P6q); null = unfolded, nothing written. */
    mentionPrefs: MentionPrefs? = null,
) {
    val api = RecordingChatApi()
    val scope = ownScope ?: testScope.backgroundScope
    val sessionStore = InteractionSessionStore().apply {
        detailToLoad = detail
        setDetail(detail)
    }
    val drafts = FakeDrafts()
    val messageWindows = MessageWindowStores(api = api, scope = scope)
    val engine = SseEngine(
        baseUrl = "http://hub.test",
        transport = sseTransport,
        tokenProvider = { "jwt" },
        scope = scope, nowMs = JvmClock.monotonicMs,
    )
    /** Watched stopped sends: the hub is asked after a second, and again after two and five. */
    val stopped = stoppedSends ?: if (withStoppedSends) AbortedSends(
        api = api, store = AbortedSendStore.InMemory(), scope = scope, probeDelayMs = 1_000, probeAgainMs = listOf(2_000, 5_000),
    ).also { it.start() } else null
    var localIdCounter = 0
    val viewModel = ChatViewModel(
        sessionId = IX_SESSION,
        api = api,
        sessionStore = sessionStore,
        machineStore = InteractionMachineStore(),
        lastSeenStore = LastSeenStore(scope),
        messageWindows = messageWindows,
        sseEngine = engine,
        syncTargets = StoreSyncTargets(sessionStore, InteractionMachineStore(), scope, messageWindows),
        scope = scope,
        drafts = drafts,
        scratchlist = scratchlist,
        recentSkills = recentSkills,
        scratchlistBlobFetcher = blobFetcher,
        scratchlistPickPreparer = pickPreparer,
        pipelineDispatcher = StandardTestDispatcher(testScope.testScheduler),
        uiDispatcher = screenDispatcher,
        wireDispatcher = wireDispatcher,
        draftSaveDebounceMs = 10,
        now = clock,
        localIdGenerator = { "local-${++localIdCounter}" },
        abortedSends = stopped,
        mentionPrefs = mentionPrefs,
    )

    suspend fun window() = messageWindows.open(IX_SESSION)
}

// ------------------------------------------------------------------ tests --

class ChatViewModelInteractionTest {

    private fun planDetail(): Session = detail(
        flavor = "codex", agentState = AgentState(codexPlanProposalId = "plan-1"),
    ).copy(
        metadata = SessionMetadata(path = "/repo", host = "host", flavor = "codex",
                                   capabilities = SessionCapabilities(concurrentClients = true)),
        collaborationMode = "plan",
    )

    @Test fun `only the active shared current Codex proposal is actionable`() = runTest {
        val harness = InteractionHarness(this, planDetail())
        val vm = harness.viewModel
        testScheduler.runCurrent()
        assertTrue(vm.codexPlanActions.value.forPlan("plan-1").canAct)
        assertFalse(vm.codexPlanActions.value.forPlan("history").isVisible)
        assertFalse(vm.codexPlanActions.value.forPlan("child-plan").isVisible)
        for (session in listOf(
            planDetail().copy(active = false),
            planDetail().copy(metadata = planDetail().metadata!!.copy(flavor = "claude")),
            planDetail().copy(metadata = planDetail().metadata!!.copy(capabilities = null)),
            planDetail().copy(agentState = AgentState()),
            planDetail().copy(agentState = AgentState(codexPlanProposalId = "newer-plan")),
        )) {
            harness.sessionStore.setDetail(session)
            // Even before the combined flow catches up, callbacks check live state.
            vm.implementCodexPlan("plan-1")
            vm.continueCodexPlan("plan-1")
            testScheduler.runCurrent()
            assertFalse(vm.codexPlanActions.value.forPlan("plan-1").isVisible)
        }
        assertTrue(harness.api.planCalls.value.isEmpty())
        assertEquals(0L, vm.composer.value.focusRequest)
    }

    @Test fun `continue planning dismisses actions and preserves the draft and mode without a request`() = runTest {
        val harness = InteractionHarness(this, planDetail())
        harness.viewModel.setComposerText("Refine step two")
        harness.viewModel.continueCodexPlan("plan-1")
        testScheduler.runCurrent()
        assertEquals(1L, harness.viewModel.composer.value.focusRequest)
        assertEquals("Refine step two", harness.viewModel.composer.value.text)
        assertEquals("plan", harness.sessionStore.currentDetail(IX_SESSION)?.collaborationMode)
        assertTrue(harness.api.planCalls.value.isEmpty())
        assertTrue(harness.api.sendCalls.value.isEmpty())
        assertTrue(harness.api.approveCalls.value.isEmpty())
        assertTrue(harness.api.configCalls.value.isEmpty())
        assertFalse(harness.viewModel.codexPlanActions.value.forPlan("plan-1").isVisible)
        harness.viewModel.continueCodexPlan("plan-1")
        harness.viewModel.implementCodexPlan("plan-1")
        harness.sessionStore.setDetail(planDetail())
        testScheduler.runCurrent()
        assertEquals(1L, harness.viewModel.composer.value.focusRequest)
        assertTrue(harness.api.planCalls.value.isEmpty())
        assertFalse(harness.viewModel.codexPlanActions.value.forPlan("plan-1").isVisible)
        harness.sessionStore.setDetail(planDetail().copy(agentState = AgentState(codexPlanProposalId = "plan-2")))
        testScheduler.runCurrent()
        assertTrue(harness.viewModel.codexPlanActions.value.forPlan("plan-2").canAct)
    }

    @Test fun `plan implementation is single flight and acceptance survives stale refresh`() = runTest {
        val harness = InteractionHarness(this, planDetail())
        val vm = harness.viewModel
        harness.api.planGate = CompletableDeferred()
        vm.setComposerText("Keep this draft")
        vm.implementCodexPlan("plan-1")
        vm.implementCodexPlan("plan-1")
        vm.continueCodexPlan("plan-1")
        testScheduler.runCurrent()
        assertTrue(vm.codexPlanActions.value.forPlan("plan-1").pending)
        assertFalse(vm.codexPlanActions.value.forPlan("plan-1").canAct)
        assertEquals(0L, vm.composer.value.focusRequest)
        harness.sessionStore.setDetail(planDetail().copy(agentState = AgentState()))
        testScheduler.runCurrent()
        assertTrue(vm.codexPlanActions.value.forPlan("plan-1").pending)
        assertFalse(vm.codexPlanActions.value.forPlan("plan-1").available)
        harness.api.planGate!!.complete(Unit)
        testScheduler.runCurrent()
        // The refresh deliberately serves the old id: accepted actions stay hidden.
        assertFalse(vm.codexPlanActions.value.forPlan("plan-1").isVisible)
        vm.implementCodexPlan("plan-1")
        testScheduler.runCurrent()
        assertEquals(listOf(IX_SESSION to "plan-1"), harness.api.planCalls.value)
        assertEquals(1, harness.sessionStore.calls.value.count { it == "loadDetail:$IX_SESSION" })
        assertEquals("Keep this draft", vm.composer.value.text)
        assertTrue(harness.api.sendCalls.value.isEmpty())
        assertTrue(harness.api.approveCalls.value.isEmpty())
        assertTrue(harness.api.configCalls.value.isEmpty())
    }

    @Test fun `plan errors survive withdrawal and do not automatically resubmit`() = runTest {
        for ((status, code) in listOf(409 to "stale_plan", 409 to "unavailable", 500 to "failed", 503 to "indeterminate")) {
            val harness = InteractionHarness(this, planDetail())
            harness.api.planFailures.add(ApiError.from(status, """{"ok":false,"code":"$code","error":"Not confirmed"}"""))
            harness.sessionStore.detailToLoad = planDetail().copy(agentState = AgentState())
            harness.viewModel.implementCodexPlan("plan-1")
            testScheduler.runCurrent()
            val state = harness.viewModel.codexPlanActions.value.forPlan("plan-1")
            assertEquals("Not confirmed", state.error?.detail)
            assertTrue(state.isVisible)
            assertFalse(state.available || state.canAct || state.pending)
            assertEquals(1, harness.api.planCalls.value.size)
            assertEquals(1, harness.sessionStore.calls.value.count { it == "loadDetail:$IX_SESSION" })
            assertEquals("plan", harness.sessionStore.currentDetail(IX_SESSION)?.collaborationMode)
        }
    }

    @Test fun `confirmed failure allows an explicit retry and clears its error`() = runTest {
        val harness = InteractionHarness(this, planDetail())
        harness.api.planFailures.add(ApiError.from(500, """{"code":"failed","error":"Try again"}"""))
        harness.viewModel.implementCodexPlan("plan-1")
        testScheduler.runCurrent()
        assertTrue(harness.viewModel.codexPlanActions.value.forPlan("plan-1").canAct)
        harness.api.planGate = CompletableDeferred()
        harness.viewModel.implementCodexPlan("plan-1")
        testScheduler.runCurrent()
        assertNull(harness.viewModel.codexPlanActions.value.forPlan("plan-1").error)
        harness.api.planGate!!.complete(Unit)
        testScheduler.runCurrent()
        assertFalse(harness.viewModel.codexPlanActions.value.forPlan("plan-1").isVisible)
        assertEquals(2, harness.api.planCalls.value.size)
    }

    // ---------------------------------------------------------------- send --

    @Test
    fun `optimistic send happy path posts queue delivery and settles to sent`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        harness.viewModel.setComposerText("hello agent")
        harness.viewModel.sendMessage()

        val (sessionId, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        assertEquals(IX_SESSION, sessionId)
        assertEquals("hello agent", request.text)
        assertEquals("local-1", request.localId)
        assertEquals("queue", request.deliveryMode)
        assertNull(request.scheduledAt)

        val row = harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Sent }
        }.messages.single()
        assertEquals("local-1", row.id) // optimistic until the SSE echo replaces it
        assertEquals(0, harness.viewModel.composer.value.text.length)
        assertNull(harness.drafts.map[IX_SESSION])
    }

    @Test
    fun `send while thinking settles to queued and steer intent rides the wire`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.viewModel.start()

        harness.viewModel.setComposerText("steer this")
        harness.viewModel.sendMessage(steer = true)

        val (_, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        assertEquals("steer", request.deliveryMode)
        harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Queued }
        }
    }

    @Test
    fun `failed send marks the row failed and retry re-fires with the same localId`() = runTest {
        val harness = InteractionHarness(this)
        harness.api.sendFailures += RuntimeException("boom")
        harness.viewModel.start()

        harness.viewModel.setComposerText("try me")
        harness.viewModel.sendMessage()
        harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Failed }
        }

        harness.viewModel.retryFailedMessage("local-1")
        harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Sent }
        }
        val requests = harness.api.sendCalls.value.map { it.second }
        assertEquals(2, requests.size)
        assertEquals("try me", requests[1].text)
        assertEquals("local-1", requests[1].localId)
        // Retry never re-binds a steer intent; durable queue only.
        assertEquals("queue", requests[1].deliveryMode)
    }

    @Test
    fun `session_inactive resumes once and retries against the same id`() = runTest {
        val harness = InteractionHarness(this, detail(active = false, permissionMode = "acceptEdits"))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.api.resumeResult = ResumeSessionResponse(sessionId = IX_SESSION)
        harness.viewModel.start()
        // Entry loading crosses the UI/worker boundary; finish it before
        // testing an action that intentionally changes the server snapshot.
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()

        harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Sent }
        }
        assertEquals(listOf(IX_SESSION to "acceptEdits"), harness.api.resumeCalls.value)
        assertEquals(2, harness.api.sendCalls.value.size)
        assertEquals(IX_SESSION, harness.api.sendCalls.value[1].first)
        // Resume success reflects activity locally.
        assertTrue(harness.sessionStore.currentDetail(IX_SESSION)!!.active)
    }

    @Test
    fun `session_inactive resume with a superseding id migrates the send and emits the event`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.api.resumeResult = ResumeSessionResponse(sessionId = "sess-2")
        harness.viewModel.start()

        var superseded: String? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            superseded = harness.viewModel.events
                .filterIsInstance<ChatEvent.SessionSuperseded>()
                .first()
                .sessionId
        }

        harness.viewModel.setComposerText("follow me")
        harness.viewModel.sendMessage()
        collector.join()

        assertEquals("sess-2", superseded)
        // The retry targeted the superseding session…
        assertEquals("sess-2", harness.api.sendCalls.value[1].first)
        // …and the optimistic row lives (settled) in the new window only.
        val newWindow = harness.messageWindows.open("sess-2")
        newWindow.state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Sent }
        }
        val oldRows = harness.window().state.value.messages.filter { it.localId == "local-1" }
        assertTrue(oldRows.isEmpty())
    }

    @Test
    fun `resume failure after session_inactive raises the reopen card`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        // resumeSession is deliberately NOT scripted: the resume throws.
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()

        val card = harness.viewModel.reopenCard.first { it.visible }
        assertFalse(card.reopenPending)
        // The resume threw a plain error: as any refusal the page does not know, "Resume failed" + the error's own message
        // (web `resumeFailure`'s last branch), and the line says the page's sentence for it — with no action: a resume that
        // failed is not the hub's `session_inactive` refusal of the send. The send went back to the composer (web `onError`'s
        // composer-restore path): no row is left in the thread, and nothing is left to say on one.
        val line = harness.viewModel.composerSendError.first { it != null }!!
        assertEquals(SendErrorWords.Resume(ResumeFailure.Refused("resume not scripted")), line.words)
        assertFalse(line.reopen)
        assertTrue(backInTheComposer(harness, "wake up"))
    }

    @Test
    fun `what is said of a resume that did not happen is the web's ways`() = runTest {
        // Web `resumeFailure` (`lib/sessionResume.ts`), each against the error the hub or the line gave.
        val unavailable = ApiError(409, code = "resume_unavailable", body = """{"error":"Session metadata missing path","code":"resume_unavailable"}""")
        val noMachine = ApiError(503, code = "no_machine_online", body = """{"error":"No machine online","code":"no_machine_online"}""")
        val refused = ApiError(500, code = "resume_failed", body = """{"error":"Archived fork is pending","code":"resume_failed"}""")
        val cases = listOf(
            Triple("resume_unavailable", unavailable, ResumeFailure.Unavailable as ResumeFailure),
            Triple("no_machine_online", noMachine, ResumeFailure.NoMachine),
            Triple("resume_failed", refused, ResumeFailure.Refused("Archived fork is pending")),
            Triple("unreachable", java.io.IOException("reset"), ResumeFailure.Unreachable),
        )
        for ((name, error, expected) in cases) {
            val harness = InteractionHarness(this, detail(active = false))
            harness.api.sendFailures += ApiError(409, code = "session_inactive")
            harness.api.resumeFailure = error
            harness.viewModel.start()
            harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

            var notice: ChatNotice? = null
            val collector = backgroundScope.async(start = CoroutineStart.UNDISPATCHED) {
                notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
            }
            harness.viewModel.setComposerText("wake up")
            harness.viewModel.sendMessage()
            collector.join()
            val line = assertNotNull(harness.viewModel.composerSendError.first { it != null }, name)

            assertEquals(ChatNotice.ResumeFailed(expected), notice, name)
            // Said over the composer, whose text is back; no row is left to say it on (web: the composer-restore path).
            assertEquals(SendErrorWords.Resume(expected), line.words, name)
            assertFalse(line.reopen, "$name: no action on a resume that failed")
            assertTrue(backInTheComposer(harness, "wake up"), name)
        }
    }

    // ---------------------------------------- a failed send: back to the composer, or a row in the thread --
    // The web's `useSendMessage.ts` `onError`: which sends go back to the composer and which stay as failed rows.

    /** The send left the thread and its text is in the composer (web `removeOptimisticMessage` + `setText`). */
    private suspend fun TestScope.backInTheComposer(harness: InteractionHarness, text: String): Boolean {
        harness.viewModel.composer.first { it.text == text }
        return rowsOf(harness).none { it.localId == "local-1" }
    }

    /** Nothing over the composer, the composer empty, and the send still in the thread as a failed row. */
    private suspend fun TestScope.staysAFailedRow(harness: InteractionHarness, text: String = "wake up") {
        testScheduler.advanceUntilIdle()
        assertEquals(null, harness.viewModel.composerSendError.value, "nothing over the composer: the row says it")
        harness.viewModel.composer.first { it.text.isEmpty() }
        assertEquals(MessageStatus.Failed, rowsOf(harness).first { it.localId == "local-1" }.status)
    }

    @Test
    fun `a send to a stopped session that the hub refused goes back to the composer with what the hub said`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendFailures += ApiError(500, code = "agent_busy", body = """{"error":"The agent is not taking messages","code":"agent_busy"}""")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        val heard = noticesOf(harness)

        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()

        // The text goes back, no row stays, and the line says what the error said — the hub's own sentence.
        val line = harness.viewModel.composerSendError.first { it != null }!!
        assertEquals(SendErrorWords.Own("The agent is not taking messages"), line.words)
        assertFalse(line.reopen)
        assertTrue(backInTheComposer(harness, "wake up"))
        settle()
        assertTrue(heard.isEmpty(), "nothing is said by a toast: $heard")
        assertTrue(harness.api.resumeCalls.value.isEmpty(), "no resume was tried: the refusal was no `session_inactive`")
    }

    @Test
    fun `a line failure is said in the line's own words, and one that says nothing in the page's`() = runTest {
        // (What a blank one makes of the page's fallback sentence is said where the words are: `ComposerSendErrorSpecimenTest`.)
        for ((error, said) in listOf(
            java.io.IOException("connection reset") to "connection reset",
            java.io.IOException(" ") to "",
        )) {
            val harness = InteractionHarness(this, detail(active = false))
            harness.api.sendFailures += error
            harness.viewModel.start()
            harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
            harness.viewModel.setComposerText("wake up")
            harness.viewModel.sendMessage()

            val line = harness.viewModel.composerSendError.first { it != null }!!
            assertEquals(SendErrorWords.Own(said), line.words, "$error")
            assertTrue(backInTheComposer(harness, "wake up"))
        }
    }

    @Test
    fun `a scheduled send that goes back brings its schedule with it`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendFailures += ApiError(500, body = """{"error":"Not now"}""")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setPendingSchedule(PendingSchedule.Absolute(1_000_000))
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()

        harness.viewModel.composerSendError.first { it != null }
        assertTrue(backInTheComposer(harness, "wake up"))
        assertEquals(PendingSchedule.Absolute(1_000_000), harness.viewModel.pendingSchedule.value)
    }

    @Test
    fun `a composer touched since the send keeps its text out - the send stays a failed row, and nothing is said over the composer`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.api.resumeResult = ResumeSessionResponse(sessionId = IX_SESSION)
        harness.api.resumeGate = CompletableDeferred()
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        harness.api.resumeCalls.first { it.isNotEmpty() }
        settle()

        // Typed behind the send meanwhile — and taken out again: still a touch (web `recordUserEdit`).
        harness.viewModel.onComposerChange("m", 1, 1)
        harness.viewModel.onComposerChange("", 0, 0)
        harness.api.sendFailures += ApiError(500, body = """{"error":"Not now"}""")
        harness.api.resumeGate!!.complete(Unit)
        settle()

        // The resumed session takes the request, which fails in its turn.
        harness.window().state.first { state -> state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Failed } }
        staysAFailedRow(harness)
    }

    @Test
    fun `a send with files stays a failed row - its preview lives on the row`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        // The pick brings the stopped session back (the hub refuses uploads to an
        // inactive one), so its resume is the one scripted to succeed…
        harness.api.resumeResult = ResumeSessionResponse(sessionId = IX_SESSION)
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.attachments.add(preparedShot())
        harness.awaitAttachmentsReady()
        // …and the send finds it stopped again (the process died meanwhile): the
        // resume that send asks for is the one that fails, and the row stays failed.
        harness.sessionStore.setDetail(detail(active = false))
        harness.api.resumeResult = null
        harness.api.resumeFailure = ApiError(503, code = "no_machine_online", body = """{"error":"No machine online","code":"no_machine_online"}""")
        harness.viewModel.setComposerText("see the screenshot")
        harness.viewModel.sendMessage()

        harness.window().state.first { state -> state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Failed } }
        staysAFailedRow(harness, "see the screenshot")
        // The row says the page's sentence for what kept it.
        assertEquals(ResumeFailure.NoMachine, harness.viewModel.sendResumeFailures.value["local-1"])
    }

    @Test
    fun `a send to a live session that fails stays a failed row with nothing over the composer`() = runTest {
        val harness = InteractionHarness(this, detail(active = true))
        harness.api.sendFailures += ApiError(500, body = """{"error":"The agent is not taking messages"}""")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()

        // The composer was free while the request was out — it may hold the next message — so nothing is put back (web).
        harness.window().state.first { state -> state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Failed } }
        staysAFailedRow(harness)
        // What the row says after "Not sent" is what the hub said, in its own words (web `apiErrorMessage`).
        assertEquals("The agent is not taking messages", harness.viewModel.sendFailures.value["local-1"])
    }

    @Test
    fun `a send the hub refuses as session_inactive on a live session goes back to the composer with Reopen`() = runTest {
        val harness = InteractionHarness(this, detail(active = true))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.api.resumeFailure = ApiError(503, code = "no_machine_online", body = """{"error":"No machine online","code":"no_machine_online"}""")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        val heard = noticesOf(harness)
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()

        // Web: `chat.sendError.sessionInactive` with its Reopen (the session can come back); the resume Android tried is the toast's.
        val line = harness.viewModel.composerSendError.first { it != null }!!
        assertEquals(SendErrorWords.Resume(ResumeFailure.SessionInactive), line.words)
        assertTrue(line.reopen)
        assertTrue(backInTheComposer(harness, "wake up"))
        settle()
        assertEquals(listOf(ChatNotice.ResumeFailed(ResumeFailure.NoMachine)), heard)
    }

    @Test
    fun `a retry that fails again stays a failed row - it left no composer`() = runTest {
        val harness = InteractionHarness(this, detail(active = true))
        harness.api.sendFailures += ApiError(500, body = """{"error":"Not now"}""")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        harness.window().state.first { state -> state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Failed } }

        // The session went meanwhile; the retry is refused as `session_inactive` and the resume fails.
        harness.sessionStore.setDetail(detail(active = false))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.api.resumeFailure = java.io.IOException("reset")
        val heard = noticesOf(harness)
        harness.viewModel.retryFailedMessage("local-1")
        harness.viewModel.sendResumeFailures.first { it.containsKey("local-1") }
        settle()

        staysAFailedRow(harness)
        assertEquals(listOf(ChatNotice.ResumeFailed(ResumeFailure.Unreachable)), heard)
    }

    @Test
    fun `a send the watchdog gave up on stays where it is`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendGate = CompletableDeferred()
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        settle()
        pass(10_001)
        assertEquals(MessageStatus.Failed, rowsOf(harness).first { it.localId == "local-1" }.status, "the watchdog spoke")
        assertEquals(listOf("local-1"), harness.api.sendsStopped.value, "the watchdog cancelled the wedged request")

        // Its row has said "Not sent" with no error suffix and stays in the thread (never pushed back to composer).
        assertEquals(MessageStatus.Failed, rowsOf(harness).first { it.localId == "local-1" }.status)
        assertEquals(null, harness.viewModel.sendFailures.value["local-1"])
        assertEquals(null, harness.viewModel.composerSendError.value)
        assertEquals("", harness.viewModel.composer.value.text)
    }

    @Test
    fun `the screen gone for good - a send that fails after it is handed back to no one`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val harness = InteractionHarness(this, detail(active = false), ownScope = scope)
        harness.api.sendGate = CompletableDeferred()
        harness.viewModel.start()
        harness.window()
        settle()
        harness.viewModel.setComposerText("out it goes")
        harness.viewModel.sendMessage()
        settle()

        harness.viewModel.stop()
        scope.cancel()
        advanceUntilIdle()
        harness.api.sendFailures += ApiError(500, body = """{"error":"Not now"}""")
        harness.api.sendGate!!.complete(Unit)
        advanceUntilIdle()

        assertEquals(MessageStatus.Failed, rowsOf(harness).first { it.localId == "local-1" }.status, "no composer to hand it back to: the row stays")
        assertEquals("", harness.viewModel.composer.value.text)
    }

    @Test
    fun `a send stopped while its session was coming back, and the resume failed - nothing is handed back`() = runTest {
        val harness = InteractionHarness(this, detail(active = false), withStoppedSends = true)
        val heard = noticesOf(harness)
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.api.resumeFailure = java.io.IOException("reset")
        harness.api.resumeGate = CompletableDeferred()
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        harness.api.resumeCalls.first { it.isNotEmpty() }
        settle()
        val row = harness.viewModel.waiting.value.let { listOfNotNull(it.inThread?.row) + it.inPanel }.first()
        harness.viewModel.cancelQueuedMessage(row.id)
        settle()

        harness.api.resumeGate!!.complete(Unit)
        settle()

        assertTrue(rowsOf(harness).isEmpty())
        assertEquals("", harness.viewModel.composer.value.text)
        assertEquals(null, harness.viewModel.composerSendError.value, "the user stopped it: there is nothing to restore or to report")
    }

    @Test
    fun `a reopen that works takes the line away`() = runTest {
        val harness = InteractionHarness(this, detail(active = true))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.api.resumeFailure = ApiError(503, code = "no_machine_online", body = """{"error":"No machine online","code":"no_machine_online"}""")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        harness.viewModel.composerSendError.first { it != null }

        harness.sessionStore.reopenResult = ReopenSessionResponse(sessionId = IX_SESSION, resumed = true)
        harness.viewModel.reopenSession(fromSendFailure = true)
        harness.sessionStore.calls.first { "reopen:$IX_SESSION" in it }
        harness.viewModel.composerSendError.first { it == null }
    }

    @Test
    fun `a send that goes clears the composer's line about the one that did not`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.api.resumeFailure = ApiError(503, code = "no_machine_online", body = """{"error":"No machine online","code":"no_machine_online"}""")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        harness.viewModel.composerSendError.first { it != null }

        // The session comes back on its own; the next send goes through, and the line goes with it (web `onSuccess`).
        harness.sessionStore.setDetail(detail(active = true))
        harness.api.sendFailures.clear()
        harness.viewModel.setComposerText("second try")
        harness.viewModel.sendMessage()
        assertNull(harness.viewModel.composerSendError.first { it == null })
    }

    @Test
    fun `reopen from the card clears it once the session reflects active`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        harness.viewModel.reopenCard.first { it.visible }

        harness.sessionStore.reopenResult = ReopenSessionResponse(sessionId = IX_SESSION, resumed = true)
        harness.viewModel.reopenSession()
        harness.sessionStore.calls.first { "reopen:$IX_SESSION" in it }
        harness.viewModel.reopenCard.first { !it.visible }
        // The session itself stays inactive in this fake — the explicit clear
        // (not the derive-side active flip) hid the card.
        assertFalse(harness.sessionStore.currentDetail(IX_SESSION)!!.active)
    }

    @Test
    fun `a new send attempt resets the reopen card state`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        harness.viewModel.reopenCard.first { it.visible }

        // The failure queue is drained: the next attempt succeeds, and its
        // entry clears the card even though the session is still inactive.
        harness.viewModel.setComposerText("second try")
        harness.viewModel.sendMessage()
        harness.viewModel.reopenCard.first { !it.visible }
        assertEquals(2, harness.api.sendCalls.value.size)
    }

    @Test
    fun `steered messages-consumed projects the badge onto the user block`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.viewModel.start()
        harness.viewModel.setComposerText("bend the turn")
        harness.viewModel.sendMessage()
        // Queue-by-default while thinking: the row sits uninvoked.
        harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Queued }
        }

        // The steer verdict lands as messages-consumed{steered:true}.
        harness.window().onMessageEvent(
            SyncEvent.MessagesConsumed(
                sessionId = IX_SESSION,
                localIds = listOf("local-1"),
                invokedAt = 2000,
                steered = true,
            ),
        )

        // End to end: SyncEvent → store → merge → normalize cache → reducer —
        // the user bubble carries the badge flag and the sent status.
        val state = harness.viewModel.uiState.first { s ->
            s.blocks.filterIsInstance<UserTextBlock>().any { it.steered }
        }
        val block = state.blocks.filterIsInstance<UserTextBlock>().single()
        assertEquals("sent", block.status)
        assertEquals("bend the turn", block.text)
        // And the row left the queued bar.
        assertTrue(harness.viewModel.queuedRows.first { it.isEmpty() }.isEmpty())
    }

    // --------------------------------------------------------- attachments --

    private fun preparedShot(id: String = "att-1", filename: String = "shot.jpg") = PreparedAttachment(
        id = id,
        filename = filename,
        mimeType = "image/jpeg",
        bytes = byteArrayOf(1, 2, 3),
        previewBytes = byteArrayOf(7, 7),
    )

    private suspend fun InteractionHarness.awaitAttachmentsReady() {
        viewModel.attachments.items.first { list ->
            list.isNotEmpty() && list.all { it.status == ComposerAttachmentStatus.Ready }
        }
    }

    private fun sharedBatch() = PendingShare("share-1", 1_000, "shared text", listOf(
        SharedFile("shared-1", "content://one", "one.jpg", status = SharedFileStatus.Ready),
        SharedFile("shared-2", "content://two", "two.jpg", status = SharedFileStatus.Ready),
    ))

    @Test fun `entering the share picker commits unsaved text before a superseding session migration`() = runTest {
        val harness = InteractionHarness(this)
        val vm = harness.viewModel
        vm.start()
        testScheduler.runCurrent()
        vm.setComposerText("latest keystrokes")
        assertNull(harness.drafts.map[IX_SESSION])
        vm.persistComposerDraft()
        harness.drafts.move(IX_SESSION, "replacement")
        assertEquals("latest keystrokes", harness.drafts.map["replacement"])
    }

    @Test fun `share waits for draft restore and handoff before allowing an explicit send`() = runTest {
        val harness = InteractionHarness(this)
        val vm = harness.viewModel
        val loadGate = CompletableDeferred<Unit>()
        val handoffGate = CompletableDeferred<Unit>()
        harness.drafts.map[IX_SESSION] = "existing draft"
        harness.drafts.loadGate = loadGate
        vm.start()
        vm.attachments.add(preparedShot("existing"))
        val prepared = mutableListOf<String>()
        val importing = async {
            vm.importShare(sharedBatch(), complete = { handoffGate.await() }) { file ->
                prepared += file.id
                PrepareResult.Ready(preparedShot(file.id, file.filename))
            }
        }
        testScheduler.runCurrent()
        assertTrue(vm.composer.value.isImportingShare)
        assertTrue(prepared.isEmpty())
        vm.sendMessage()
        assertTrue(harness.api.sendCalls.value.isEmpty())
        loadGate.complete(Unit)
        testScheduler.runCurrent()
        assertEquals("existing draft\nshared text", vm.composer.value.text)
        vm.sendMessage()
        assertTrue(harness.api.sendCalls.value.isEmpty(), "the inbox handoff has not committed yet")
        handoffGate.complete(Unit)
        assertNull(importing.await())
        vm.attachments.items.first { it.size == 3 && it.all { chip -> chip.status == ComposerAttachmentStatus.Ready } }
        assertTrue(harness.api.sendCalls.value.isEmpty(), "import never sends automatically")
        vm.sendMessage()
        val request = harness.api.sendCalls.first { it.isNotEmpty() }.single().second
        assertEquals("existing draft\nshared text", request.text)
        assertEquals(setOf("existing", "shared-1", "shared-2"), request.attachments!!.map { it.id }.toSet())
        vm.importShare(sharedBatch()) { error("already accepted share must not prepare again") }
        assertEquals(1, harness.api.sendCalls.value.size)
    }

    @Test fun `partial share failure and retry do not duplicate text or successful attachments`() = runTest {
        val harness = InteractionHarness(this)
        val vm = harness.viewModel
        harness.drafts.map[IX_SESSION] = "existing"
        vm.start()
        val prepared = mutableListOf<String>()
        val failure = vm.importShare(sharedBatch()) { file ->
            prepared += file.id
            if (file.id == "shared-2") PrepareResult.Unreadable(file.filename)
            else PrepareResult.Ready(preparedShot(file.id, file.filename))
        }
        assertEquals(ShareImportFailure("shared-2", SharedFileStatus.Unreadable), failure)
        vm.importShare(sharedBatch()) { file ->
            prepared += file.id
            PrepareResult.Ready(preparedShot(file.id, file.filename))
        }
        assertEquals(listOf("shared-1", "shared-2", "shared-2"), prepared)
        assertEquals("existing\nshared text", vm.composer.first { !it.isImportingShare }.text)
        assertEquals(setOf("shared-1", "shared-2"), vm.attachments.items.first { it.size == 2 }.map { it.id }.toSet())
        assertTrue(harness.api.sendCalls.value.isEmpty())
    }

    @Test fun `canceled import can resume on the same holder without replaying its text`() = runTest {
        val harness = InteractionHarness(this)
        val vm = harness.viewModel
        vm.start()
        val gate = CompletableDeferred<Unit>()
        val importing = launch {
            vm.importShare(sharedBatch()) { file ->
                gate.await()
                PrepareResult.Ready(preparedShot(file.id, file.filename))
            }
        }
        testScheduler.runCurrent()
        assertEquals("shared text", vm.composer.value.text)
        importing.cancel()
        importing.join()
        vm.importShare(sharedBatch()) { file -> PrepareResult.Ready(preparedShot(file.id, file.filename)) }
        assertEquals("shared text", vm.composer.first { !it.isImportingShare }.text)
        assertTrue(harness.api.sendCalls.value.isEmpty())
    }

    @Test
    fun `send rides ready attachments as wire metadata and the optimistic row carries them`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        harness.viewModel.attachments.add(preparedShot())
        harness.awaitAttachmentsReady()
        harness.viewModel.setComposerText("see the screenshot")
        harness.viewModel.sendMessage()

        val (_, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        val metadata = request.attachments!!.single()
        assertEquals("att-1", metadata.id)
        assertEquals("shot.jpg", metadata.filename)
        assertEquals("image/jpeg", metadata.mimeType)
        assertEquals(3L, metadata.size)
        assertEquals("/uploads/ok", metadata.path)
        assertTrue(metadata.previewUrl!!.startsWith("data:image/jpeg;base64,"))
        assertNull(request.scheduledAt)

        // The optimistic row carries the attachments — thumbnails render
        // before the SSE echo replaces it.
        val row = harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Sent }
        }.messages.single()
        val normalized = normalizeDecryptedMessage(row.wire) as NormalizedMessage.User
        assertEquals(listOf("shot.jpg"), normalized.attachments?.map { it.filename })

        // The tray was consumed by the send (items is derived — await it).
        harness.viewModel.attachments.items.first { it.isEmpty() }
    }

    @Test
    fun `attachments-only send posts empty text (wire allows text OR attachments)`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        harness.viewModel.attachments.add(preparedShot())
        harness.awaitAttachmentsReady()
        harness.viewModel.sendMessage()

        val (_, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        assertEquals("", request.text)
        assertEquals(1, request.attachments!!.size)
    }

    @Test
    fun `send refuses while an attachment upload is unsettled`() = runTest {
        val harness = InteractionHarness(this)
        harness.api.uploadGate = CompletableDeferred()
        harness.viewModel.start()

        val notices = mutableListOf<ChatNotice>()
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().collect { notices += it.notice }
        }

        harness.viewModel.attachments.add(preparedShot())
        harness.api.uploadCalls.first { it.isNotEmpty() } // parked on the gate
        harness.viewModel.setComposerText("hold on")
        harness.viewModel.sendMessage()
        testScheduler.runCurrent()
        collector.cancel()

        // Nothing is said: the web's send is simply disabled until every chip is ready (`attachmentsReady`).
        assertTrue(notices.isEmpty())
        assertTrue(harness.api.sendCalls.value.isEmpty())
        // The draft text and the chip both survive the refused send.
        assertEquals("hold on", harness.viewModel.composer.first { it.text.isNotEmpty() }.text)
        assertEquals(1, harness.viewModel.attachments.items.first { it.isNotEmpty() }.size)

        // Once the upload settles, the same send goes through with metadata.
        harness.api.uploadGate!!.complete(Unit)
        harness.awaitAttachmentsReady()
        harness.viewModel.sendMessage()
        val (_, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        assertEquals("hold on", request.text)
        assertEquals(1, request.attachments!!.size)
    }

    @Test
    fun `failed send retry re-sends the same attachments from the wire row`() = runTest {
        val harness = InteractionHarness(this)
        harness.api.sendFailures += RuntimeException("boom")
        harness.viewModel.start()

        harness.viewModel.attachments.add(preparedShot())
        harness.awaitAttachmentsReady()
        harness.viewModel.setComposerText("try again")
        harness.viewModel.sendMessage()
        harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Failed }
        }

        harness.viewModel.retryFailedMessage("local-1")
        harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Sent }
        }

        val requests = harness.api.sendCalls.value.map { it.second }
        assertEquals(2, requests.size)
        // Attachments round-tripped through the optimistic row's wire JSON.
        assertEquals(requests[0].attachments, requests[1].attachments)
        assertEquals("/uploads/ok", requests[1].attachments!!.single().path)
    }

    @Test
    fun `removing a ready chip deletes the hub upload and discard drops the rest`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        harness.viewModel.attachments.add(preparedShot(id = "att-1", filename = "a.jpg"))
        harness.awaitAttachmentsReady()
        harness.viewModel.attachments.remove("att-1")
        harness.api.deleteUploadCalls.first { it.size == 1 }
        harness.viewModel.attachments.items.first { it.isEmpty() }

        // Un-sent leftovers are discarded when the screen goes away for good.
        harness.viewModel.attachments.add(preparedShot(id = "att-2", filename = "b.jpg"))
        harness.awaitAttachmentsReady()
        harness.viewModel.discardAttachments()
        harness.api.deleteUploadCalls.first { it.size == 2 }
        harness.viewModel.attachments.items.first { it.isEmpty() }
    }

    // ---------------------------------------------------------- queued bar --

    /** Server-echoed queued row (id != localId, explicit `invokedAt: null`). */
    private fun queuedServerRow(
        id: String,
        localId: String,
        text: String,
        scheduledAt: Long? = null,
    ): DecryptedMessage =
        DecryptedMessage(
            id = id,
            seq = 7,
            localId = localId,
            createdAt = 500,
            invokedAt = OptionalField.Present(null),
            scheduledAt = scheduledAt,
            content = buildJsonObject {
                put("role", "user")
                putJsonObject("content") {
                    put("type", "text")
                    put("text", text)
                }
            },
        )

    @Test
    fun `queued cancel invoked-race ingests the authoritative row as sent`() = runTest {
        // The agent works, so the row waits in the panel; free, the thread would show it.
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.viewModel.start()
        val window = harness.window()
        window.ingestSseMessages(
            listOf(app.hapi.protocol.window.WindowMessage(queuedServerRow("srv-1", "l-1", "queued text"))),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-1" && it.canAct } }

        harness.api.cancelResult = CancelMessageResponse(
            status = "invoked",
            message = queuedServerRow("srv-1", "l-1", "queued text")
                .copy(invokedAt = OptionalField.Present(900)),
        )
        harness.viewModel.cancelQueuedMessage("srv-1")

        harness.viewModel.queuedRows.first { it.isEmpty() }
        val row = window.state.first { state ->
            state.messages.any { it.localId == "l-1" && it.status == MessageStatus.Sent }
        }.messages.single { it.localId == "l-1" }
        assertEquals(900L, row.invokedAtOrNull)
        assertEquals(listOf("srv-1"), harness.api.cancelCalls.value)
    }

    /** The ⚡ and the ↑ a waiting row offers in [session] (web `canSteerRow` and `canDeliverNowRow`). */
    private suspend fun TestScope.rowActions(session: Session, scheduledAt: Long? = null): Pair<Boolean, Boolean> {
        val harness = InteractionHarness(this, session)
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(app.hapi.protocol.window.WindowMessage(queuedServerRow("srv-row", "l-row", "waiting", scheduledAt))),
        )
        val model = harness.viewModel.waiting.first { model -> drawnRows(model).any { it.id == "srv-row" && it.canAct } }
        val row = drawnRows(model).single { it.id == "srv-row" }
        return row.canSteer to row.canDeliverNow
    }

    /** The rows the model holds, in the thread and in the panel. */
    private fun drawnRows(model: WaitingModel): List<QueuedRowUi> =
        listOfNotNull(model.inThread?.row) + model.inPanel

    private fun Session.withMetadata(transform: (SessionMetadata) -> SessionMetadata): Session =
        copy(metadata = metadata?.let(transform))

    @Test
    fun `a waiting row offers steer and send now as the web's rules do`() = runTest {
        val steerable = AgentState(steeringActive = true)

        // While a turn is being dispatched there is no ↑, and no ⚡ unless the flavour has one to steer into.
        assertEquals(false to false, rowActions(detail(thinking = true)))
        // Claude, Codex and OpenCode steer once their CLI says the turn takes it.
        assertEquals(true to false, rowActions(detail(thinking = true, agentState = steerable)))
        assertEquals(true to false, rowActions(detail(flavor = "codex", thinking = true, agentState = steerable)))
        // Pi needs no word from its CLI.
        assertEquals(true to false, rowActions(detail(flavor = "pi", thinking = true)))
        // A flavour without steering never offers it, however busy.
        assertEquals(false to false, rowActions(detail(flavor = "dsh", thinking = true, agentState = steerable)))
        assertEquals(false to false, rowActions(detail(flavor = "copilot", thinking = true, agentState = steerable)))
        // Aggy and Cursor steer on ACP sessions only.
        assertEquals(false to false, rowActions(detail(flavor = "agy", thinking = true, agentState = steerable)))
        assertEquals(true to false, rowActions(
            detail(flavor = "agy", thinking = true, agentState = steerable).withMetadata { it.copy(agyProtocol = "acp") },
        ))
        assertEquals(true to false, rowActions(detail(flavor = "cursor", thinking = true, agentState = steerable)))
        assertEquals(false to false, rowActions(
            detail(flavor = "cursor", thinking = true, agentState = steerable).withMetadata { it.copy(cursorSessionProtocol = "stream-json") },
        ))
        // Driven from a terminal alone: no ⚡ even then.
        assertEquals(false to false, rowActions(detail(thinking = true, agentState = AgentState(steeringActive = true, controlledByUser = true))))

        // Nothing being dispatched — an abort left the row behind: ↑ sends it now.
        assertEquals(false to true, rowActions(detail()))
        assertEquals(false to true, rowActions(detail(active = false)))
        // A send whose time has passed waits like any other message.
        assertEquals(false to true, rowActions(detail(), scheduledAt = 500))
        // Not where another client may be driving the session as well.
        assertEquals(false to false, rowActions(
            detail().withMetadata { it.copy(capabilities = SessionCapabilities(concurrentClients = true)) },
        ))
    }

    private fun waitingRow(id: String, localId: String, text: String, scheduledAt: Long? = null) =
        app.hapi.protocol.window.WindowMessage(queuedServerRow(id, localId, text, scheduledAt))

    @Test
    fun `while the agent is free the first message on its way is in the thread and the rest behind the tab`() = runTest {
        val harness = InteractionHarness(this, detail())
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(waitingRow("t-1", "l-1", "first"), waitingRow("t-2", "l-2", "second"), waitingRow("t-3", "l-3", "later", 50_000)),
        )

        val ids = listOf("t-2", "t-3")
        val model = harness.viewModel.waiting.first {
            it.inThread?.row?.let { r -> r.id == "t-1" && r.canAct } == true && it.inPanel.map { row -> row.id } == ids
        }
        // The thread's row is the first in line, drawn as a prompt is.
        assertEquals("first", model.inThread?.row?.text)
        assertEquals("first", model.inThread?.block?.text)
        assertEquals("l-1", model.inThread?.block?.localId)
        assertEquals(SendPhase.Sending, model.inThread?.phase)
        // It was already waiting when the conversation opened: it did not arrive, it is there.
        assertFalse(model.inThread?.arrived == true)
        // The rest is the panel's, waiting ones first; the screen reads them as one.
        assertEquals(listOf("t-2", "t-3"), model.inPanel.map { it.id })
        harness.viewModel.queuedRows.first { rows -> rows.map { it.id } == ids }
    }

    @Test
    fun `while the agent works everything on its way waits in the panel, and the first rises into the thread when it turns free`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.viewModel.start()
        harness.window().ingestSseMessages(listOf(waitingRow("t-1", "l-1", "first"), waitingRow("t-2", "l-2", "second")))

        val busy = harness.viewModel.waiting.first { model -> model.inPanel.size == 2 && model.inPanel.all { it.canAct } }
        assertNull(busy.inThread)
        assertTrue(busy.inPanel.none { it.parked })

        harness.sessionStore.updateDetailLocal(IX_SESSION) { it.copy(thinking = false) }
        val free = harness.viewModel.waiting.first { it.inThread?.row?.id == "t-1" }
        // It left the panel for the thread: it arrives.
        assertTrue(free.inThread?.arrived == true)
        assertEquals(listOf("t-2"), free.inPanel.map { it.id })

        // The hub reports a session as thinking from the moment a prompt is
        // queued on it: the row shown stays until the agent takes it, whatever
        // the agent does meanwhile.
        harness.sessionStore.updateDetailLocal(IX_SESSION) { it.copy(thinking = true) }
        testScheduler.advanceUntilIdle()
        assertEquals("t-1", harness.viewModel.waiting.value.inThread?.row?.id)
        assertEquals(listOf("t-2"), harness.viewModel.waiting.value.inPanel.map { it.id })

        // Taken: its time in the thread is over. The agent works, so the next in line waits in the panel.
        harness.window().markConsumed(listOf("l-1"), 700)
        val taken = harness.viewModel.waiting.first { it.inThread == null && it.inPanel.map { r -> r.id } == listOf("t-2") }
        // Free: it rises into the thread, and arrives.
        harness.sessionStore.updateDetailLocal(IX_SESSION) { it.copy(thinking = false) }
        val next = harness.viewModel.waiting.first { it.inThread?.row?.id == "t-2" }
        assertTrue(next.inThread?.arrived == true)
        assertTrue(next.inPanel.isEmpty())
    }

    @Test
    fun `a message the free agent has not taken for a moment and a half is parked, and an offline session's is sent by reopening it`() = runTest {
        var clock = 1_000L
        val harness = InteractionHarness(this, detail(), clock = { clock })
        harness.viewModel.start()
        harness.window().ingestSseMessages(listOf(waitingRow("p-1", "lp-1", "left behind")))
        harness.viewModel.waiting.first { it.inThread?.row?.let { r -> r.id == "p-1" && r.canAct } == true }
        // Let the t=0 SSE handshake reach Connected before advancing the wall clock.
        testScheduler.runCurrent()
        assertFalse(harness.viewModel.waiting.value.inThread?.row?.parked == true)

        // The wait is up: the scheduler's time for the wait, the clock for the row.
        clock += 1_600
        testScheduler.advanceTimeBy(1_600)
        testScheduler.runCurrent()
        val parked = harness.viewModel.waiting.first { it.inThread?.row?.parked == true }
        assertEquals(SendPhase.Parked, parked.inThread?.phase)
        assertTrue(parked.inThread?.row?.canDeliverNow == true)
        assertFalse(parked.inThread?.row?.resumeToSend == true)

        // The session is not there to take it: sending it resumes the session,
        // whose queue then goes out.
        harness.sessionStore.updateDetailLocal(IX_SESSION) { it.copy(active = false) }
        harness.viewModel.waiting.first { it.inThread?.row?.resumeToSend == true }
        harness.viewModel.deliverQueuedMessageNow("p-1")
        harness.sessionStore.calls.first { calls -> calls.any { it == "reopen:$IX_SESSION" } }
        testScheduler.advanceUntilIdle()
        assertEquals(1, harness.sessionStore.calls.value.count { it.startsWith("reopen") })
        assertTrue(harness.api.deliverNowCalls.value.isEmpty())
    }

    @Test
    fun `a failed send's row hands its text to an empty composer or goes`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        val window = harness.window()
        fun failed(id: String, text: String) =
            app.hapi.protocol.window.buildOptimisticMessage(id, text, createdAt = 500).copy(status = MessageStatus.Failed)
        window.ingestSseMessages(listOf(failed("f-1", "try again")))
        window.ingestSseMessages(listOf(failed("f-2", "and this")))
        testScheduler.advanceUntilIdle()

        // A draft already in the composer is the user's: the row stays.
        harness.viewModel.setComposerText("typing")
        harness.viewModel.editFailedMessage("f-1")
        val notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        assertEquals(ChatNotice.QueuedEditKeptDraft, notice)
        assertTrue(window.state.value.messages.any { it.localId == "f-1" })

        harness.viewModel.setComposerText("")
        harness.viewModel.editFailedMessage("f-1")
        harness.viewModel.composer.first { it.text == "try again" }
        testScheduler.advanceUntilIdle()
        assertTrue(window.state.value.messages.none { it.localId == "f-1" })

        harness.viewModel.dropFailedMessage("f-2")
        window.state.first { state -> state.messages.none { it.localId == "f-2" } }

        // A send that fails says why on its row, until the row is gone.
        harness.api.sendFailures.add(java.io.IOException("hub unreachable"))
        harness.viewModel.setComposerText("hello?")
        harness.viewModel.sendMessage()
        harness.viewModel.sendFailures.first { failures -> failures["local-1"] == "hub unreachable" }
        harness.viewModel.dropFailedMessage("local-1")
        harness.viewModel.sendFailures.first { failures -> "local-1" !in failures }
    }

    @Test
    fun `send now posts and an invoked answer reconciles a missed consume`() = runTest {
        val harness = InteractionHarness(this, detail())
        harness.viewModel.start()
        val window = harness.window()
        window.ingestSseMessages(
            listOf(app.hapi.protocol.window.WindowMessage(queuedServerRow("srv-12", "l-12", "send me now"))),
        )
        harness.viewModel.waiting.first { it.inThread?.row?.let { row -> row.id == "srv-12" && row.canDeliverNow } == true }

        harness.api.deliverNowResult = DeliverQueuedMessageNowResponse(
            status = "invoked",
            message = queuedServerRow("srv-12", "l-12", "send me now").copy(invokedAt = OptionalField.Present(960)),
        )
        harness.viewModel.deliverQueuedMessageNow("srv-12")

        val row = window.state.first { state ->
            state.messages.any { it.localId == "l-12" && it.invokedAtOrNull == 960L }
        }.messages.single { it.localId == "l-12" }
        assertNotNull(row)
        assertEquals(listOf("srv-12"), harness.api.deliverNowCalls.value)
    }

    @Test
    fun `send now with no runner to take the row says so and leaves it waiting`() = runTest {
        val harness = InteractionHarness(this, detail())
        harness.viewModel.start()
        val window = harness.window()
        window.ingestSseMessages(
            listOf(app.hapi.protocol.window.WindowMessage(queuedServerRow("srv-13", "l-13", "send me later"))),
        )
        harness.viewModel.waiting.first { it.inThread?.row?.let { row -> row.id == "srv-13" && row.canDeliverNow } == true }

        harness.api.deliverNowResult = DeliverQueuedMessageNowResponse(status = "unavailable")
        harness.viewModel.deliverQueuedMessageNow("srv-13")

        val notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        assertEquals(ChatNotice.DeliverNowUnavailable, notice)
        testScheduler.advanceUntilIdle()
        // The row is where it was, and can be acted on again.
        val row = harness.viewModel.waiting.value.inThread?.row?.takeIf { it.id == "srv-13" } ?: error("the row left the thread")
        assertTrue(row.canAct && row.canDeliverNow)
        assertEquals(listOf("srv-13"), harness.api.deliverNowCalls.value)
    }

    @Test
    fun `a send still ahead of its time is not sent by hand`() = runTest {
        val harness = InteractionHarness(this, detail())
        harness.viewModel.start()
        // The fixture clock reads 1_000: this one is 49 seconds ahead.
        harness.window().ingestSseMessages(
            listOf(app.hapi.protocol.window.WindowMessage(queuedServerRow("srv-14", "l-14", "at noon", scheduledAt = 50_000))),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-14" && it.canAct } }

        harness.viewModel.deliverQueuedMessageNow("srv-14")
        testScheduler.advanceUntilIdle()
        assertTrue(harness.api.deliverNowCalls.value.isEmpty())
    }

    @Test
    fun `steer posts and an invoked answer reconciles a missed consume`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true, agentState = AgentState(steeringActive = true)))
        harness.viewModel.start()
        val window = harness.window()
        window.ingestSseMessages(
            listOf(app.hapi.protocol.window.WindowMessage(queuedServerRow("srv-2", "l-2", "steer me"))),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-2" && it.canSteer } }

        harness.api.steerResult = SteerQueuedMessageResponse(
            status = "invoked",
            message = queuedServerRow("srv-2", "l-2", "steer me").copy(invokedAt = OptionalField.Present(950)),
        )
        harness.viewModel.steerQueuedMessage("srv-2")

        val row = window.state.first { state ->
            state.messages.any { it.localId == "l-2" && it.invokedAtOrNull == 950L }
        }.messages.single { it.localId == "l-2" }
        assertNotNull(row)
        assertEquals(listOf("srv-2"), harness.api.steerCalls.value)
    }

    @Test
    fun `edit cancels and prefills the composer`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(app.hapi.protocol.window.WindowMessage(queuedServerRow("srv-3", "l-3", "edit me"))),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-3" } }

        harness.viewModel.editQueuedMessage("srv-3")
        harness.viewModel.composer.first { it.text == "edit me" }
        assertEquals(listOf("srv-3"), harness.api.cancelCalls.value)
    }

    // ------------------------------------------------------ scheduled send --

    @Test
    fun `scheduled send resolves the preset at the send instant and clears the pick`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        harness.viewModel.setComposerText("later please")
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+30m"))
        assertEquals(PendingSchedule.Preset("+30m"), harness.viewModel.pendingSchedule.value)
        harness.viewModel.sendMessage()

        val (_, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        // The now() fixture is 1_000 — a preset anchors to the Send tap.
        assertEquals(1_801_000L, request.scheduledAt)
        assertEquals("queue", request.deliveryMode)
        assertNull(harness.viewModel.pendingSchedule.value)

        val row = harness.window().state.first { state ->
            state.messages.any { it.localId == "local-1" && it.status == MessageStatus.Sent }
        }.messages.single()
        assertEquals(1_801_000L, row.wire.scheduledAt)
    }

    @Test
    fun `pending schedule downgrades a steer long-press to durable queue`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.viewModel.start()

        harness.viewModel.setComposerText("steer later")
        harness.viewModel.setPendingSchedule(PendingSchedule.Absolute(50_000))
        harness.viewModel.sendMessage(steer = true)

        val (_, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        assertEquals(50_000L, request.scheduledAt)
        // The wire forbids scheduledAt + steer; the web forces the send
        // intent to 'default' while a schedule is pending.
        assertEquals("queue", request.deliveryMode)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `absolute pending pick auto-clears on the virtual clock and presets never do`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        // now() fixture is 1_000 → this pick is 4_000 ms out.
        harness.viewModel.setPendingSchedule(PendingSchedule.Absolute(5_000))
        assertEquals(PendingSchedule.Absolute(5_000), harness.viewModel.pendingSchedule.value)
        testScheduler.advanceTimeBy(3_999)
        testScheduler.runCurrent()
        assertEquals(PendingSchedule.Absolute(5_000), harness.viewModel.pendingSchedule.value)
        testScheduler.advanceTimeBy(2)
        testScheduler.runCurrent()
        assertNull(harness.viewModel.pendingSchedule.value)

        // Presets are send-relative; they never expire on a timer.
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+5m"))
        testScheduler.advanceTimeBy(60_000_000)
        testScheduler.runCurrent()
        assertEquals(PendingSchedule.Preset("+5m"), harness.viewModel.pendingSchedule.value)
    }

    @Test
    fun `within-grace past absolute pick clears immediately`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        // 500 < now() = 1_000, but within the 30 s validation grace: the
        // web's `remaining <= 0` branch clears it the moment it is picked.
        harness.viewModel.setPendingSchedule(PendingSchedule.Absolute(500))
        assertNull(harness.viewModel.pendingSchedule.value)
    }

    @Test
    fun `edit of a scheduled queued row re-arms the pending schedule`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(
                app.hapi.protocol.window.WindowMessage(
                    queuedServerRow("srv-4", "l-4", "scheduled edit", scheduledAt = 99_999),
                ),
            ),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-4" } }

        harness.viewModel.editQueuedMessage("srv-4")
        harness.viewModel.composer.first { it.text == "scheduled edit" }
        assertEquals(PendingSchedule.Absolute(99_999), harness.viewModel.pendingSchedule.value)
        assertEquals(listOf("srv-4"), harness.api.cancelCalls.value)
    }

    @Test
    fun `edit of an unscheduled row clears any pending pick`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(app.hapi.protocol.window.WindowMessage(queuedServerRow("srv-5", "l-5", "plain edit"))),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-5" } }
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+1h"))

        // The web restores unconditionally (computeEditPendingSchedule(null)
        // → null), so the re-send goes out immediately.
        harness.viewModel.editQueuedMessage("srv-5")
        harness.viewModel.composer.first { it.text == "plain edit" }
        harness.viewModel.pendingSchedule.first { it == null }
    }

    @Test
    fun `edit drops the schedule restore while attachments sit in the tray`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(
                app.hapi.protocol.window.WindowMessage(
                    queuedServerRow("srv-6", "l-6", "with tray", scheduledAt = 77_777),
                ),
            ),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-6" } }
        // Any chip (even mid-upload) blocks the restore: the clock button is
        // disabled with a non-empty tray, so an armed pick would be invisible
        // and un-clearable, and the send would trip the scheduled+attachments
        // wire invariant.
        harness.viewModel.attachments.add(preparedShot())

        // Subscribe before the edit so the zero-replay event flow keeps it: nothing is said of the
        // schedule that was not put back (web `computeEditPendingSchedule`).
        val notices = mutableListOf<ChatNotice>()
        val collector = launch { harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().collect { notices += it.notice } }
        harness.viewModel.editQueuedMessage("srv-6")
        harness.viewModel.composer.first { it.text == "with tray" }
        assertNull(harness.viewModel.pendingSchedule.value)
        testScheduler.runCurrent()
        collector.cancel()
        assertTrue(notices.isEmpty())
    }

    @Test
    fun `edit keeps a schedule pick re-made while the edit is in flight`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(
                app.hapi.protocol.window.WindowMessage(
                    queuedServerRow("srv-7", "l-7", "mid-flight pick", scheduledAt = 88_888),
                ),
            ),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-7" } }

        // The edit snapshots the pick at tap time (null); the operator
        // re-picks on the clock while the cancel round-trip is in flight.
        harness.viewModel.editQueuedMessage("srv-7")
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+1h"))

        harness.viewModel.composer.first { it.text == "mid-flight pick" }
        assertEquals(PendingSchedule.Preset("+1h"), harness.viewModel.pendingSchedule.value)
    }

    @Test
    fun `a scheduled clear queues instead of the concurrent shortcut`() = runTest {
        val concurrent = detail().copy(
            metadata = SessionMetadata(
                path = "/repo/app", host = "devbox", flavor = "claude",
                capabilities = SessionCapabilities(concurrentClients = true),
            ),
        )
        val harness = InteractionHarness(this, concurrent)
        harness.viewModel.start()

        harness.viewModel.setComposerText("/clear")
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+5m"))
        harness.viewModel.sendMessage()

        // With a schedule pending the /clear goes out as a queued scheduled
        // message (web gates the shortcut on scheduledAt == null); the fake's
        // clearConversation throws, so a regression would surface as no send.
        val (_, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        assertNotNull(request.scheduledAt)
        assertEquals("queue", request.deliveryMode)
    }

    // ------------------------------------------- schedule x attachments gate --

    @Test
    fun `schedule picks are rejected while attachments sit in the tray`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        // The open-picker scenario: the panel stays interactive after "+"
        // drops a chip; the ViewModel transition — not the disabled clock
        // button — must refuse to arm over the tray.
        harness.viewModel.attachments.add(preparedShot())
        harness.awaitAttachmentsReady()

        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+30m"))
        assertNull(harness.viewModel.pendingSchedule.value)
        harness.viewModel.setPendingSchedule(PendingSchedule.Absolute(999_999))
        assertNull(harness.viewModel.pendingSchedule.value)

        // Clearing stays allowed over a non-empty tray (it only disarms).
        harness.viewModel.setPendingSchedule(null)
        assertNull(harness.viewModel.pendingSchedule.value)

        // A rejected pick never leaks into the attachment send.
        harness.viewModel.setComposerText("plain attachment send")
        harness.viewModel.sendMessage()
        val (_, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        assertNull(request.scheduledAt)
        assertEquals(1, request.attachments?.size)
    }

    @Test
    fun `a scheduled send over tray chips blocks before consuming the draft or uploads`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        harness.viewModel.setComposerText("with chips")
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+5m"))
        // The reverse order (pick armed first, chip lands after — share
        // import or the still-open panel) must refuse BEFORE the draft
        // clears or the tray consumes, keeping both recoverable instead of
        // crashing later on the wire invariant.
        harness.viewModel.attachments.add(preparedShot())
        harness.awaitAttachmentsReady()

        val notices = mutableListOf<ChatNotice>()
        val collector = launch { harness.viewModel.events.collect { if (it is ChatEvent.Notice) notices += it.notice } }
        testScheduler.runCurrent()
        harness.viewModel.sendMessage()
        testScheduler.runCurrent()
        collector.cancel()

        // The clock is disabled with chips on the tray, as the web's is; the guard behind it says nothing either.
        assertTrue(notices.isEmpty())
        assertEquals("with chips", harness.viewModel.composer.value.text)
        assertEquals(PendingSchedule.Preset("+5m"), harness.viewModel.pendingSchedule.value)
        assertTrue(harness.api.sendCalls.value.isEmpty())
        assertEquals(1, harness.viewModel.attachments.items.value.size, "the refused send must not consume the chip")
    }

    // ---------------------------------------------- schedule serialization --

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `rapid consecutive absolute picks keep only the newest expiry alive`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        // now() fixture is 1_000 → first pick fires at t+4_000, second at
        // t+8_000. Registration is one critical section: the second apply
        // always observes and cancels the first timer, and the revision
        // guard is the second layer if it ever raced through.
        harness.viewModel.setPendingSchedule(PendingSchedule.Absolute(5_000))
        harness.viewModel.setPendingSchedule(PendingSchedule.Absolute(9_000))
        assertEquals(PendingSchedule.Absolute(9_000), harness.viewModel.pendingSchedule.value)

        testScheduler.advanceTimeBy(4_000)
        testScheduler.runCurrent()
        assertEquals(PendingSchedule.Absolute(9_000), harness.viewModel.pendingSchedule.value)

        testScheduler.advanceTimeBy(4_001)
        testScheduler.runCurrent()
        assertNull(harness.viewModel.pendingSchedule.value)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    @Test
    fun `a preset picked after a restored absolute survives the restore's deadline`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(
                app.hapi.protocol.window.WindowMessage(
                    queuedServerRow("srv-8", "l-8", "stale deadline", scheduledAt = 5_000),
                ),
            ),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-8" } }

        // The edit re-arms the row's absolute pick (deadline t+4_000), then
        // the operator re-picks a preset. The restored pick's timer must not
        // clear the newer preset at its deadline — the review's "next Send
        // goes out immediately despite the newer preset" symptom.
        harness.viewModel.editQueuedMessage("srv-8")
        harness.viewModel.pendingSchedule.first { it == PendingSchedule.Absolute(5_000) }
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+5m"))

        testScheduler.advanceTimeBy(4_100)
        testScheduler.runCurrent()
        assertEquals(PendingSchedule.Preset("+5m"), harness.viewModel.pendingSchedule.value)

        // And the send under it still resolves the preset, not immediate.
        harness.viewModel.setComposerText("still scheduled")
        harness.viewModel.sendMessage()
        val (_, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        assertNotNull(request.scheduledAt)
    }

    @Test
    fun `edit restore loses to a pick and explicit clear made mid-flight`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(
                app.hapi.protocol.window.WindowMessage(
                    queuedServerRow("srv-9", "l-9", "pick then clear", scheduledAt = 99_999),
                ),
            ),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-9" } }

        // Edit taps with no pending pick; while the cancel round-trip hangs,
        // the operator picks a preset and explicitly clears it. The slot is
        // null again — value equality would call it "unchanged" and restore
        // the row's old schedule over the explicit clear.
        harness.api.cancelGate = CompletableDeferred()
        harness.viewModel.editQueuedMessage("srv-9")
        testScheduler.runCurrent()
        assertEquals(listOf("srv-9"), harness.api.cancelCalls.value)
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+1h"))
        harness.viewModel.setPendingSchedule(null)
        harness.api.cancelGate!!.complete(Unit)

        harness.viewModel.composer.first { it.text == "pick then clear" }
        testScheduler.runCurrent()
        assertNull(harness.viewModel.pendingSchedule.value)
    }

    @Test
    fun `edit restore loses to a clear and same-preset reselection made mid-flight`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        harness.window().ingestSseMessages(
            listOf(
                app.hapi.protocol.window.WindowMessage(
                    queuedServerRow("srv-10", "l-10", "reselect same", scheduledAt = 88_888),
                ),
            ),
        )
        harness.viewModel.queuedRows.first { rows -> rows.any { it.id == "srv-10" } }

        // The slot starts AND ends at Preset("+1h") — value equal — but the
        // clear→reselect interactions in between are newer than the Edit
        // tap, so the revision must keep the restore off the slot.
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+1h"))
        harness.viewModel.editQueuedMessage("srv-10")
        harness.viewModel.setPendingSchedule(null)
        harness.viewModel.setPendingSchedule(PendingSchedule.Preset("+1h"))

        harness.viewModel.composer.first { it.text == "reselect same" }
        testScheduler.runCurrent()
        assertEquals(PendingSchedule.Preset("+1h"), harness.viewModel.pendingSchedule.value)
    }

    // --------------------------------------------------------- permissions --

    private fun approvedBodies(harness: InteractionHarness): List<String> =
        harness.api.approveCalls.value.map { (_, body) -> HapiJson.encodeToString(body) }

    @Test
    fun `claude approve bodies match the web PermissionFooter exactly`() = runTest {
        val requests = mapOf(
            "r-allow" to bashRequest(),
            "r-session" to bashRequest("git push"),
            "r-edits" to AgentStateRequest(tool = "Edit", arguments = buildJsonObject { put("file_path", "/a") }),
            "r-deny" to bashRequest(),
        )
        val harness = InteractionHarness(this, detail(flavor = "claude", agentState = AgentState(requests = requests)))
        harness.viewModel.start()

        harness.viewModel.resolvePermission("r-allow", PermissionAction.Allow)
        harness.api.approveCalls.first { it.size == 1 }
        harness.viewModel.resolvePermission("r-session", PermissionAction.AllowForSession)
        harness.api.approveCalls.first { it.size == 2 }
        harness.viewModel.resolvePermission("r-edits", PermissionAction.AllowAllEdits)
        harness.api.approveCalls.first { it.size == 3 }
        harness.viewModel.resolvePermission("r-deny", PermissionAction.Deny)
        harness.api.denyCalls.first { it.size == 1 }

        assertEquals(
            listOf(
                """{}""",
                """{"allowTools":["Bash(git push)"]}""",
                """{"mode":"acceptEdits"}""",
            ),
            approvedBodies(harness),
        )
        assertEquals(listOf("r-deny" to null), harness.api.denyCalls.value)
    }

    @Test
    fun `codex family approve and abort bodies use decisions`() = runTest {
        val requests = mapOf(
            "r-yes" to AgentStateRequest(tool = "CodexBash", arguments = buildJsonObject { put("command", "ls") }),
            "r-yes-session" to AgentStateRequest(tool = "CodexBash"),
            "r-abort" to AgentStateRequest(tool = "CodexBash"),
        )
        val harness = InteractionHarness(this, detail(flavor = "codex", agentState = AgentState(requests = requests)))
        harness.viewModel.start()

        harness.viewModel.resolvePermission("r-yes", PermissionAction.Allow)
        harness.api.approveCalls.first { it.size == 1 }
        harness.viewModel.resolvePermission("r-yes-session", PermissionAction.AllowForSession)
        harness.api.approveCalls.first { it.size == 2 }
        harness.viewModel.resolvePermission("r-abort", PermissionAction.Abort)
        harness.api.denyCalls.first { it.size == 1 }

        assertEquals(
            listOf(
                """{"decision":"approved"}""",
                """{"decision":"approved_for_session"}""",
            ),
            approvedBodies(harness),
        )
        assertEquals(listOf("r-abort" to "abort"), harness.api.denyCalls.value)
    }

    @Test
    fun `answers post flat for AskUserQuestion and nested for request_user_input`() = runTest {
        val requests = mapOf(
            "r-ask" to AgentStateRequest(tool = "AskUserQuestion"),
            "r-input" to AgentStateRequest(tool = "request_user_input"),
        )
        val harness = InteractionHarness(this, detail(flavor = "claude", agentState = AgentState(requests = requests)))
        harness.viewModel.start()

        harness.viewModel.resolvePermission(
            "r-ask",
            PermissionAction.FlatAnswers(linkedMapOf("0" to listOf("Option A", "free text"))),
        )
        harness.api.approveCalls.first { it.size == 1 }
        harness.viewModel.resolvePermission(
            "r-input",
            PermissionAction.NestedAnswers(linkedMapOf("field1" to listOf("Yes", "user_note: extra note"))),
        )
        harness.api.approveCalls.first { it.size == 2 }

        assertEquals(
            listOf(
                """{"answers":{"0":["Option A","free text"]}}""",
                """{"answers":{"field1":{"answers":["Yes","user_note: extra note"]}}}""",
            ),
            approvedBodies(harness),
        )
    }

    @Test
    fun `native dsh answers ride the reserved key beside the legacy flat map`() = runTest {
        // The old Hub forwards string-array records verbatim, so the versioned
        // batch travels as one more such record — no release needed.
        val requests = mapOf(
            "r-dsh" to AgentStateRequest(
                tool = "ask_user_question",
                arguments = HapiJson.parseToJsonElement(
                    """{"hapiDshQuestionVersion":1,"questions":[{"question":"Pick?","options":[{"label":"Alpha"}]}]}""",
                ),
            ),
        )
        val harness = InteractionHarness(this, detail(flavor = "claude", agentState = AgentState(requests = requests)))
        harness.viewModel.start()

        harness.viewModel.resolvePermission(
            "r-dsh",
            PermissionAction.FlatAnswers(
                linkedMapOf(
                    "0" to listOf("Alpha"),
                    "__hapi_dsh_ask_user_v1" to listOf("""{"0":{"selected":[],"custom":"Alpha"}}"""),
                ),
            ),
        )
        harness.api.approveCalls.first { it.size == 1 }

        assertEquals(
            listOf(
                """{"answers":{"0":["Alpha"],""" +
                    """"__hapi_dsh_ask_user_v1":["{\"0\":{\"selected\":[],\"custom\":\"Alpha\"}}"]}}""",
            ),
            approvedBodies(harness),
        )
    }

    @Test
    fun `permission 404 becomes the benign already-handled override`() = runTest {
        val requests = mapOf("r-gone" to bashRequest())
        val harness = InteractionHarness(this, detail(agentState = AgentState(requests = requests)))
        harness.api.approveFailure = ApiError(404, code = "Request not found")
        harness.viewModel.start()

        harness.viewModel.resolvePermission("r-gone", PermissionAction.Allow)
        harness.viewModel.uiState.first {
            it.permissionOverrides["r-gone"] == PermissionRowOverride.AlreadyHandled
        }
    }

    @Test
    fun `a request the hub says is gone may be answered again`() = runTest {
        val requests = mapOf("r-gone" to bashRequest())
        val harness = InteractionHarness(this, detail(agentState = AgentState(requests = requests)))
        harness.api.approveFailure = ApiError(404, code = "Request not found")
        harness.viewModel.start()

        harness.viewModel.resolvePermission("r-gone", PermissionAction.Allow)
        harness.viewModel.uiState.first { it.permissionOverrides["r-gone"] == PermissionRowOverride.AlreadyHandled }

        // The web leaves the card's answers under its message: another answer goes out, and this time the hub takes it.
        harness.api.approveFailure = null
        harness.viewModel.resolvePermission("r-gone", PermissionAction.Deny)
        harness.viewModel.uiState.first { it.permissionOverrides["r-gone"] is PermissionRowOverride.Resolving }
    }

    @Test
    fun `a permission answer the hub refused is said in the card, which asks again`() = runTest {
        val requests = mapOf("r-refused" to bashRequest())
        val harness = InteractionHarness(this, detail(agentState = AgentState(requests = requests)))
        harness.api.approveFailure = ApiError(400, code = "bad_request", body = """{"error":"That tool may not be allowed"}""")
        harness.viewModel.start()
        val notices = mutableListOf<ChatNotice>()
        val collector = backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) {
            harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().collect { notices += it.notice }
        }

        harness.viewModel.resolvePermission("r-refused", PermissionAction.Allow)

        harness.viewModel.uiState.first { it.permissionOverrides["r-refused"] is PermissionRowOverride.Failed }
        val failed = harness.viewModel.uiState.value.permissionOverrides["r-refused"] as PermissionRowOverride.Failed
        // The hub's sentence, for the card's red block (web `requestFailureMessage(error, t('tool.requestFailed'), t)`).
        assertEquals(DialogRefusal.Said("That tool may not be allowed"), failed.refusal)
        testScheduler.runCurrent()
        assertTrue(notices.isEmpty(), "said inside the card, never as a toast")

        // The card asks again: another answer goes out, and this time the hub takes it.
        harness.api.approveFailure = null
        harness.viewModel.resolvePermission("r-refused", PermissionAction.Deny)
        harness.viewModel.uiState.first { it.permissionOverrides["r-refused"] is PermissionRowOverride.Resolving }
        collector.cancel()
    }

    @Test
    fun `a 409 that says the session is not running is a refusal, not a request gone`() = runTest {
        val requests = mapOf("r-inactive" to bashRequest())
        val harness = InteractionHarness(this, detail(agentState = AgentState(requests = requests)))
        harness.api.approveFailure = ApiError(409, code = "session_inactive", body = """{"error":"Session is not active"}""")
        harness.viewModel.start()

        harness.viewModel.resolvePermission("r-inactive", PermissionAction.Allow)

        harness.viewModel.uiState.first { it.permissionOverrides["r-inactive"] is PermissionRowOverride.Failed }
        val failed = harness.viewModel.uiState.value.permissionOverrides["r-inactive"] as PermissionRowOverride.Failed
        assertEquals(DialogRefusal.Said("Session is not active"), failed.refusal)
    }

    @Test
    fun `a permission answer that never got through says the server could not be reached`() = runTest {
        val requests = mapOf("r-away" to bashRequest())
        val harness = InteractionHarness(this, detail(agentState = AgentState(requests = requests)))
        harness.api.approveFailure = java.io.IOException("reset")
        harness.viewModel.start()

        harness.viewModel.resolvePermission("r-away", PermissionAction.Allow)

        harness.viewModel.uiState.first { it.permissionOverrides["r-away"] is PermissionRowOverride.Failed }
        val failed = harness.viewModel.uiState.value.permissionOverrides["r-away"] as PermissionRowOverride.Failed
        assertEquals(DialogRefusal.HubUnreachable, failed.refusal)
    }

    @Test
    fun `successful resolve keeps the row resolving until the agentState patch settles it`() = runTest {
        val requests = mapOf("r-live" to bashRequest())
        val harness = InteractionHarness(this, detail(agentState = AgentState(requests = requests)))
        harness.viewModel.start()

        harness.viewModel.resolvePermission("r-live", PermissionAction.Allow)
        harness.viewModel.uiState.first {
            it.permissionOverrides["r-live"] is PermissionRowOverride.Resolving
        }

        // The agentState patch lands (request moved to completedRequests).
        harness.sessionStore.setDetail(detail(agentState = AgentState(requests = emptyMap())))
        harness.viewModel.uiState.first { it.permissionOverrides.isEmpty() }
    }

    // -------------------------------------------------------------- config --

    @Test
    fun `pi's model pick posts the provider with the model and moves the session optimistically`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "pi", model = "0.5-pro"))
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        harness.viewModel.setPiModel("other", "0.5-pro")
        harness.api.configCalls.first { it.isNotEmpty() }
        // The pair goes, never the bare id: two providers may offer the same model.
        assertEquals(listOf("piModel:other:0.5-pro"), harness.api.configCalls.value)
        assertEquals("0.5-pro", harness.sessionStore.currentDetail(IX_SESSION)?.model)
    }

    @Test
    fun `a pi pick the hub refused is said as unconfirmed with a way to ask again`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "pi", model = "0.5-pro"))
        harness.api.configFailure = ApiError(409, code = "apply_failed")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }
        harness.viewModel.setPiModel("other", "0.5-flash")
        collector.join()

        val said = assertIs<ChatNotice.ChangeNotConfirmed>(notice)
        assertEquals(DialogRefusal.Said("apply_failed"), said.refusal)
        // Rolled forward to server truth, not left on the pick that did not land.
        assertEquals("0.5-pro", harness.sessionStore.currentDetail(IX_SESSION)?.model)

        harness.api.configFailure = null
        said.retry()
        harness.api.configCalls.first { it.size == 2 }
        assertEquals(listOf("piModel:other:0.5-flash", "piModel:other:0.5-flash"), harness.api.configCalls.value)
    }

    @Test
    fun `a running codex session posts its collaboration mode and flips the record optimistically`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex", collaborationMode = "default"))
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        harness.viewModel.setCollaborationMode(CodexCollaborationMode.Plan)
        harness.api.configCalls.first { it.isNotEmpty() }
        assertEquals(listOf("collaboration:plan"), harness.api.configCalls.value)
        assertEquals("plan", harness.sessionStore.currentDetail(IX_SESSION)?.collaborationMode)

        // And back: an explicit Default is a post of its own, not a silence.
        harness.viewModel.setCollaborationMode(CodexCollaborationMode.Default)
        harness.api.configCalls.first { it.size == 2 }
        assertEquals(listOf("collaboration:plan", "collaboration:default"), harness.api.configCalls.value)
        assertEquals("default", harness.sessionStore.currentDetail(IX_SESSION)?.collaborationMode)
    }

    @Test
    fun `the collaboration mode is refused while the session is inactive or driven from a terminal`() = runTest {
        // Web SessionChat.tsx:3158: the callback is withheld then, so the sheet has no rows and no post goes.
        val inactive = InteractionHarness(this, detail(flavor = "codex", active = false))
        inactive.viewModel.start()
        inactive.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        inactive.viewModel.setCollaborationMode(CodexCollaborationMode.Plan)
        testScheduler.runCurrent()
        assertTrue(inactive.api.configCalls.value.isEmpty())

        val terminal = InteractionHarness(
            this,
            detail(flavor = "codex", agentState = AgentState(controlledByUser = true)),
        )
        terminal.viewModel.start()
        terminal.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        terminal.viewModel.setCollaborationMode(CodexCollaborationMode.Plan)
        testScheduler.runCurrent()
        assertTrue(terminal.api.configCalls.value.isEmpty())

        // The other flavor never takes one, whatever it says.
        val copilot = InteractionHarness(this, detail(flavor = "copilot"))
        copilot.viewModel.start()
        copilot.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        copilot.viewModel.setCollaborationMode(CodexCollaborationMode.Plan)
        testScheduler.runCurrent()
        assertTrue(copilot.api.configCalls.value.isEmpty())
    }

    @Test
    fun `a running copilot session posts its agent mode`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "copilot", copilotAgentMode = "interactive"))
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        harness.viewModel.setCopilotAgentMode(CopilotAgentMode.Autopilot)
        harness.api.configCalls.first { it.isNotEmpty() }
        assertEquals(listOf("agentMode:autopilot"), harness.api.configCalls.value)
        assertEquals("autopilot", harness.sessionStore.currentDetail(IX_SESSION)?.copilotAgentMode)
    }

    @Test
    fun `the agent mode is refused for a codex session and for an inactive one`() = runTest {
        val codex = InteractionHarness(this, detail(flavor = "codex"))
        codex.viewModel.start()
        codex.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        codex.viewModel.setCopilotAgentMode(CopilotAgentMode.Plan)
        testScheduler.runCurrent()
        assertTrue(codex.api.configCalls.value.isEmpty())

        val inactive = InteractionHarness(this, detail(flavor = "copilot", active = false))
        inactive.viewModel.start()
        inactive.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        inactive.viewModel.setCopilotAgentMode(CopilotAgentMode.Plan)
        testScheduler.runCurrent()
        assertTrue(inactive.api.configCalls.value.isEmpty())
    }

    @Test
    fun `the line above the composer carries the pending requests oldest first, each with its line`() = runTest {
        val harness = InteractionHarness(
            this,
            detail(
                agentState = AgentState(
                    requests = mapOf(
                        "req-b" to AgentStateRequest(
                            tool = "Bash",
                            arguments = buildJsonObject { put("command", "pnpm test") },
                            createdAt = 20,
                        ),
                        "req-a" to AgentStateRequest(
                            tool = "AskUserQuestion",
                            arguments = buildJsonObject {
                                putJsonArray("questions") {
                                    addJsonObject { put("question", "Which branch?") }
                                    addJsonObject { put("question", "And the tag?") }
                                }
                            },
                            createdAt = 5,
                        ),
                    ),
                ),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        val targets = harness.viewModel.uiState.first { it.header.pendingTargets.size == 2 }.header.pendingTargets
        // The transcript's order: the older question first, then the approval.
        assertEquals(listOf("req-a", "req-b"), targets.map { it.id })
        assertEquals(listOf("input", "permission"), targets.map { it.kind })
        assertEquals("Which branch?", targets[0].detail)
        // Two questions in the one request: the line says how many follow the first.
        assertEquals(1, targets[0].moreCount)
        assertEquals("pnpm test", targets[1].detail)
        // No usage in this thread: nothing for the figure's tap to open.
        assertNull(harness.viewModel.uiState.value.contextDetails)
    }

    @Test
    fun `permission mode switch applies optimistically and rolls back to server truth on error`() = runTest {
        val harness = InteractionHarness(this, detail(permissionMode = "default"))
        harness.api.configFailure = ApiError(409, code = "apply_failed")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }

        harness.viewModel.setPermissionMode(PermissionMode.AcceptEdits)
        // Optimistic flip is visible synchronously in the detail cache.
        assertEquals("acceptEdits", harness.sessionStore.currentDetail(IX_SESSION)?.permissionMode)

        collector.join()
        // Said once, with what there is to say of the refusal (the hub's sentence, else its code), and a
        // way to ask again (web `reportChangeNotConfirmed`).
        val said = assertIs<ChatNotice.ChangeNotConfirmed>(notice)
        assertEquals(DialogRefusal.Said("apply_failed"), said.refusal)
        // Rollback = reload server truth (scripted detail carries "default").
        assertEquals("default", harness.sessionStore.currentDetail(IX_SESSION)?.permissionMode)
        assertTrue(harness.sessionStore.calls.value.count { it == "loadDetail:$IX_SESSION" } >= 2)
        assertEquals(listOf("mode:acceptEdits"), harness.api.configCalls.value)

        // Asking again makes the same change once more.
        harness.api.configFailure = null
        said.retry()
        harness.api.configCalls.first { it.size == 2 }
        assertEquals(listOf("mode:acceptEdits", "mode:acceptEdits"), harness.api.configCalls.value)
    }

    @Test
    fun `a model switch the hub refused as unavailable is said with the hub's reason code, not its sentence`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "dsh", model = """["hapi-11111111","made-up-model"]"""))
        harness.api.configFailure = ApiError(
            status = 409,
            code = "model_unavailable",
            body = """{"error":"This model cannot be used on this machine (machine-offline)","code":"model_unavailable","reasonCode":"machine-offline"}""",
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }
        harness.viewModel.setModel("""["hapi-22222222","made-up-model"]""")
        collector.join()

        val said = assertIs<ChatNotice.ChangeNotConfirmed>(notice)
        assertEquals(DialogRefusal.ModelUnavailable("machine-offline"), said.refusal)
        // The session did not move.
        assertEquals("""["hapi-11111111","made-up-model"]""", harness.sessionStore.currentDetail(IX_SESSION)?.model)
    }

    @Test
    fun `a setting the hub refused without a sentence of its own says the page's operation failed`() = runTest {
        val harness = InteractionHarness(this, detail(permissionMode = "default"))
        harness.api.configFailure = ApiError(500, body = "not json")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }
        harness.viewModel.setPermissionMode(PermissionMode.AcceptEdits)
        collector.join()

        val said = assertIs<ChatNotice.ChangeNotConfirmed>(notice)
        // Nothing of the hub's to read in "not json": the page then says the operation failed.
        assertEquals(DialogRefusal.Said(""), said.refusal)
    }

    @Test
    fun `a setting whose request never got through says the server could not be reached`() = runTest {
        val harness = InteractionHarness(this, detail(permissionMode = "default"))
        harness.api.configFailure = java.io.IOException("offline")
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }
        harness.viewModel.setPermissionMode(PermissionMode.AcceptEdits)
        collector.join()

        val said = assertIs<ChatNotice.ChangeNotConfirmed>(notice)
        assertEquals(DialogRefusal.HubUnreachable, said.refusal)
    }

    @Test
    fun `permission mode switch is withheld for terminal-controlled copilot sessions`() = runTest {
        val harness = InteractionHarness(
            this,
            detail(
                flavor = "copilot",
                permissionMode = "read-only",
                agentState = AgentState(controlledByUser = true),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        harness.viewModel.setPermissionMode(PermissionMode.Yolo)
        testScheduler.advanceUntilIdle()

        // Web parity: the switcher callback is withheld (SessionChat.tsx:
        // 2159-2163) — no request, no optimistic flip.
        assertTrue(harness.api.configCalls.value.none { it.startsWith("mode:") })
        assertEquals("read-only", harness.sessionStore.currentDetail(IX_SESSION)?.permissionMode)
    }

    @Test
    fun `permission mode switch survives terminal control outside copilot and shared-clients copilot`() = runTest {
        val sharedClients = detail(
            flavor = "copilot",
            permissionMode = "read-only",
            agentState = AgentState(controlledByUser = true),
        ).copy(
            metadata = SessionMetadata(
                path = "/repo", host = "devbox", flavor = "copilot",
                capabilities = SessionCapabilities(concurrentClients = true),
            ),
        )
        val harness = InteractionHarness(this, sharedClients)
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        harness.viewModel.setPermissionMode(PermissionMode.Yolo)
        harness.api.configCalls.first { "mode:yolo" in it }
        testScheduler.advanceUntilIdle()

        // Terminal-controlled claude keeps the switcher: only copilot loses
        // it on web (controlledByUser derivation matches SessionChat.tsx:996).
        harness.sessionStore.setDetail(
            detail(flavor = "claude", agentState = AgentState(controlledByUser = true)),
        )
        harness.viewModel.setPermissionMode(PermissionMode.AcceptEdits)
        harness.api.configCalls.first { "mode:acceptEdits" in it }
    }

    @Test
    fun `permission mode switch stays available for inactive sessions`() = runTest {
        val harness = InteractionHarness(this, detail(active = false, permissionMode = "default"))
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        harness.viewModel.setPermissionMode(PermissionMode.AcceptEdits)
        harness.api.configCalls.first { "mode:acceptEdits" in it }
    }

    @Test
    fun `model and effort switches route per flavor`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "claude", model = "sonnet", effort = null))
        harness.viewModel.start()
        // Let the open-time detail load land first, or it would overwrite the
        // optimistic writes below with the scripted detail.
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        harness.viewModel.setModel("opus")
        harness.api.configCalls.first { "model:opus" in it }
        assertEquals("opus", harness.sessionStore.currentDetail(IX_SESSION)?.model)

        harness.viewModel.setEffort("high")
        harness.api.configCalls.first { "effort:high" in it }
        assertEquals("high", harness.sessionStore.currentDetail(IX_SESSION)?.effort)
    }

    @Test
    fun `codex effort routes to model-reasoning-effort`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex"))
        harness.viewModel.start()

        harness.viewModel.setEffort("medium")
        harness.api.configCalls.first { "modelReasoningEffort:medium" in it }
    }

    @Test
    fun `codex model options load through the session catalog endpoint`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex", model = "gpt-5.3-codex"))
        harness.api.codexModelsResult = CodexModelsResponse(
            success = true,
            models = listOf(
                app.hapi.protocol.wire.CodexModelSummary(
                    id = "gpt-5.3-codex",
                    displayName = "GPT-5.3 Codex",
                    isDefault = true,
                    supportedReasoningEfforts = listOf("low", "medium", "high"),
                ),
            ),
        )
        harness.viewModel.start()

        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.modelOptions?.isNotEmpty() == true }
        assertEquals("gpt-5.3-codex", config.modelOptions?.single()?.value)
        assertEquals(listOf(null, "low", "medium", "high"), config.effortOptions?.map { it.value })
    }

    private fun codexModel(serviceTiers: List<String> = listOf("standard", "fast")) = app.hapi.protocol.wire.CodexModelSummary(
        id = "gpt-5.3-codex",
        displayName = "GPT-5.3 Codex",
        isDefault = true,
        supportedReasoningEfforts = listOf("low", "medium", "high"),
        serviceTiers = serviceTiers,
    )

    /** Web `useCodexModels`: the query runs as soon as a running Codex session is shown, not when the sheet opens. */
    @Test
    fun `a Codex session asks for its models as soon as it is shown`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex", model = "gpt-5.3-codex"))
        harness.api.codexModelsResult = CodexModelsResponse(success = true, models = listOf(codexModel()))
        harness.viewModel.start()

        harness.api.codexModelCalls.first { it.isNotEmpty() }
        val config = harness.viewModel.config.first { it.modelOptions?.isNotEmpty() == true }
        assertEquals("gpt-5.3-codex", config.modelOptions?.single()?.value)
        // A session whose machine is not known lists from itself.
        assertEquals(listOf("session:$IX_SESSION"), harness.api.codexModelCalls.value)
        // What the hub says of the session afterwards does not ask again.
        harness.sessionStore.setDetail(detail(flavor = "codex", model = "gpt-5.3-codex", thinking = true))
        testScheduler.runCurrent()
        assertEquals(1, harness.api.codexModelCalls.value.size)
        assertNull(harness.viewModel.codexModelsError.value)
    }

    @Test
    fun `a session that is not shared lists the machine's catalog`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex", machineId = "m1"))
        harness.api.machineCodexModelsResult = CodexModelsResponse(success = true, models = listOf(codexModel()))
        harness.viewModel.start()

        harness.api.codexModelCalls.first { it.isNotEmpty() }
        harness.viewModel.config.first { it.modelOptions?.isNotEmpty() == true }
        assertEquals(listOf("machine:m1"), harness.api.codexModelCalls.value)
    }

    @Test
    fun `a session that is not shared asks itself once the machine says it has no such target`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex", machineId = "m1"))
        harness.api.machineCodexFailure = ApiError(503, code = "rpc_target_missing")
        harness.api.codexModelsResult = CodexModelsResponse(success = true, models = listOf(codexModel()))
        harness.viewModel.start()

        harness.api.codexModelCalls.first { it.size == 2 }
        harness.viewModel.config.first { it.modelOptions?.isNotEmpty() == true }
        assertEquals(listOf("machine:m1", "session:$IX_SESSION"), harness.api.codexModelCalls.value)
    }

    @Test
    fun `a session shared by several clients lists from itself, and from the machine only when its own target is missing`() = runTest {
        val own = InteractionHarness(this, detail(flavor = "codex", machineId = "m1", sharedBySeveralClients = true))
        own.api.codexModelsResult = CodexModelsResponse(success = true, models = listOf(codexModel()))
        own.api.machineCodexModelsResult = CodexModelsResponse(success = true, models = emptyList())
        own.viewModel.start()
        own.api.codexModelCalls.first { it.isNotEmpty() }
        own.viewModel.config.first { it.modelOptions?.isNotEmpty() == true }
        assertEquals(listOf("session:$IX_SESSION"), own.api.codexModelCalls.value)

        val missing = InteractionHarness(this, detail(flavor = "codex", machineId = "m1", sharedBySeveralClients = true))
        missing.api.sessionCodexFailure = ApiError(503, code = "rpc_target_missing")
        missing.api.machineCodexModelsResult = CodexModelsResponse(success = true, models = listOf(codexModel()))
        missing.viewModel.start()
        missing.api.codexModelCalls.first { it.size == 2 }
        missing.viewModel.config.first { it.modelOptions?.isNotEmpty() == true }
        assertEquals(listOf("session:$IX_SESSION", "machine:m1"), missing.api.codexModelCalls.value)
    }

    @Test
    fun `a listing that failed for another reason is not asked another way`() = runTest {
        val machine = InteractionHarness(this, detail(flavor = "codex", machineId = "m1"))
        machine.api.machineCodexFailure = ApiError(500, code = "boom", body = """{"error":"Codex app server unreachable"}""")
        machine.viewModel.start()
        machine.viewModel.codexModelsError.first { it != null }
        testScheduler.runCurrent()
        assertEquals(listOf("machine:m1"), machine.api.codexModelCalls.value)
        assertEquals(machine.api.machineCodexFailure!!.message, machine.viewModel.codexModelsError.value)

        val shared = InteractionHarness(this, detail(flavor = "codex", machineId = "m1", sharedBySeveralClients = true))
        shared.api.sessionCodexFailure = ApiError(503, code = "engine_unresponsive", body = """{"error":"timed out"}""")
        shared.viewModel.start()
        shared.viewModel.codexModelsError.first { it != null }
        testScheduler.runCurrent()
        assertEquals(listOf("session:$IX_SESSION"), shared.api.codexModelCalls.value)
    }

    /** Web `useCodexModels`: `query.data.error ?? 'Failed to load Codex models'` of an answer that says `success: false`. */
    @Test
    fun `what is said of a listing the hub answered but did not do is its own error`() = runTest {
        val said = InteractionHarness(this, detail(flavor = "codex"))
        said.api.codexModelsResult = CodexModelsResponse(success = false, error = "Codex app server unreachable")
        said.viewModel.start()
        said.viewModel.codexModelsError.first { it == "Codex app server unreachable" }

        val unsaid = InteractionHarness(this, detail(flavor = "codex"))
        unsaid.api.codexModelsResult = CodexModelsResponse(success = false)
        unsaid.viewModel.start()
        unsaid.viewModel.codexModelsError.first { it == "Failed to load Codex models" }

        val listed = InteractionHarness(this, detail(flavor = "codex"))
        listed.api.codexModelsResult = CodexModelsResponse(success = true, models = listOf(codexModel()))
        listed.viewModel.start()
        listed.viewModel.config.first { it.modelOptions?.isNotEmpty() == true }
        assertNull(listed.viewModel.codexModelsError.value)
    }

    @Test
    fun `the models are not asked for while the session is not running, is driven from the user's terminal, or is not Codex`() = runTest {
        val stopped = InteractionHarness(this, detail(flavor = "codex", active = false))
        stopped.viewModel.start()
        stopped.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        testScheduler.runCurrent()
        assertTrue(stopped.api.codexModelCalls.value.isEmpty())

        val terminal = InteractionHarness(this, detail(flavor = "codex", agentState = AgentState(controlledByUser = true)))
        terminal.viewModel.start()
        terminal.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        testScheduler.runCurrent()
        assertTrue(terminal.api.codexModelCalls.value.isEmpty())

        val claude = InteractionHarness(this, detail(flavor = "claude"))
        claude.viewModel.start()
        claude.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        testScheduler.runCurrent()
        assertTrue(claude.api.codexModelCalls.value.isEmpty())

        // Running again: asked now, once.
        stopped.sessionStore.setDetail(detail(flavor = "codex", active = true))
        stopped.api.codexModelCalls.first { it.isNotEmpty() }
        assertEquals(listOf("session:$IX_SESSION"), stopped.api.codexModelCalls.value)
    }

    /** Web `useCodexModels`: `staleTime` 30 s, no retry — a failed listing is asked for again by the session's running again after that, or by the sheet. */
    @Test
    fun `a listing that failed is asked again when the session runs again after 30 seconds, and by the sheet, and by nothing else`() = runTest {
        var clock = 1_000L
        val harness = InteractionHarness(this, detail(flavor = "codex"), clock = { clock })
        harness.api.codexModelsResult = CodexModelsResponse(success = false, error = "not scripted")
        harness.viewModel.start()
        harness.api.codexModelCalls.first { it.isNotEmpty() }
        harness.viewModel.codexModelsError.first { it == "not scripted" }

        harness.sessionStore.setDetail(detail(flavor = "codex", thinking = true))
        testScheduler.runCurrent()
        assertEquals(1, harness.api.codexModelCalls.value.size, "every word of the session would ask again")

        // Running again inside 30 seconds: not asked again.
        harness.sessionStore.setDetail(detail(flavor = "codex", active = false))
        // The stop is seen before the new start (two words back to back would be read as one).
        testScheduler.runCurrent()
        harness.sessionStore.setDetail(detail(flavor = "codex", active = true))
        testScheduler.runCurrent()
        assertEquals(1, harness.api.codexModelCalls.value.size, "the last listing is not 30 seconds old")

        // Running again once it is: asked again.
        clock += 30_000
        harness.sessionStore.setDetail(detail(flavor = "codex", active = false))
        testScheduler.runCurrent()
        harness.sessionStore.setDetail(detail(flavor = "codex", active = true))
        harness.api.codexModelCalls.first { it.size == 2 }

        harness.viewModel.loadModelOptions()
        harness.api.codexModelCalls.first { it.size == 3 }
    }

    @Test
    fun `codex fast mode gates on the active model, posts explicit tiers and rolls back`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex", model = "gpt-5.3-codex"))
        harness.api.codexModelsResult = CodexModelsResponse(
            success = true,
            models = listOf(
                app.hapi.protocol.wire.CodexModelSummary(
                    id = "gpt-5.3-codex",
                    displayName = "GPT-5.3 Codex",
                    isDefault = true,
                    supportedReasoningEfforts = listOf("high"),
                    serviceTiers = listOf("standard", "fast"),
                ),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.fastModeAvailable }
        // No persisted tier renders as the standard row (fast not yet selected).
        assertEquals("standard", SessionConfigSections.displayedServiceTier(config.serviceTier))

        harness.viewModel.setServiceTier("fast")
        harness.api.configCalls.first { "serviceTier:fast" in it }
        assertEquals("fast", harness.sessionStore.currentDetail(IX_SESSION)?.serviceTier)
        assertEquals("fast", SessionConfigSections.displayedServiceTier(harness.viewModel.config.value.serviceTier))

        // Failure rolls back to the scripted server truth (serviceTier = null).
        harness.api.configFailure = ApiError(409, code = "apply_failed")
        harness.viewModel.setServiceTier("standard")
        harness.api.configCalls.first { it.count { it == "serviceTier:standard" } == 1 }
        // Rollback = second detail reload landing the scripted truth.
        harness.sessionStore.calls.first { calls -> calls.count { it == "loadDetail:$IX_SESSION" } >= 2 }
        assertNull(harness.sessionStore.currentDetail(IX_SESSION)?.serviceTier)
    }

    @Test
    fun `opencode reasoning options load from the session rpc and route to model-reasoning-effort`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "opencode", model = "qwen3-coder"))
        harness.api.opencodeEffortsResult = OpencodeReasoningEffortResponse(
            success = true,
            options = listOf(
                app.hapi.protocol.wire.OpencodeReasoningEffortOption("low", "Low"),
                app.hapi.protocol.wire.OpencodeReasoningEffortOption("high"),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        // Before the RPC lands the section is hidden (no static fallback).
        assertNull(harness.viewModel.config.value.effortOptions)
        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.effortOptions != null }
        assertEquals(listOf(null, "low", "high"), config.effortOptions?.map { it.value })
        // The model picker stays create-form only for opencode.
        assertNull(config.modelOptions)

        harness.viewModel.setEffort("high")
        harness.api.configCalls.first { "modelReasoningEffort:high" in it }
        assertEquals("high", harness.sessionStore.currentDetail(IX_SESSION)?.modelReasoningEffort)
    }

    @Test
    fun `grok effort options hide while the rpc list is empty`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "grok", model = "grok-4", effort = "high"))
        harness.api.grokEffortsResult = GrokReasoningEffortResponse(success = true, options = emptyList())
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        harness.viewModel.loadModelOptions()
        // Drain the load coroutine: loaded flavor settles, but empty options
        // keep the section hidden (no static fallback for live sessions).
        testScheduler.runCurrent()
        assertNull(harness.viewModel.config.value.effortOptions)

        harness.api.grokEffortsResult = GrokReasoningEffortResponse(
            success = true,
            options = listOf(app.hapi.protocol.wire.GrokReasoningEffortOption("high", "Think hard")),
        )
        harness.viewModel.setEffort("high")
        harness.api.configCalls.first { "effort:high" in it }
        assertEquals("high", harness.sessionStore.currentDetail(IX_SESSION)?.effort)
    }

    @Test
    fun `pi thinking rows resolve the provider ref and toggle off posts null`() = runTest {
        // Bare modelId is ambiguous across providers; the metadata ref must win
        // or the non-reasoning row would hide the section.
        val piDetail = detail(flavor = "pi", model = "0.5-pro", effort = "high").copy(
            metadata = SessionMetadata(
                path = "/repo/app", host = "devbox", flavor = "pi",
                piSelectedModel = PiSelectedModelRef(provider = "pi", modelId = "0.5-pro"),
            ),
        )
        val harness = InteractionHarness(this, piDetail)
        harness.api.piModelsResult = PiModelsResponse(
            success = true,
            availableModels = listOf(
                PiModelSummary(provider = "other", modelId = "0.5-pro", reasoning = false),
                PiModelSummary(
                    provider = "pi", modelId = "0.5-pro", reasoning = true,
                    thinkingLevelMap = mapOf("xhigh" to null),
                ),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.effortOptions != null }
        assertEquals(listOf("off", "minimal", "low", "medium", "high"), config.effortOptions?.map { it.value })

        // Tapping the selected level posts null (pi toggle-off, web parity).
        harness.viewModel.setEffort(null)
        harness.api.configCalls.first { "effort:null" in it }
        assertNull(harness.sessionStore.currentDetail(IX_SESSION)?.effort)
    }

    @Test
    fun `the pi sheet lists the catalog's models under their provider, marking the ref's row`() = runTest {
        val piDetail = detail(flavor = "pi", model = "0.5-pro").copy(
            metadata = SessionMetadata(
                path = "/repo/app", host = "devbox", flavor = "pi",
                piSelectedModel = PiSelectedModelRef(provider = "other", modelId = "0.5-pro"),
            ),
        )
        val harness = InteractionHarness(this, piDetail)
        harness.api.piModelsResult = PiModelsResponse(
            success = true,
            availableModels = listOf(
                PiModelSummary(provider = "pi", modelId = "0.5-pro", name = "Pi Pro"),
                PiModelSummary(provider = "other", modelId = "0.5-pro", name = "Other Pro"),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.modelOptions != null }
        // One heading per provider, the provider's id riding along for the post.
        assertEquals(listOf("Pi", "Other"), config.modelOptions?.map { it.group })
        assertEquals(listOf("pi", "other"), config.modelOptions?.map { it.sourceId })
        // The ref's provider is the marked row, not the same-id row of the other.
        assertEquals(listOf(false, true), config.modelOptions?.map { it.isCurrent })
    }

    @Test
    fun `a pi session whose catalog failed has no model section`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "pi", model = "0.5-pro"))
        harness.api.piModelsResult = PiModelsResponse(success = false, error = "not ready")
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        harness.viewModel.loadModelOptions()
        // Nothing listed, nothing hidden behind a wrong list: the section is gone (web parity).
        assertNull(harness.viewModel.config.value.modelOptions)
    }

    /**
     * The two list requests read their answer on the wire dispatcher, not on
     * the dispatcher the screen's own work runs on: a body that outlasts its
     * headers cannot be read on the main thread (the owner's rule of
     * 2026-12-05; found uncovered by the independent review, AND-5). With
     * both dispatchers on the test's scheduler only their identity tells
     * them apart.
     */
    @Test
    fun `the dsh and claude lists are asked for on the wire dispatcher, not on the screen's`() = runTest {
        val screen = StandardTestDispatcher(testScheduler, name = "screen")
        val wire = StandardTestDispatcher(testScheduler, name = "wire")
        val session = detail(flavor = "dsh", model = """["hapi-11111111","made-up-model"]""", machineId = "m1")
        val harness = InteractionHarness(this, session, screenDispatcher = screen, wireDispatcher = wire)
        harness.api.dshModelsResult = DshModelsResponse(
            success = true,
            catalogRevision = 7,
            availableModels = listOf(DshModelSummary(modelId = """["hapi-11111111","made-up-model"]""", name = "Made-up")),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        // The load runs on the test's scheduler: once it has run, the list was asked for.
        harness.viewModel.loadModelOptions()
        testScheduler.runCurrent()
        assertEquals(listOf<ContinuationInterceptor?>(wire), harness.api.dshModelsDispatchers)

        // The same for the Claude list, on another screen.
        val claude = InteractionHarness(
            this, detail(flavor = "claude", model = "opus", machineId = "m1"), screenDispatcher = screen, wireDispatcher = wire,
        )
        claude.api.claudeModelsResult = ClaudeModelsResponse(
            success = true, catalogRevision = 3, availableModels = listOf(ClaudeModelSummary(value = "default")),
        )
        claude.viewModel.start()
        claude.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        claude.viewModel.loadModelOptions()
        testScheduler.runCurrent()
        assertEquals(listOf<ContinuationInterceptor?>(wire), claude.api.claudeModelsDispatchers)
    }

    /**
     * The hub's notes on the session's model reach the chat: read off the
     * detail's metadata, with the gateways' names the lists in hand carry;
     * a close holds for that record.
     */
    @Test
    fun `the notes the hub keeps on the session's model are shown, with the gateways' names, and can be closed`() = runTest {
        val session = detail(flavor = "dsh", model = """["hapi-11111111","made-up-model"]""").copy(
            metadata = HapiJson.decodeFromString(
                """{"path":"/repo/app","host":"devbox","flavor":"dsh",
                    "modelFallback":{"from":"src_bbbbbbbb:made-up-big","fromSourceId":"src_bbbbbbbb","to":"","toSourceId":null,"at":1000,"reasonCode":"machine-offline"},
                    "modelPlanStale":{"reasonCode":"gateway-changed","at":2000}}""",
            ),
        )
        val harness = InteractionHarness(this, session)
        harness.api.dshModelsResult = DshModelsResponse(
            success = true,
            catalogRevision = 7,
            availableModels = listOf(
                DshModelSummary(modelId = """["hapi-11111111","made-up-model"]""", name = "Made-up", sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true),
                DshModelSummary(modelId = """["hapi-22222222","made-up-big"]""", name = "Made-up Big", sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = true),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        harness.viewModel.loadModelOptions()
        harness.viewModel.config.first { it.modelOptions != null }

        val notes = harness.viewModel.modelNotes.notes.value
        assertEquals(2000, notes.planStale?.at)
        assertEquals(1000, notes.fallback?.at)
        assertEquals("src_bbbbbbbb", notes.fallback?.fromSourceId)
        assertEquals(mapOf("src_aaaaaaaa" to "gw-home", "src_bbbbbbbb" to "gw-away"), notes.gateways)

        harness.viewModel.modelNotes.closeFallback()
        harness.viewModel.modelNotes.closePlanStale()
        val closed = harness.viewModel.modelNotes.notes.first { !it.shown }
        assertEquals(null, closed.fallback)
        assertEquals(null, closed.planStale)
    }

    @Test
    fun `dsh model rows are opaque catalog values switching through the generic model rail`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "dsh"))
        harness.api.dshModelsResult = DshModelsResponse(
            success = true,
            availableModels = listOf(
                DshModelSummary(modelId = "[\"newapi\",\"glm-5.3\"]", name = "GLM-5.3"),
                // No display name — the raw tuple is the label.
                DshModelSummary(modelId = "[\"newapi\",\"deepseek-v3.2\"]"),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        // Hidden until the catalog lands (web builds options only for a
        // non-empty list; empty/failed also stays hidden).
        assertNull(harness.viewModel.config.value.modelOptions)
        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.modelOptions != null }
        assertEquals(
            listOf(null, "[\"newapi\",\"glm-5.3\"]", "[\"newapi\",\"deepseek-v3.2\"]"),
            config.modelOptions?.map { it.value },
        )
        assertEquals(
            listOf("Default", "GLM-5.3", "[\"newapi\",\"deepseek-v3.2\"]"),
            config.modelOptions?.map { it.label },
        )

        // The value is sent back verbatim (no provider/model unpacking).
        harness.viewModel.setModel("[\"newapi\",\"deepseek-v3.2\"]")
        harness.api.configCalls.first { "model:[\"newapi\",\"deepseek-v3.2\"]" in it }
        assertEquals(
            "[\"newapi\",\"deepseek-v3.2\"]",
            harness.sessionStore.currentDetail(IX_SESSION)?.model,
        )

        // An empty catalog keeps the section hidden (no rows to pick).
        val emptyCatalog = InteractionHarness(this, detail(flavor = "dsh"))
        emptyCatalog.api.dshModelsResult = DshModelsResponse(success = true, availableModels = emptyList())
        emptyCatalog.viewModel.start()
        emptyCatalog.viewModel.loadModelOptions()
        testScheduler.runCurrent()
        assertNull(emptyCatalog.viewModel.config.value.modelOptions)
    }

    @Test
    fun `dsh rows from the hub's catalog sit under their gateway, the unreachable ones are disabled and the session's row is marked`() = runTest {
        val session = detail(flavor = "dsh", model = """["deepseek-official","made-up-small"]""").copy(
            // The hub's id of the gateway the session's model is on.
            metadata = SessionMetadata(
                path = "/repo/app", host = "devbox", flavor = "dsh", machineId = "m1", modelSourceId = "src_bbbbbbbb",
            ),
        )
        val harness = InteractionHarness(this, session)
        harness.api.dshModelsResult = DshModelsResponse(
            success = true,
            catalogRevision = 7,
            availableModels = listOf(
                DshModelSummary(
                    modelId = """["hapi-11111111","made-up-model"]""", name = "Made-up",
                    sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true,
                ),
                DshModelSummary(
                    modelId = """["hapi-22222222","made-up-model"]""", name = "Made-up",
                    sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = false,
                    unavailableReason = "machine-old-runner",
                ),
                // The session's model, under the route the hub points now; the hub did not mark it.
                DshModelSummary(
                    modelId = """["hapi-33333333","made-up-small"]""", name = "Made-up Small",
                    sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = true,
                ),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.modelOptions != null }
        val options = config.modelOptions.orEmpty()
        assertEquals(listOf(null, """["hapi-11111111","made-up-model"]""", """["hapi-22222222","made-up-model"]""", """["hapi-33333333","made-up-small"]"""), options.map { it.value })
        // Gateway names head their rows; the unreachable row is greyed out with the hub's code.
        assertEquals(listOf(null, "gw-home", "gw-away", "gw-away"), options.map { it.group })
        assertEquals(listOf(true, true, false, true), options.map { it.enabled })
        assertEquals("machine-old-runner", options[2].unavailableReason)
        // The stored value is no row's value: found through the session's gateway and the model of its tuple.
        assertEquals(listOf(false, false, false, true), options.map { it.isCurrent })
    }

    @Test
    fun `dsh rows the hub marked are taken as they stand`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "dsh", model = """["hapi-22222222","made-up-model"]"""))
        harness.api.dshModelsResult = DshModelsResponse(
            success = true,
            catalogRevision = 7,
            availableModels = listOf(
                DshModelSummary(
                    modelId = """["hapi-22222222","made-up-model"]""", name = "Made-up",
                    sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = true, isCurrent = true,
                ),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.modelOptions != null }
        assertEquals(listOf(false, true), config.modelOptions?.map { it.isCurrent })
    }

    /**
     * The case only the hub's mark can decide: the session's stored value is
     * no row's value (a route name the list no longer uses) and the metadata
     * names no gateway — the row the hub marked when it read the session's
     * list is the session's, and no row of its own is added.
     */
    @Test
    fun `a dsh row the hub marked for a value no row has stays the session's`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "dsh", model = """["deepseek-official","made-up-model"]"""))
        harness.api.dshModelsResult = DshModelsResponse(
            success = true,
            catalogRevision = 7,
            availableModels = listOf(
                DshModelSummary(
                    modelId = """["hapi-11111111","made-up-model"]""", name = "Made-up",
                    sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true,
                ),
                DshModelSummary(
                    modelId = """["hapi-22222222","made-up-model"]""", name = "Made-up",
                    sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = true, isCurrent = true,
                ),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        harness.viewModel.loadModelOptions()
        harness.viewModel.config.first { it.modelOptions != null }

        val options = harness.viewModel.config.value.modelOptions.orEmpty()
        assertEquals(listOf(null, """["hapi-11111111","made-up-model"]""", """["hapi-22222222","made-up-model"]"""), options.map { it.value })
        assertEquals(listOf(false, false, true), options.map { it.isCurrent })
    }

    /**
     * The list was read once, with the hub's mark on the row the session was
     * on then. A switch to another row succeeds: the sheet stays open, and
     * its radio must move to the row switched to (the web reads the list
     * again after a successful switch, so the hub's mark moves; the app keeps
     * the list for the screen, so a mark taken as it stands is the mark of
     * the model before). Found by the independent review (AND-4).
     */
    @Test
    fun `after a dsh model switch succeeds the session's row is the one switched to, and stays so when the sheet opens again`() = runTest {
        val from = """["hapi-11111111","made-up-model"]"""
        val to = """["hapi-22222222","made-up-small"]"""
        val harness = InteractionHarness(this, detail(flavor = "dsh", model = from))
        harness.api.dshModelsResult = DshModelsResponse(
            success = true,
            catalogRevision = 7,
            availableModels = listOf(
                DshModelSummary(
                    modelId = from, name = "Made-up",
                    sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true, isCurrent = true,
                ),
                DshModelSummary(
                    modelId = to, name = "Made-up Small",
                    sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = true,
                ),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        harness.viewModel.loadModelOptions()
        harness.viewModel.config.first { it.modelOptions != null }
        assertEquals(listOf(false, true, false), harness.viewModel.config.value.modelOptions?.map { it.isCurrent })

        harness.viewModel.setModel(to)
        harness.api.configCalls.first { "model:$to" in it }
        testScheduler.runCurrent()
        // The switch went through: the session is on the new value.
        assertEquals(to, harness.sessionStore.currentDetail(IX_SESSION)?.model)

        val marks = harness.viewModel.config.value.modelOptions.orEmpty().associate { it.value to it.isCurrent }
        assertEquals(true, marks[to], "the row switched to is not marked as the session's: $marks")
        assertEquals(false, marks[from], "the row the hub marked when the list was read is still marked: $marks")

        // Closing and opening the sheet again does not read the list again either (one read per screen).
        harness.viewModel.loadModelOptions()
        testScheduler.runCurrent()
        val again = harness.viewModel.config.value.modelOptions.orEmpty().associate { it.value to it.isCurrent }
        assertEquals(true, again[to], "after the sheet is opened again: $again")
    }

    /**
     * The other way round: a session switched back to Default has the Default
     * row as its own, whatever the hub marked when the list was read (AND-4).
     */
    @Test
    fun `after a dsh session is switched back to Default the Default row is the one marked`() = runTest {
        val from = """["hapi-11111111","made-up-model"]"""
        val harness = InteractionHarness(this, detail(flavor = "dsh", model = from))
        harness.api.dshModelsResult = DshModelsResponse(
            success = true,
            catalogRevision = 7,
            availableModels = listOf(
                DshModelSummary(
                    modelId = from, name = "Made-up",
                    sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true, isCurrent = true,
                ),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        harness.viewModel.loadModelOptions()
        harness.viewModel.config.first { it.modelOptions != null }

        harness.viewModel.setModel(null)
        harness.api.configCalls.first { "model:null" in it }
        testScheduler.runCurrent()
        assertEquals(null, harness.sessionStore.currentDetail(IX_SESSION)?.model)

        val marks = harness.viewModel.config.value.modelOptions.orEmpty().associate { it.value to it.isCurrent }
        assertEquals(true, marks[null], "the session is on Default but the Default row is not the one marked: $marks")
    }

    /**
     * The control: the Claude sheet finds the session's row by the session's
     * own value and does not lean on a mark read with the list, so after a
     * switch to another catalog row the radio is on the row switched to.
     */
    @Test
    fun `after a claude model switch succeeds the session's row is the one switched to`() = runTest {
        val from = "src_aaaaaaaa:made-up-big"
        val to = "src_aaaaaaaa:made-up-mid"
        val session = detail(flavor = "claude", model = from, machineId = "m1").copy(
            metadata = SessionMetadata(
                path = "/repo/app", host = "devbox", flavor = "claude", machineId = "m1", modelSourceId = "src_aaaaaaaa",
            ),
        )
        val harness = InteractionHarness(this, session)
        harness.api.claudeModelsResult = ClaudeModelsResponse(
            success = true,
            catalogRevision = 3,
            availableModels = listOf(
                ClaudeModelSummary(value = "default", displayName = "Made-up Default"),
                ClaudeModelSummary(value = from, displayName = "Made-up Big", sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true),
                ClaudeModelSummary(value = to, displayName = "Made-up Mid", sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        harness.viewModel.loadModelOptions()
        harness.viewModel.config.first { it.modelOptions?.any { o -> o.group != null } == true }

        harness.viewModel.setModel(to)
        harness.api.configCalls.first { "model:$to" in it }
        testScheduler.runCurrent()
        assertEquals(to, harness.sessionStore.currentDetail(IX_SESSION)?.model)

        val marks = harness.viewModel.config.value.modelOptions.orEmpty().associate { it.value to it.isCurrent }
        assertEquals(true, marks[to], "the row switched to is not marked as the session's: $marks")
        assertEquals(false, marks[from], "the row the session has left is still marked: $marks")
    }

    @Test
    fun `claude rows from the hub's catalog replace the aliases in the sheet, each under its gateway and the unreachable ones disabled`() = runTest {
        val session = detail(flavor = "claude", model = "made-up-big", machineId = "m1").copy(
            metadata = SessionMetadata(
                path = "/repo/app", host = "devbox", flavor = "claude", machineId = "m1", modelSourceId = "src_aaaaaaaa",
            ),
        )
        val harness = InteractionHarness(this, session)
        harness.api.claudeModelsResult = ClaudeModelsResponse(
            success = true,
            catalogRevision = 3,
            availableModels = listOf(
                ClaudeModelSummary(value = "default", displayName = "Made-up Default"),
                ClaudeModelSummary(
                    value = "src_aaaaaaaa:made-up-big", displayName = "Made-up Big",
                    sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true,
                ),
                ClaudeModelSummary(
                    value = "src_bbbbbbbb:made-up-small[1m]", displayName = "Made-up Small",
                    sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = false, unavailableReason = "machine-offline",
                ),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        // Until the catalog is asked for, the built-in list — and never a spinner.
        assertEquals(ModelCatalog.claudeModelOptions("made-up-big"), harness.viewModel.config.value.modelOptions)
        assertFalse(harness.viewModel.config.value.modelOptionsLoading)

        harness.viewModel.loadModelOptions()
        // The load runs on the test's scheduler: once it has run, the list is the catalog's.
        testScheduler.runCurrent()
        val config = harness.viewModel.config.value
        val options = config.modelOptions.orEmpty()
        assertEquals(listOf(null, "src_aaaaaaaa:made-up-big", "src_bbbbbbbb:made-up-small[1m]"), options.map { it.value })
        assertEquals(listOf("Made-up Default", "Made-up Big", "Made-up Small"), options.map { it.label })
        assertEquals(listOf(null, "gw-home", "gw-away"), options.map { it.group })
        assertEquals(listOf(true, true, false), options.map { it.enabled })
        assertEquals("machine-offline", options[2].unavailableReason)
        assertTrue(options.none { it.value in ClaudeModels.PRESETS }, "the aliases are listed")
        // Found through the session's gateway and the model of its bare id.
        assertEquals(listOf(false, true, false), options.map { it.isCurrent })
        assertFalse(config.modelOptionsLoading)
        assertEquals(1, harness.api.claudeModelCalls.value)

        // The next open of the sheet asks again (the list may have changed on the hub meanwhile), and the rows in
        // hand stand until it answers — the built-in list does not flash back.
        harness.api.claudeModelsResult = harness.api.claudeModelsResult.copy(
            availableModels = harness.api.claudeModelsResult.availableModels?.take(2),
        )
        harness.viewModel.loadModelOptions()
        // Still the rows in hand: the load has not run yet.
        assertEquals(options, harness.viewModel.config.value.modelOptions)
        testScheduler.runCurrent()
        assertEquals(2, harness.api.claudeModelCalls.value)
        assertEquals(2, harness.viewModel.config.value.modelOptions?.size)
    }

    @Test
    fun `claude keeps its built-in list when the hub's catalog is not answering, cannot be read, or there is no machine`() = runTest {
        // A hub without the catalog: the runner's own list, no revision.
        val plain = InteractionHarness(this, detail(flavor = "claude", model = "opus", machineId = "m1"))
        plain.api.claudeModelsResult = ClaudeModelsResponse(
            success = true, availableModels = listOf(ClaudeModelSummary(value = "sonnet", displayName = "Sonnet")),
        )
        plain.viewModel.start()
        plain.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        plain.viewModel.loadModelOptions()
        testScheduler.runCurrent()
        assertEquals(ModelCatalog.claudeModelOptions("opus"), plain.viewModel.config.value.modelOptions)
        assertEquals(1, plain.api.claudeModelCalls.value)

        // The request fails.
        val failed = InteractionHarness(this, detail(flavor = "claude", model = "made-up-big", machineId = "m1"))
        failed.api.claudeModelsFailure = ApiError(500, body = "boom")
        failed.viewModel.start()
        failed.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        failed.viewModel.loadModelOptions()
        testScheduler.runCurrent()
        assertEquals(ModelCatalog.claudeModelOptions("made-up-big"), failed.viewModel.config.value.modelOptions)

        // Nothing to ask.
        val noMachine = InteractionHarness(this, detail(flavor = "claude", model = "opus"))
        noMachine.viewModel.start()
        noMachine.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }
        noMachine.viewModel.loadModelOptions()
        testScheduler.runCurrent()
        assertEquals(0, noMachine.api.claudeModelCalls.value)
        assertEquals(ModelCatalog.claudeModelOptions("opus"), noMachine.viewModel.config.value.modelOptions)
    }

    @Test
    fun `hermes model rows are opaque catalog values switching through the generic model rail`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "hermes"))
        harness.api.hermesModelsResult = HermesModelsResponse(
            success = true,
            availableModels = listOf(
                AcpCatalogModelSummary(modelId = "newapi:glm-5.3", name = "GLM-5.3"),
                // No display name — the raw picker value is the label.
                AcpCatalogModelSummary(modelId = "newapi:deepseek-v3.2"),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        // Hidden until the catalog lands (web builds options only for a
        // non-empty list; empty/failed also stays hidden).
        assertNull(harness.viewModel.config.value.modelOptions)
        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.modelOptions != null }
        assertEquals(
            listOf(null, "newapi:glm-5.3", "newapi:deepseek-v3.2"),
            config.modelOptions?.map { it.value },
        )
        assertEquals(
            listOf("Default", "GLM-5.3", "newapi:deepseek-v3.2"),
            config.modelOptions?.map { it.label },
        )

        // The value is sent back verbatim over the generic model rail.
        harness.viewModel.setModel("newapi:deepseek-v3.2")
        harness.api.configCalls.first { "model:newapi:deepseek-v3.2" in it }
        assertEquals(
            "newapi:deepseek-v3.2",
            harness.sessionStore.currentDetail(IX_SESSION)?.model,
        )

        // An empty catalog keeps the section hidden (no rows to pick).
        val emptyCatalog = InteractionHarness(this, detail(flavor = "hermes"))
        emptyCatalog.api.hermesModelsResult = HermesModelsResponse(success = true, availableModels = emptyList())
        emptyCatalog.viewModel.start()
        emptyCatalog.viewModel.loadModelOptions()
        testScheduler.runCurrent()
        assertNull(emptyCatalog.viewModel.config.value.modelOptions)
    }

    @Test
    fun `zcode model rows are opaque catalog values with no effort section`() = runTest {
        // zcode mirrors hermes (session-scoped ListZcodeModels): opaque
        // `providerId\modelId` config-option values, a null Default row, and
        // switching over the generic `POST /model` rail verbatim. The
        // thought/effort axis is skipped entirely for zcode.
        val harness = InteractionHarness(this, detail(flavor = "zcode"))
        harness.api.zcodeModelsResult = ZcodeModelsResponse(
            success = true,
            availableModels = listOf(
                AcpCatalogModelSummary(modelId = "zhipu\\glm-5.3", name = "GLM-5.3"),
                // No display name — the raw picker value is the label.
                AcpCatalogModelSummary(modelId = "zhipu\\glm-5.4"),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        // Hidden until the catalog lands; no effort rows ever appear.
        assertNull(harness.viewModel.config.value.modelOptions)
        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.modelOptions != null }
        assertEquals(
            listOf(null, "zhipu\\glm-5.3", "zhipu\\glm-5.4"),
            config.modelOptions?.map { it.value },
        )
        assertEquals(
            listOf("Default", "GLM-5.3", "zhipu\\glm-5.4"),
            config.modelOptions?.map { it.label },
        )
        assertNull(config.effortOptions)

        // The value is sent back verbatim over the generic model rail.
        harness.viewModel.setModel("zhipu\\glm-5.4")
        harness.api.configCalls.first { "model:zhipu\\glm-5.4" in it }

        // An empty catalog keeps the section hidden (no rows to pick).
        val emptyCatalog = InteractionHarness(this, detail(flavor = "zcode"))
        emptyCatalog.api.zcodeModelsResult = ZcodeModelsResponse(success = true, availableModels = emptyList())
        emptyCatalog.viewModel.start()
        emptyCatalog.viewModel.loadModelOptions()
        testScheduler.runCurrent()
        assertNull(emptyCatalog.viewModel.config.value.modelOptions)
    }

    @Test
    fun `dsh effort rows are fixed presets riding the model-reasoning-effort rail`() = runTest {
        // 'high' is persisted; the row set is the fixed off/low/high/max
        // presets of the agent's `reasoning_effort` config option.
        val harness = InteractionHarness(
            this,
            detail(flavor = "dsh").copy(modelReasoningEffort = "high"),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        // No catalog dependency — the rows exist before loadModelOptions().
        val config = harness.viewModel.config.first { it.effortOptions != null }
        assertEquals(
            listOf(null to "Default", "off" to "Off", "low" to "Low", "high" to "High", "max" to "Max"),
            config.effortOptions?.map { it.value to it.label },
        )
        assertEquals("high", config.effort)

        // dsh posts through the same rail as codex/opencode (hub accepts it
        // since the v29.3 web picker).
        harness.viewModel.setEffort("max")
        harness.api.configCalls.first { "modelReasoningEffort:max" in it }
        assertEquals("max", harness.sessionStore.currentDetail(IX_SESSION)?.modelReasoningEffort)

        // '' (Provider default) normalizes onto the null Default row, so the
        // clear post sends null (web maps `''` the same way).
        harness.viewModel.setEffort(null)
        harness.api.configCalls.first { "modelReasoningEffort:null" in it }
        assertNull(harness.sessionStore.currentDetail(IX_SESSION)?.modelReasoningEffort)
    }

    @Test
    fun `hermes effort rows are fixed presets riding the model-reasoning-effort rail`() = runTest {
        // 'ultra' is persisted; the row set is the fixed none…ultra presets
        // of hermes's `reasoning_effort` thought_level option.
        val harness = InteractionHarness(
            this,
            detail(flavor = "hermes").copy(modelReasoningEffort = "ultra"),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        // No catalog dependency — the rows exist before loadModelOptions().
        val config = harness.viewModel.config.first { it.effortOptions != null }
        assertEquals(
            listOf(
                null to "Default", "none" to "Off", "minimal" to "Minimal", "low" to "Low",
                "medium" to "Medium", "high" to "High", "xhigh" to "XHigh", "max" to "Max", "ultra" to "Ultra",
            ),
            config.effortOptions?.map { it.value to it.label },
        )
        assertEquals("ultra", config.effort)

        // hermes posts through the same rail as codex/opencode/dsh.
        harness.viewModel.setEffort("high")
        harness.api.configCalls.first { "modelReasoningEffort:high" in it }
        assertEquals("high", harness.sessionStore.currentDetail(IX_SESSION)?.modelReasoningEffort)

        // 'default' (Provider default) normalizes onto the null Default row,
        // so the clear post sends null (the CLI maps null onto hermes's
        // 'default').
        harness.viewModel.setEffort(null)
        harness.api.configCalls.first { "modelReasoningEffort:null" in it }
        assertNull(harness.sessionStore.currentDetail(IX_SESSION)?.modelReasoningEffort)
    }

    @Test
    fun `cursor variant rows merge machine skus and post the clicked wire`() = runTest {
        val cursorDetail = detail(flavor = "cursor", model = "composer-2.5[fast=true]").copy(
            metadata = SessionMetadata(path = "/repo/app", host = "devbox", flavor = "cursor", machineId = "m-1"),
        )
        val harness = InteractionHarness(this, cursorDetail)
        harness.api.sessionCursorModelsResult = CursorModelsResponse(
            success = true,
            availableModels = listOf(
                OpencodeModelSummary("composer-2.5[fast=true]"),
                OpencodeModelSummary("composer-2.5[]"),
            ),
        )
        harness.api.machineCursorModelsResult = CursorModelsResponse(
            success = true,
            cliModelSkus = listOf(
                OpencodeModelSummary("composer-2.5"),
                OpencodeModelSummary("composer-2.5-high"),
                OpencodeModelSummary("composer-2.5-high-fast"),
            ),
        )
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.variantOptions != null }
        // Skus replace the raw wires; the default re-pins as its best sku.
        assertEquals(
            listOf("composer-2.5-high-fast", "composer-2.5", "composer-2.5-high"),
            config.variantOptions?.map { it.value },
        )

        harness.viewModel.setModel("composer-2.5-high-fast")
        harness.api.configCalls.first { "model:composer-2.5-high-fast" in it }
        assertEquals("composer-2.5-high-fast", harness.sessionStore.currentDetail(IX_SESSION)?.model)
    }

    @Test
    fun `cursor machine catalog failure degrades to session-only wires`() = runTest {
        val cursorDetail = detail(flavor = "cursor", model = "composer-2.5[fast=true]").copy(
            metadata = SessionMetadata(path = "/repo/app", host = "devbox", flavor = "cursor", machineId = "m-1"),
        )
        val harness = InteractionHarness(this, cursorDetail)
        harness.api.sessionCursorModelsResult = CursorModelsResponse(
            success = true,
            availableModels = listOf(
                OpencodeModelSummary("composer-2.5[fast=true]"),
                OpencodeModelSummary("composer-2.5[]"),
            ),
        )
        harness.api.machineCursorModelsResult = CursorModelsResponse(success = false, error = "rpc down")
        harness.viewModel.start()
        harness.sessionStore.calls.first { calls -> calls.any { it.startsWith("loadDetail") } }

        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.variantOptions != null }
        // Without skus the raw ACP wires are the rows, default first.
        assertEquals(
            listOf("composer-2.5[fast=true]", "composer-2.5[]"),
            config.variantOptions?.map { it.value },
        )
    }

    // --------------------------------------------------------------- misc --

    @Test
    fun `draft persists on typing and restores on open`() = runTest {
        val harness = InteractionHarness(this)
        harness.drafts.map[IX_SESSION] = "restored draft"
        harness.viewModel.start()

        harness.viewModel.composer.first { it.text == "restored draft" }

        harness.viewModel.setComposerText("newer draft")
        // Debounced persist (virtual time).
        harness.viewModel.composer.first { it.text == "newer draft" }
        kotlinx.coroutines.delay(50)
        assertEquals("newer draft", harness.drafts.map[IX_SESSION])
    }

    @Test
    fun `abort posts confirm-free`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.viewModel.start()
        harness.viewModel.abortSession()
        harness.api.configCalls.first { "abort:$IX_SESSION" in it }
    }

    // ------------------------------------------------------------- the stop --
    // The web's `useStopSession.test.tsx`, case by case.

    /** Lets what is due now land, without moving time: a stop keeps a five-second timer pending. */
    private fun TestScope.settle() = testScheduler.runCurrent()

    /** Lets time pass, with what it sets off. */
    private fun TestScope.pass(ms: Long) {
        testScheduler.advanceTimeBy(ms)
        testScheduler.runCurrent()
    }

    private fun ChatViewModel.phase(): StopPhase? = stopProgress.value.phase

    /** A session whose agent is working, its conversation started. */
    private suspend fun TestScope.workingSession(): InteractionHarness {
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.viewModel.start()
        // Its Stop button is live: the hub's word on the turn has reached the screen.
        harness.viewModel.composer.first { it.canSteer }
        settle()
        return harness
    }

    /** Leaves two sends with the agent, which does not take them. */
    private suspend fun TestScope.leaveTwoRows(harness: InteractionHarness) {
        harness.window().ingestSseMessages(listOf(waitingRow("p-1", "lp-1", "first"), waitingRow("p-2", "lp-2", "second")))
        harness.viewModel.waiting.first { it.inPanel.map { row -> row.id } == listOf("p-1", "p-2") }
    }

    @Test
    fun `the notice of a stop is up at once, before the hub answers, and Stop again does nothing`() = runTest {
        val harness = workingSession()
        assertNull(harness.viewModel.stopNotice.value)

        val answer = CompletableDeferred<Unit>()
        harness.api.abortGate = answer
        harness.viewModel.abortSession()
        settle()
        assertEquals(StopPhase.STOPPING, harness.viewModel.phase())
        assertEquals(StopNoticeFacts(StopPhase.STOPPING, parkedCount = 0, pausedTasks = 0), harness.viewModel.stopNotice.value)
        assertTrue(harness.viewModel.composer.value.aborting)
        harness.viewModel.abortSession()
        assertEquals(1, harness.api.abortCalls.value.size)

        // The hub took the abort: what it holds for the session is read again.
        // That alone does not make the session stopped.
        answer.complete(Unit)
        settle()
        assertEquals(1, harness.sessionStore.calls.value.count { it == "scheduleRefresh" })
        assertEquals(StopPhase.STOPPING, harness.viewModel.phase())
        assertTrue(harness.api.forceStopCalls.value.isEmpty())
    }

    @Test
    fun `a session is stopped when the hub says its turn is over, and the notice goes by itself`() = runTest {
        val harness = workingSession()
        harness.viewModel.abortSession()
        settle()
        assertEquals(StopNoticeFacts(StopPhase.STOPPING, 0, 0), harness.viewModel.stopNotice.value)

        harness.sessionStore.setDetail(detail(thinking = false))
        settle()
        assertEquals(StopPhase.STOPPED, harness.viewModel.phase())
        assertFalse(harness.viewModel.composer.value.aborting)
        assertTrue(harness.viewModel.stopProgress.value.parkedAtOnce)
        assertEquals(StopNoticeFacts(StopPhase.STOPPED, 0, 0), harness.viewModel.stopNotice.value)
        assertTrue(harness.api.forceStopCalls.value.isEmpty())

        // Up for two seconds, and no more; the stop itself is still the last one.
        pass(1_999)
        assertNotNull(harness.viewModel.stopNotice.value)
        pass(1)
        assertNull(harness.viewModel.stopNotice.value)
        assertEquals(StopPhase.STOPPED, harness.viewModel.phase())
    }

    @Test
    fun `five seconds on, an agent still running is made to stop`() = runTest {
        val harness = workingSession()
        val answer = CompletableDeferred<Unit>()
        harness.api.forceStopGate = answer
        harness.viewModel.abortSession()
        settle()
        pass(STOP_FORCE_AFTER_MS - 1)
        assertEquals(StopPhase.STOPPING, harness.viewModel.phase())
        pass(1)
        assertEquals(StopPhase.FORCING, harness.viewModel.phase())
        assertEquals(StopNoticeFacts(StopPhase.FORCING, 0, 0), harness.viewModel.stopNotice.value)
        assertEquals(listOf(IX_SESSION to true), harness.api.forceStopCalls.value)
        settle()
        assertTrue(harness.viewModel.composer.value.aborting)

        harness.api.forceStopResult = ForceStopResponse(outcome = ForceStopOutcome.KILLED, pausedTasks = 2)
        answer.complete(Unit)
        settle()
        assertEquals(StopPhase.FORCED, harness.viewModel.phase())
        assertEquals(StopNoticeFacts(StopPhase.FORCED, 0, 2), harness.viewModel.stopNotice.value)
        // Eight seconds.
        pass(7_999)
        assertNotNull(harness.viewModel.stopNotice.value)
        pass(1)
        assertNull(harness.viewModel.stopNotice.value)
    }

    @Test
    fun `the process is ended only on the word that the session can be resumed`() = runTest {
        // A session whose path is not known could not be picked up again.
        val harness = InteractionHarness(
            this, detail(thinking = true).copy(metadata = SessionMetadata(path = "", host = "devbox", flavor = "claude")),
        )
        harness.api.forceStopResult = ForceStopResponse(outcome = ForceStopOutcome.DETACHED)
        harness.viewModel.start()
        // The screen knows the session could not be resumed, and its Stop button is live.
        harness.viewModel.uiState.first { !it.canEndProcess }
        harness.viewModel.composer.first { it.canSteer }
        settle()
        harness.viewModel.abortSession()
        settle()
        pass(STOP_FORCE_AFTER_MS)
        assertEquals(listOf(IX_SESSION to false), harness.api.forceStopCalls.value)
        assertEquals(StopPhase.DETACHED, harness.viewModel.phase())
    }

    private suspend fun TestScope.nothingTookTheAbort(code: String): InteractionHarness {
        val harness = workingSession()
        harness.api.abortFailure = ApiError(status = 503, code = code)
        harness.api.forceStopResult = ForceStopResponse(outcome = ForceStopOutcome.KILLED)
        harness.viewModel.abortSession()
        settle()
        return harness
    }

    @Test
    fun `an abort with no CLI to take it has the hub end the process at once, without the five seconds`() = runTest {
        val harness = nothingTookTheAbort("rpc_target_missing")
        assertEquals(StopPhase.FORCED, harness.viewModel.phase())
        assertEquals(1, harness.api.forceStopCalls.value.size)
    }

    @Test
    fun `an abort a wedged CLI did not answer has the hub end the process at once`() = runTest {
        val harness = nothingTookTheAbort("engine_unresponsive")
        assertEquals(StopPhase.FORCED, harness.viewModel.phase())
        assertEquals(1, harness.api.forceStopCalls.value.size)
    }

    @Test
    fun `a session the hub already calls inactive is stopped`() = runTest {
        val harness = workingSession()
        harness.api.abortFailure = ApiError(status = 409, code = "session_inactive")
        harness.viewModel.abortSession()
        settle()
        assertEquals(StopPhase.STOPPED, harness.viewModel.phase())
        pass(STOP_FORCE_AFTER_MS)
        assertTrue(harness.api.forceStopCalls.value.isEmpty())
    }

    @Test
    fun `the notice's force ends the process now, once however many times it is pressed`() = runTest {
        val harness = workingSession()
        // With no stop on, there is nothing to force.
        harness.viewModel.forceStopSession()
        settle()
        assertNull(harness.viewModel.stopNotice.value)
        assertTrue(harness.api.forceStopCalls.value.isEmpty())

        harness.api.forceStopGate = CompletableDeferred()
        harness.viewModel.abortSession()
        settle()
        harness.viewModel.forceStopSession()
        assertEquals(StopPhase.FORCING, harness.viewModel.phase())
        settle()
        assertEquals(1, harness.api.forceStopCalls.value.size)
        harness.viewModel.forceStopSession()
        settle()
        assertEquals(1, harness.api.forceStopCalls.value.size)
    }

    /** A forced stop the hub answers with [outcome]: shown as [phase], counting what is parked and offering to send it. */
    private suspend fun TestScope.assertShownAs(outcome: ForceStopOutcome, phase: StopPhase) {
        val harness = workingSession()
        harness.api.abortFailure = ApiError(status = 503, code = "rpc_target_missing")
        harness.api.forceStopResult = ForceStopResponse(outcome = outcome)
        leaveTwoRows(harness)
        harness.viewModel.abortSession()
        settle()
        assertEquals(phase, harness.viewModel.phase(), outcome.name)

        // The session does not run any more: nothing is on its way for the two rows, which are parked at once.
        harness.sessionStore.setDetail(detail(active = false, thinking = false))
        settle()
        val notice = harness.viewModel.stopNotice.first { it?.parkedCount == 2 } ?: error("the notice does not count the rows")
        assertEquals(phase, notice.phase)
        assertNull(stopNoticeLingerMs(notice), "it stays until they are sent or it is closed")
        assertTrue(harness.viewModel.stopProgress.value.parkedAtOnce)
    }

    @Test fun `the hub's already-idle is shown as stopped, with what is parked`() = runTest { assertShownAs(ForceStopOutcome.ALREADY_IDLE, StopPhase.STOPPED) }
    @Test fun `the hub's aborted is shown as stopped, with what is parked`() = runTest { assertShownAs(ForceStopOutcome.ABORTED, StopPhase.STOPPED) }
    @Test fun `the hub's killed is shown as stopped for good, with what is parked`() = runTest { assertShownAs(ForceStopOutcome.KILLED, StopPhase.FORCED) }
    @Test fun `the hub's detached is shown as marked stopped here, with what is parked`() = runTest { assertShownAs(ForceStopOutcome.DETACHED, StopPhase.DETACHED) }

    @Test
    fun `the notice's send sends what is parked and closes the notice`() = runTest {
        val harness = workingSession()
        leaveTwoRows(harness)
        harness.viewModel.abortSession()
        settle()
        harness.sessionStore.setDetail(detail(thinking = false))
        settle()
        harness.viewModel.stopNotice.first { it?.parkedCount == 2 }
        assertTrue(harness.viewModel.stopNotice.value != null)

        harness.viewModel.sendParked()
        settle()
        assertNull(harness.viewModel.stopNotice.value)
        assertEquals(listOf("p-1", "p-2"), harness.api.deliverNowCalls.value)
        // The stop itself is still the last one.
        assertEquals(StopPhase.STOPPED, harness.viewModel.phase())
    }

    @Test
    fun `in a session that is offline the notice's send resumes the session`() = runTest {
        val harness = workingSession()
        harness.viewModel.abortSession()
        settle()
        harness.sessionStore.setDetail(detail(active = false, thinking = false))
        settle()
        harness.window().ingestSseMessages(listOf(waitingRow("p-1", "lp-1", "first"), waitingRow("p-2", "lp-2", "second")))
        harness.viewModel.stopNotice.first { it?.parkedCount == 2 }

        harness.viewModel.sendParked()
        harness.sessionStore.calls.first { calls -> calls.any { it == "reopen:$IX_SESSION" } }
        settle()
        assertEquals(1, harness.sessionStore.calls.value.count { it.startsWith("reopen") })
        assertTrue(harness.api.deliverNowCalls.value.isEmpty())
        assertNull(harness.viewModel.stopNotice.value)
    }

    @Test
    fun `a row a stop left waiting is parked at once`() = runTest {
        val harness = workingSession()
        leaveTwoRows(harness)
        assertTrue(harness.viewModel.waiting.value.inPanel.none { it.parked })

        harness.viewModel.abortSession()
        settle()
        harness.sessionStore.setDetail(detail(thinking = false))
        // No moment and a half: the agent is free and did not take them because the session was stopped.
        val model = harness.viewModel.waiting.first { it.inPanel.all { row -> row.parked } && it.inThread?.row?.parked == true }
        assertEquals(listOf("p-1"), model.inThread?.let { listOf(it.row.id) })
    }

    @Test
    fun `a stop the hub could not make is said, and can be asked for again`() = runTest {
        val harness = workingSession()
        harness.api.abortFailure = ApiError(status = 503, code = "rpc_target_missing")
        harness.api.forceStopFailure = RuntimeException("hub gone")
        harness.viewModel.abortSession()
        settle()
        assertEquals(StopPhase.FAILED, harness.viewModel.phase())
        assertFalse(harness.viewModel.composer.value.aborting)
        assertEquals(StopNoticeFacts(StopPhase.FAILED, 0, 0), harness.viewModel.stopNotice.value)
        assertFalse(harness.viewModel.stopProgress.value.parkedAtOnce)

        // Retry: the same ask, the abort having had its chance.
        harness.api.forceStopFailure = null
        harness.api.forceStopResult = ForceStopResponse(outcome = ForceStopOutcome.ABORTED)
        harness.viewModel.forceStopSession()
        assertEquals(StopPhase.FORCING, harness.viewModel.phase())
        settle()
        assertEquals(StopPhase.STOPPED, harness.viewModel.phase())
        assertEquals(2, harness.api.forceStopCalls.value.size)
        assertEquals(1, harness.api.abortCalls.value.size)
    }

    @Test
    fun `a hub that does not answer in time is a failed stop`() = runTest {
        val harness = workingSession()
        harness.api.forceStopGate = CompletableDeferred()
        harness.viewModel.abortSession()
        settle()
        pass(STOP_FORCE_AFTER_MS)
        pass(FORCE_STOP_DEADLINE_MS - 1)
        assertEquals(StopPhase.FORCING, harness.viewModel.phase())
        pass(1)
        assertEquals(StopPhase.FAILED, harness.viewModel.phase())
    }

    @Test
    fun `a session that stopped after all is not left as one that could not be stopped`() = runTest {
        val harness = workingSession()
        harness.api.abortFailure = ApiError(status = 503, code = "rpc_target_missing")
        harness.api.forceStopFailure = RuntimeException("hub gone")
        harness.viewModel.abortSession()
        settle()
        assertEquals(StopPhase.FAILED, harness.viewModel.phase())
        harness.sessionStore.setDetail(detail(thinking = false))
        settle()
        assertEquals(StopPhase.STOPPED, harness.viewModel.phase())
    }

    @Test
    fun `a stop that could only be marked here keeps its notice when the turn comes back, and stops parking rows`() = runTest {
        val harness = workingSession()
        harness.api.abortFailure = ApiError(status = 503, code = "rpc_target_missing")
        harness.api.forceStopResult = ForceStopResponse(outcome = ForceStopOutcome.DETACHED)
        leaveTwoRows(harness)
        harness.viewModel.abortSession()
        settle()
        assertEquals(StopPhase.DETACHED, harness.viewModel.phase())
        // The machine answered with the turn still on, and the hub showed the session stopped for a moment.
        harness.sessionStore.setDetail(detail(thinking = false))
        settle()
        harness.viewModel.stopNotice.first { it?.parkedCount == 2 }
        assertTrue(harness.viewModel.stopProgress.value.parkedAtOnce)

        harness.sessionStore.setDetail(detail(thinking = true))
        settle()
        assertEquals(StopPhase.DETACHED, harness.viewModel.phase())
        assertFalse(harness.viewModel.stopProgress.value.parkedAtOnce)
        assertFalse(harness.viewModel.composer.value.aborting)
        assertEquals(StopNoticeFacts(StopPhase.DETACHED, 0, 0), harness.viewModel.stopNotice.value)

        // The user tries again: a new stop, and its notice.
        harness.api.abortFailure = null
        harness.viewModel.abortSession()
        settle()
        assertEquals(StopPhase.STOPPING, harness.viewModel.phase())
        assertEquals(StopNoticeFacts(StopPhase.STOPPING, 0, 0), harness.viewModel.stopNotice.value)
    }

    @Test
    fun `the notice of a stopped session is over once the agent works again`() = runTest {
        val harness = workingSession()
        harness.viewModel.abortSession()
        settle()
        harness.sessionStore.setDetail(detail(thinking = false))
        settle()
        assertEquals(StopPhase.STOPPED, harness.viewModel.phase())
        assertNotNull(harness.viewModel.stopNotice.value)

        harness.sessionStore.setDetail(detail(thinking = true))
        settle()
        assertNull(harness.viewModel.phase())
        assertFalse(harness.viewModel.stopProgress.value.parkedAtOnce)
        assertNull(harness.viewModel.stopNotice.value)
    }

    @Test
    fun `a notice closed stays closed for the rest of that stop, and the next stop is a new notice`() = runTest {
        val harness = workingSession()
        harness.viewModel.abortSession()
        settle()
        harness.sessionStore.setDetail(detail(thinking = false))
        settle()
        assertNotNull(harness.viewModel.stopNotice.value)

        // Closed by the user; what is parked changes — it stays closed.
        harness.viewModel.dismissStopNotice()
        settle()
        assertNull(harness.viewModel.stopNotice.value)
        harness.window().ingestSseMessages(listOf(waitingRow("p-1", "lp-1", "first")))
        harness.viewModel.stopNotice.first { it == null }
        harness.viewModel.waiting.first { it.inThread?.row?.parked == true }
        assertNull(harness.viewModel.stopNotice.value)
        assertEquals(StopPhase.STOPPED, harness.viewModel.phase())

        harness.sessionStore.setDetail(detail(thinking = true))
        settle()
        harness.viewModel.abortSession()
        settle()
        assertEquals(StopNoticeFacts(StopPhase.STOPPING, 0, 0), harness.viewModel.stopNotice.value)
    }

    @Test
    fun `a notice closed while the stop is under way is said again if the stop fails`() = runTest {
        val harness = workingSession()
        harness.api.abortFailure = ApiError(status = 503, code = "rpc_target_missing")
        harness.api.forceStopGate = CompletableDeferred()
        harness.viewModel.abortSession()
        settle()
        harness.viewModel.dismissStopNotice()
        settle()
        assertNull(harness.viewModel.stopNotice.value)
        assertEquals(StopPhase.FORCING, harness.viewModel.phase())

        harness.api.forceStopFailure = RuntimeException("hub gone")
        pass(FORCE_STOP_DEADLINE_MS)
        assertEquals(StopPhase.FAILED, harness.viewModel.phase())
        assertEquals(StopNoticeFacts(StopPhase.FAILED, 0, 0), harness.viewModel.stopNotice.value)
    }

    @Test
    fun `a stop leaves no snackbar of its own`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        harness.api.abortFailure = ApiError(status = 503, code = "rpc_target_missing")
        harness.api.forceStopFailure = RuntimeException("hub gone")
        val notices = mutableListOf<ChatNotice>()
        val collector = backgroundScope.launch { harness.viewModel.events.collect { if (it is ChatEvent.Notice) notices += it.notice } }
        harness.viewModel.start()
        harness.viewModel.composer.first { it.canSteer }
        settle()
        harness.viewModel.abortSession()
        settle()
        assertEquals(StopPhase.FAILED, harness.viewModel.phase())
        assertTrue(notices.isEmpty(), "$notices")
        collector.cancel()
    }

    // -------------------------------------------------------- session ops --

    @Test
    fun `explicit reopen with a superseding id migrates the draft and emits the event`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.sessionStore.reopenResult =
            ReopenSessionResponse(sessionId = "sess-2", resumed = false)
        harness.drafts.map[IX_SESSION] = "carry me over"
        harness.viewModel.start()

        var superseded: String? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            superseded = harness.viewModel.events
                .filterIsInstance<ChatEvent.SessionSuperseded>()
                .first()
                .sessionId
        }

        harness.viewModel.reopenSession()
        collector.join()

        assertEquals("sess-2", superseded)
        assertEquals("carry me over", harness.drafts.map["sess-2"])
        assertNull(harness.drafts.map[IX_SESSION])
        assertTrue(harness.sessionStore.calls.value.any { it == "reopen:$IX_SESSION" })
    }

    @Test
    fun `reopen returning the same id stays put`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.sessionStore.reopenResult =
            ReopenSessionResponse(sessionId = IX_SESSION, resumed = true)
        harness.viewModel.start()

        val events = mutableListOf<ChatEvent>()
        backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) {
            harness.viewModel.events.collect { events += it }
        }

        harness.viewModel.reopenSession()
        harness.sessionStore.calls.first { calls -> calls.any { it == "reopen:$IX_SESSION" } }
        testScheduler.advanceUntilIdle()

        assertTrue(events.none { it is ChatEvent.SessionSuperseded })
    }

    @Test
    fun `reopen 422 carries the missing-metadata sentence for the failure dialog`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.sessionStore.reopenFailure = ApiError(
            422,
            code = "reopen_missing_metadata",
            body = """{"error":"Cannot reopen","missing":["cursorSessionId"]}""",
        )
        harness.viewModel.start()

        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }

        harness.viewModel.reopenSession()
        collector.join()

        // For the app's failure dialog, not a toast (web `reportSessionActionFailure`).
        assertEquals(ChatNotice.ReopenRefused("Cannot reopen (missing: cursorSessionId)", neverAnswered = false), notice)
    }

    @Test
    fun `a reopen whose request never got through is known to be that`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.sessionStore.reopenFailure = java.io.IOException("reset")
        harness.viewModel.start()

        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }
        harness.viewModel.reopenSession()
        collector.join()

        assertEquals(ChatNotice.ReopenRefused(null, neverAnswered = true), notice)
    }

    @Test
    fun `the Reopen of the card over a failed send says Resume failed, as the web's card does`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        harness.sessionStore.reopenFailure = ApiError(500, code = "boom")
        harness.viewModel.start()

        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }
        harness.viewModel.reopenSession(fromSendFailure = true)
        collector.join()

        assertEquals(ChatNotice.ResumeFailed(ResumeFailure.Refused("boom")), notice)
    }

    @Test
    fun `delete emits SessionDeleted on success and rethrows a 409 for the dialog`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        val deleted = launch(start = CoroutineStart.UNDISPATCHED) {
            harness.viewModel.events.first { it is ChatEvent.SessionDeleted }
        }
        harness.viewModel.deleteSession()
        deleted.join()

        val conflict = ApiError(409, code = "session_active")
        harness.sessionStore.deleteFailure = conflict
        val notices = mutableListOf<ChatNotice>()
        val noticeJob = launch(start = CoroutineStart.UNDISPATCHED) {
            harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().collect { notices += it.notice }
        }
        val thrown = runCatching { harness.viewModel.deleteSession() }.exceptionOrNull()
        noticeJob.cancel()

        assertEquals(2, harness.sessionStore.calls.value.count { it == "delete:$IX_SESSION" })
        assertEquals(conflict, thrown)
        assertTrue(notices.isEmpty(), "a delete refusal stays in the dialog, never a toast")
    }

    @Test
    fun `rename trims, calls the store, and rethrows failure for the dialog`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        harness.viewModel.renameSession("  New title  ")
        assertTrue("rename:$IX_SESSION:New title" in harness.sessionStore.calls.value)

        harness.viewModel.renameSession("   ")
        assertEquals(1, harness.sessionStore.calls.value.count { it.startsWith("rename:") })

        val notices = mutableListOf<ChatNotice>()
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().collect { notices += it.notice }
        }
        harness.sessionStore.renameFailure = RuntimeException("nope")
        val thrown = runCatching { harness.viewModel.renameSession("Other") }.exceptionOrNull()
        collector.cancel()
        assertEquals("nope", thrown?.message)
        assertTrue(notices.isEmpty(), "a rename refusal stays in the dialog, never a toast")
    }

    @Test
    fun `title suggestion reaches the rename dialog's Generate, and a generated title saves through the summary endpoint`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        assertTrue(harness.viewModel.titleSuggestionAvailable.first { it }, "the hub suggests titles")
        assertEquals("Suggested title", harness.viewModel.suggestSessionTitle())

        harness.viewModel.updateSessionSummary("  Suggested title ")
        assertTrue(harness.sessionStore.calls.value.any { it == "summary:$IX_SESSION" })
    }

    @Test
    fun `translate toggle follows features, patches the flag, and surfaces failure`() = runTest {
        val harness = InteractionHarness(this)
        harness.api.featuresResult = FeaturesResponse(inputTranslation = InputTranslationFeature(available = true))
        harness.viewModel.start()

        harness.viewModel.inputTranslationAvailable.first { it }
        assertFalse(harness.viewModel.uiState.first { it.header.title.isNotEmpty() }.header.translateInput)

        // Server truth after the PATCH: the refetched detail carries the flag.
        val enabledDetail = detail().copy(metadata = detail().metadata!!.copy(translateInput = true))
        harness.sessionStore.detailToLoad = enabledDetail
        harness.viewModel.toggleTranslateInput()
        harness.api.translateCalls.first { it == listOf(IX_SESSION to true) }
        harness.viewModel.uiState.first { it.header.translateInput }

        var notice: ChatNotice? = null
        val collector = launch(start = CoroutineStart.UNDISPATCHED) {
            notice = harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().first().notice
        }
        harness.api.translateFailure = ApiError(status = 400, message = "Input translation is not configured on this hub")
        harness.viewModel.toggleTranslateInput()
        collector.join()
        assertEquals(listOf(IX_SESSION to true, IX_SESSION to false), harness.api.translateCalls.value)
        assertIs<ChatNotice.TranslateInputFailed>(notice)
        // A failed PATCH leaves the cached flag untouched.
        assertTrue(harness.sessionStore.currentDetail(IX_SESSION)?.metadata?.translateInput == true)
    }

    @Test
    fun `translate toggle follows the hub default until the session chooses`() = runTest {
        val harness = InteractionHarness(this)
        harness.api.featuresResult = FeaturesResponse(inputTranslation = InputTranslationFeature(available = true))
        harness.api.hubSettingsResult = app.hapi.protocol.wire.HubSettingsResponse(translateInputByDefault = true)
        harness.viewModel.start()

        // No explicit metadata.translateInput: the hub default turns it on.
        harness.viewModel.uiState.first { it.header.translateInput }

        val disabledDetail = detail().copy(metadata = detail().metadata!!.copy(translateInput = false))
        harness.sessionStore.detailToLoad = disabledDetail
        harness.viewModel.toggleTranslateInput()
        harness.api.translateCalls.first { it == listOf(IX_SESSION to false) }
        harness.viewModel.uiState.first { !it.header.translateInput }
    }

    @Test
    fun `translate toggle stays hidden when features are unavailable or fail`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()
        harness.viewModel.uiState.first { it.header.title.isNotEmpty() }
        assertFalse(harness.viewModel.inputTranslationAvailable.value)
    }

    // ------------------------------------------------------ slash commands --

    @Test
    fun `slash mode merges metadata names with the RPC list and filters while typing`() = runTest {
        val metadata = SessionMetadata(
            path = "/repo/app",
            host = "devbox",
            flavor = "claude",
            slashCommands = listOf("deploy", "compact"),
        )
        val harness = InteractionHarness(this, detail().copy(metadata = metadata))
        harness.api.slashCommandsResult = SlashCommandsResponse(
            success = true,
            commands = listOf(
                SlashCommand(name = "compact", description = "Compact the thread", source = "builtin"),
                SlashCommand(name = "code-review", description = null, source = "project"),
            ),
        )
        harness.viewModel.start()

        harness.viewModel.setComposerText("/")
        val all = harness.viewModel.slashSuggestions.first { it.size == 3 }
        // RPC "compact" overrides the bare metadata name and carries the description.
        assertEquals("Compact the thread", all.first { it.name == "compact" }.description)
        assertEquals(1, harness.api.slashCommandsCalls.value)

        harness.viewModel.setComposerText("/co")
        val filtered = harness.viewModel.slashSuggestions.first { it.size == 2 }
        assertEquals(listOf("compact", "code-review"), filtered.map { it.name })
        // Typing within slash mode must not refetch.
        assertEquals(1, harness.api.slashCommandsCalls.value)

        harness.viewModel.setComposerText("/co bar")
        harness.viewModel.slashSuggestions.first { it.isEmpty() }
    }

    @Test
    fun `selecting a command inserts the slash token ready for arguments`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        harness.viewModel.selectSlashCommand(SlashCommand(name = "compact", source = "builtin"))

        harness.viewModel.composer.first { it.text == "/compact " }
    }

    // ------------------------------------------------------------- skills --

    @Test
    fun `dollar mode fetches skills once ranks by name and filters while typing`() = runTest {
        val harness = InteractionHarness(this)
        harness.api.skillsResult = SkillsResponse(
            success = true,
            skills = listOf(
                SkillSummary(name = "deploy", description = "Ship it"),
                SkillSummary(name = "code-review", description = null),
                SkillSummary(name = "zeta", description = null),
            ),
        )
        harness.viewModel.start()

        harness.viewModel.setComposerText("$")
        val all = harness.viewModel.skillSuggestions.first { it.size == 3 }
        // No recency yet: pure name order.
        assertEquals(listOf("code-review", "deploy", "zeta"), all.map { it.name })
        assertEquals(1, harness.api.skillsCalls.value)

        harness.viewModel.setComposerText("\$dep")
        val filtered = harness.viewModel.skillSuggestions.first { it.size == 1 }
        assertEquals(listOf("deploy"), filtered.map { it.name })
        // Typing within `$` mode must not refetch.
        assertEquals(1, harness.api.skillsCalls.value)

        // Whitespace closes the menu.
        harness.viewModel.setComposerText("\$deploy now")
        harness.viewModel.skillSuggestions.first { it.isEmpty() }
    }

    @Test
    fun `selecting a skill inserts the token and lifts it in the recency ranking`() = runTest {
        val recent = InMemoryRecentSkills()
        val harness = InteractionHarness(this, recentSkills = recent)
        harness.api.skillsResult = SkillsResponse(
            success = true,
            skills = listOf(
                SkillSummary(name = "alpha", description = null),
                SkillSummary(name = "zeta", description = null),
            ),
        )
        harness.viewModel.start()

        harness.viewModel.selectSkill(SkillSummary(name = "zeta", description = null))

        harness.viewModel.composer.first { it.text == "\$zeta " }
        recent.timestamps.first { it.containsKey("zeta") }

        // Empty-query ranking now leads with the recently used skill.
        harness.viewModel.setComposerText("$")
        val ranked = harness.viewModel.skillSuggestions.first { it.size == 2 }
        assertEquals(listOf("zeta", "alpha"), ranked.map { it.name })
    }

    @Test
    fun `RPC failure still serves the metadata names`() = runTest {
        val metadata = SessionMetadata(
            path = "/repo/app",
            host = "devbox",
            flavor = "claude",
            slashCommands = listOf("deploy"),
        )
        val harness = InteractionHarness(this, detail().copy(metadata = metadata))
        harness.api.slashCommandsResult = SlashCommandsResponse(success = false, error = "cli wedged")
        harness.viewModel.start()

        harness.viewModel.setComposerText("/")
        val suggestions = harness.viewModel.slashSuggestions.first { it.isNotEmpty() }
        assertEquals(listOf("deploy"), suggestions.map { it.name })
    }

    // ------------------------------------------------------------- mentions --

    private fun peerSummary(
        id: String,
        name: String? = "Peer chat",
        hasContent: Boolean = true,
        /** P6q: the mention list ranks the active half ahead of the inactive one; most tests only want one segment. */
        active: Boolean = false,
    ): SessionSummary = SessionSummary(
        id = id,
        active = active,
        updatedAt = 200,
        hasConversationContent = hasContent,
        metadata = name?.let {
            SessionSummaryMetadata(path = "/work/peer", name = it)
        },
    )

    @Test
    fun `at-query merges session rows ahead of file hits and searches files once`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex"))
        harness.sessionStore.summaries.value = listOf(
            peerSummary("sess-peer-01", active = true),
            // Current session and empty stubs are never mentionable.
            peerSummary(IX_SESSION, name = "this chat"),
            peerSummary("sess-husk", name = "Husk", hasContent = false),
        )
        harness.api.fileSearchResult = FileSearchResponse(
            success = true,
            files = listOf(
                FileSearchItem(fileName = "notes.md", filePath = "docs", fullPath = "docs/notes.md", fileType = "file"),
            ),
        )
        harness.viewModel.start()

        harness.viewModel.setComposerText("check @peer")
        val suggestions = harness.viewModel.mentionSuggestions.first { it.size == 2 }

        // Sessions first (web `[...sessionHits, ...fileHits]`), husk/current excluded.
        assertEquals("session:sess-peer-01", suggestions[0].key)
        assertEquals("@Peer chat", suggestions[0].label)
        assertEquals("@\"docs/notes.md\"", suggestions[1].key)
        assertEquals("@notes.md", suggestions[1].label)
        assertEquals(listOf(Triple(IX_SESSION, "peer", 50)), harness.api.fileSearchCalls.value)

        // Retyping the query refires the file RPC once per distinct query.
        harness.viewModel.setComposerText("check @Peer")
        harness.api.fileSearchCalls.first { it.size == 2 }
        assertEquals(
            listOf(Triple(IX_SESSION, "peer", 50), Triple(IX_SESSION, "Peer", 50)),
            harness.api.fileSearchCalls.value,
        )
        harness.viewModel.mentionSuggestions.first { rows -> rows.size == 2 && rows[0].label == "@Peer chat" }
    }

    @Test
    fun `file mentions fire only for codex and copilot flavors`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "claude"))
        harness.sessionStore.summaries.value = listOf(peerSummary("sess-peer-01", active = true))
        harness.viewModel.start()

        harness.viewModel.setComposerText("@peer")
        val suggestions = harness.viewModel.mentionSuggestions.first { it.isNotEmpty() }

        assertEquals(listOf("session:sess-peer-01"), suggestions.map { it.key })
        testScheduler.advanceUntilIdle()
        assertEquals(emptyList(), harness.api.fileSearchCalls.value)
    }

    @Test
    fun `file RPC failure degrades silently to session-only rows`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "copilot"))
        harness.sessionStore.summaries.value = listOf(peerSummary("sess-peer-01", active = true))
        harness.api.fileSearchFailure = RuntimeException("hub says no")
        harness.viewModel.start()

        harness.viewModel.setComposerText("@peer")
        val suggestions = harness.viewModel.mentionSuggestions.first { it.isNotEmpty() }

        assertEquals(listOf("session:sess-peer-01"), suggestions.map { it.key })
        assertEquals(listOf(Triple(IX_SESSION, "peer", 50)), harness.api.fileSearchCalls.value)
    }

    @Test
    fun `selecting a mention replaces the word and closes the dropdown`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "claude"))
        harness.sessionStore.summaries.value = listOf(peerSummary("sess-peer-01", active = true))
        harness.viewModel.start()

        harness.viewModel.setComposerText("check @peer")
        val row = harness.viewModel.mentionSuggestions.first { it.isNotEmpty() }.single()

        harness.viewModel.selectMentionSuggestion(row)

        val expected = "check " + row.insertText + " "
        harness.viewModel.composer.first { it.text == expected }
        harness.viewModel.mentionSuggestions.first { it.isEmpty() }
    }

    @Test
    fun `mid-word prefix never queries or fires the file RPC`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex"))
        harness.sessionStore.summaries.value = listOf(peerSummary("sess-peer-01", active = true))
        harness.viewModel.start()

        harness.viewModel.setComposerText("foo@peer")
        testScheduler.advanceUntilIdle()

        assertEquals(emptyList(), harness.viewModel.mentionSuggestions.value)
        assertEquals(emptyList(), harness.api.fileSearchCalls.value)
    }

    @Test
    fun `mention detection follows the caret instead of the text tail`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex"))
        harness.sessionStore.summaries.value = listOf(peerSummary("sess-peer-01", active = true))
        harness.viewModel.start()

        // Draft whose tail is plain text — tail-only detection would miss it.
        harness.viewModel.onComposerChange("a @peer b", 7, 7) // caret right after "@peer"
        val rows = harness.viewModel.mentionSuggestions.first { it.isNotEmpty() }
        assertEquals(listOf("session:sess-peer-01"), rows.map { it.key })

        // Caret moves inside the word keep the same query (no refire)…
        harness.viewModel.onComposerChange("a @peer b", 5, 5)
        // …stepping off it (the space before '@') closes the dropdown…
        harness.viewModel.onComposerChange("a @peer b", 2, 2)
        harness.viewModel.mentionSuggestions.first { it.isEmpty() }
        // …and a selected range suppresses detection entirely (web rule).
        harness.viewModel.onComposerChange("a @peer b", 3, 8)
        harness.viewModel.mentionSuggestions.first { it.isEmpty() }
        testScheduler.advanceUntilIdle()
        // One caret-anchored query only — caret moves inside the word do not refire.
        assertEquals(listOf(Triple(IX_SESSION, "peer", 50)), harness.api.fileSearchCalls.value)
    }

    @Test
    fun `selecting a mention mid-draft swaps that word and rests the caret after it`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "claude"))
        harness.sessionStore.summaries.value = listOf(peerSummary("sess-peer-01", active = true))
        harness.viewModel.start()

        harness.viewModel.onComposerChange("a @peer b", 7, 7)
        val row = harness.viewModel.mentionSuggestions.first { it.isNotEmpty() }.single()

        harness.viewModel.selectMentionSuggestion(row)

        val expected = "a " + row.insertText + " b"
        val state = harness.viewModel.composer.first { it.text == expected }
        // The caret rests after the single mirror atom, before the pre-existing space.
        assertEquals(3, state.caretPosition)
        val edit = assertNotNull(state.input).edit
        assertEquals("a \uFFFC b", edit.mirror)
        assertEquals("sess-peer-01", edit.segments.filterIsInstance<ComposerSegment.Session>().single().id)
        harness.viewModel.mentionSuggestions.first { it.isEmpty() }
    }

    @Test
    fun `session atoms survive draft load append send wire and failure restore`() = runTest {
        val harness = InteractionHarness(this, detail(active = false))
        val vm = harness.viewModel
        val reference = "[Peer \\[notes\\]](/sessions/full%2Fpeer-id)"
        harness.drafts.map[IX_SESSION] = "see $reference"
        harness.api.sendFailures += ApiError(500, body = """{"error":"Not now"}""")
        vm.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        val restored = vm.composer.first { it.text == "see $reference" }
        assertEquals("see \uFFFC", assertNotNull(restored.input).mirror)

        vm.appendDictatedText("now")
        vm.appendComposerParagraph("terminal excerpt")
        val wire = "see $reference now\n\nterminal excerpt"
        val appended = vm.composer.first { it.text == wire }
        assertEquals("see \uFFFC now\n\nterminal excerpt", assertNotNull(appended.input).mirror)
        vm.persistComposerDraft()
        assertEquals(wire, harness.drafts.map[IX_SESSION])

        vm.sendMessage()
        assertEquals(wire, harness.api.sendCalls.first { it.isNotEmpty() }.single().second.text)
        vm.composerSendError.first { it != null }
        val previousGeneration = assertNotNull(appended.input).generation
        val afterFailure = assertNotNull(vm.composer.first { it.text == wire && (it.input?.generation ?: -1L) > previousGeneration }.input)
        assertEquals("full/peer-id", afterFailure.edit.segments.filterIsInstance<ComposerSegment.Session>().single().id)
        assertEquals(ComposerSelection(afterFailure.mirror.length), afterFailure.edit.selection)
        // A late input echo from the pre-send Editable cannot overwrite the restored document.
        vm.onComposerInputChange(assertNotNull(appended.input).copy(edit = ComposerSegments.fromSerialized("old mirror")))
        testScheduler.runCurrent()
        assertEquals(wire, vm.composer.value.text)
    }

    @Test
    fun `native segments keep literal markdown and plain suggestions replace only their ranges`() = runTest {
        val harness = InteractionHarness(this)
        val vm = harness.viewModel
        vm.start()
        vm.setComposerText("[Peer](/sessions/full-id) /he rest")
        var input = assertNotNull(vm.composer.first { it.text.endsWith("/he rest") }.input)
        vm.onComposerInputChange(input.copy(edit = input.edit.copy(selection = ComposerSelection(5))))
        input = vm.selectSlashCommand(SlashCommand(name = "help", source = "builtin"))
        assertEquals("\uFFFC /help rest", input.mirror)
        val literal = " [literal](/sessions/keep-as-text)"
        val typed = ComposerSegments.replaceText(input.edit.segments, input.mirror.length, input.mirror.length, literal)
        vm.onComposerInputChange(input.copy(edit = typed))
        vm.appendDictatedText("spoken")
        input = assertNotNull(vm.composer.first { it.text.endsWith("spoken") }.input)
        assertEquals(listOf("full-id"), input.edit.segments.filterIsInstance<ComposerSegment.Session>().map { it.id })
        assertTrue(input.mirror.contains(literal))
        val withSkill = ComposerSegments.replaceText(input.edit.segments, 2, 7, "\$dep")
        vm.onComposerInputChange(input.copy(edit = withSkill))
        val picked = vm.selectSkill(SkillSummary(name = "deploy", description = null))
        assertEquals(1, picked.edit.segments.count { it is ComposerSegment.Session })
        assertTrue(picked.mirror.startsWith("\uFFFC \$deploy "))
        val withFile = ComposerSegments.replaceText(picked.edit.segments, 2, 9, "@notes")
        vm.onComposerInputChange(picked.copy(edit = withFile))
        val filePick = vm.selectMentionSuggestion(MentionSuggestion.FileMention(
            key = "notes", label = "@notes.md", description = "docs/notes.md", insertText = "@\"docs/notes.md\"",
        ))
        assertEquals(1, filePick.edit.segments.count { it is ComposerSegment.Session })
        assertTrue(filePick.mirror.startsWith("\uFFFC @\"docs/notes.md\" "))
    }

    @Test
    fun `query change drops the previous query's file rows before the new RPC settles`() = runTest {
        val harness = InteractionHarness(this, detail(flavor = "codex"))
        harness.sessionStore.summaries.value = listOf(peerSummary("sess-peer-01", active = true))
        harness.api.fileSearchResult = FileSearchResponse(
            success = true,
            files = listOf(
                FileSearchItem(fileName = "notes.md", filePath = "docs", fullPath = "docs/notes.md", fileType = "file"),
            ),
        )
        harness.viewModel.start()

        harness.viewModel.setComposerText("@peer")
        harness.viewModel.mentionSuggestions.first { it.size == 2 }

        // Retype with the next file RPC held in flight: the previous query's
        // file row must vanish immediately (session-only interim state), and
        // the new file row only lands once the RPC settles.
        val gate = CompletableDeferred<Unit>()
        harness.api.fileSearchGate = gate
        harness.viewModel.setComposerText("@Peer")
        val interim = harness.viewModel.mentionSuggestions.first { rows ->
            rows.isNotEmpty() && rows.none { it.key == "@\"docs/notes.md\"" }
        }
        assertEquals(listOf("session:sess-peer-01"), interim.map { it.key })

        gate.complete(Unit)
        harness.viewModel.mentionSuggestions.first { rows -> rows.size == 2 && rows[1].key == "@\"docs/notes.md\"" }
        assertEquals(
            listOf(Triple(IX_SESSION, "peer", 50), Triple(IX_SESSION, "Peer", 50)),
            harness.api.fileSearchCalls.value,
        )
    }

    @Test
    fun `the mention list folds its inactive half and the action row flips the fold`() = runTest {
        val prefs = InMemoryMentionPrefs()
        val harness = InteractionHarness(this, mentionPrefs = prefs)
        harness.sessionStore.summaries.value = listOf(
            peerSummary("sess-active", name = "Busy peer").copy(active = true),
            peerSummary("sess-idle", name = "Quiet peer"),
        )
        harness.viewModel.start()

        harness.viewModel.setComposerText("@")
        // Two segments split apart by the folding row (web `buildSessionMentionSuggestions`):
        // the active session, the action, then the inactive one.
        val open = harness.viewModel.mentionSuggestions.first { rows -> rows.any { it is MentionSuggestion.ActionRow } }
        assertEquals(3, open.size)
        assertEquals("sess-active", (open[0] as MentionSuggestion.SessionMention).id)
        val toggle = open[1] as MentionSuggestion.ActionRow
        assertEquals(Mentions.INACTIVE_TOGGLE_KEY, toggle.key)
        assertTrue(toggle.expanded)
        assertEquals("sess-idle", (open[2] as MentionSuggestion.SessionMention).id)

        // Picking the row never inserts: the draft is left alone...
        val before = harness.viewModel.currentComposerInput()
        val after = harness.viewModel.selectMentionSuggestion(toggle)
        assertEquals(before, after)
        assertEquals("@", harness.viewModel.composer.value.text)

        // ...and the choice refolds the list (and is written for the next composer).
        val folded = harness.viewModel.mentionSuggestions.first { rows -> rows.size == 2 }
        assertFalse((folded[1] as MentionSuggestion.ActionRow).expanded, "the row now points at unfolding")
        assertTrue(prefs.inactiveCollapsed.first(), "the fold outlives this composer")
    }

    // ------------------------------------------------------------ dictation --

    @Test
    fun `dictated text appends to the composer with a space separator`() = runTest {
        val harness = InteractionHarness(this)
        harness.viewModel.start()

        harness.viewModel.setComposerText("fix the bug")
        harness.viewModel.appendDictatedText(" and add tests ")

        harness.viewModel.composer.first { it.text == "fix the bug and add tests" }
    }

    // ---------------------------------------------------------- scratchlist --

    @Test
    fun `park moves the draft to the scratchlist and clears the composer`() = runTest {
        val scratch = FakeScratchlist()
        val harness = InteractionHarness(this, scratchlist = scratch)

        harness.viewModel.setComposerText("try the cursor approach instead")
        harness.viewModel.composer.first { it.text.isNotEmpty() }
        harness.viewModel.parkComposerDraft()

        harness.viewModel.composer.first { it.text.isEmpty() }
        assertEquals(listOf(IX_SESSION to "try the cursor approach instead"), scratch.created)
    }

    @Test
    fun `park at the cap keeps the draft and says nothing`() = runTest {
        val scratch = FakeScratchlist().apply { createResult = { ScratchlistCreateResult.AtCap } }
        val harness = InteractionHarness(this, scratchlist = scratch)
        val notices = mutableListOf<ChatNotice>()
        val collector = backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) {
            harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().collect { notices += it.notice }
        }

        harness.viewModel.setComposerText("do not lose me")
        harness.viewModel.composer.first { it.text.isNotEmpty() }
        harness.viewModel.parkComposerDraft()
        testScheduler.runCurrent()

        assertEquals("do not lose me", harness.viewModel.composer.value.text)
        // The web leaves the draft to be parked again and says nothing of it (`HappyComposer.tsx`).
        assertTrue(notices.isEmpty())
        collector.cancel()
    }

    @Test
    fun `insertComposerText sets an empty composer and appends on a new line otherwise`() = runTest {
        val harness = InteractionHarness(this, scratchlist = FakeScratchlist())

        harness.viewModel.insertComposerText("first note")
        harness.viewModel.composer.first { it.text == "first note" }

        harness.viewModel.insertComposerText("second note")
        harness.viewModel.composer.first { it.text == "first note\nsecond note" }
    }

    @Test
    fun `scratchlist entry count feeds the session-delete hint`() = runTest {
        val scratch = FakeScratchlist()
        val harness = InteractionHarness(this, scratchlist = scratch)

        scratch.sessionState.value = ScratchlistSessionState(
            entries = listOf(
                app.hapi.protocol.wire.ScratchlistEntry("e1", "one", 1, 1),
                app.hapi.protocol.wire.ScratchlistEntry("e2", "two", 2, 2),
            ),
            loaded = true,
        )

        harness.viewModel.scratchlistCount.first { it == 2 }
    }

    @Test
    fun `attachment-only entries count toward the session-delete hint`() = runTest {
        // Web `useScratchlistCount` counts every entry — attachment-only rows
        // included — in the delete-dialog scratchlist warning; the count flow
        // must not filter empty-text entries.
        val scratch = FakeScratchlist()
        val harness = InteractionHarness(this, scratchlist = scratch)

        scratch.sessionState.value = ScratchlistSessionState(
            entries = listOf(
                app.hapi.protocol.wire.ScratchlistEntry("e1", "with text", 1, 1),
                app.hapi.protocol.wire.ScratchlistEntry("e2", "", 2, 2),
                app.hapi.protocol.wire.ScratchlistEntry("e3", "", 3, 3),
            ),
            loaded = true,
        )

        harness.viewModel.scratchlistCount.first { it == 3 }
    }

    // ---------------------------------- slice C: cursor reopen gate ------

    private fun cursorDetail(
        active: Boolean = false,
        onDiskMetadata: String? = null,
    ): Session = detail(active = active).copy(
        metadata = SessionMetadata(
            path = "/repo/app",
            host = "devbox",
            flavor = "cursor",
            cursorSessionId = "cu-1",
            cursorMigrationState = onDiskMetadata,
        ),
    )

    @Test
    fun `applicable cursor sessions probe once and a missing store closes the gate`() = runTest {
        val harness = InteractionHarness(this, cursorDetail())
        harness.api.cursorChatStoreResult = app.hapi.protocol.wire.CursorChatStoreStatus(onDisk = false, store = null)
        harness.viewModel.start()

        harness.viewModel.cursorReopenGate.first { it.disabledReason == CursorReopenGateReason.Missing }
        assertEquals(1, harness.api.cursorChatStoreCalls.value)
        assertFalse(harness.viewModel.cursorReopenGate.value.probeUnverified)

        // The pipeline picks the verdict up: the inactive bar must not offer
        // resume (web `inactiveCanResume` false branch, #1084).
        testScheduler.advanceTimeBy(150)
        testScheduler.runCurrent()
        assertFalse(harness.viewModel.uiState.value.inactiveCanResume)
    }

    @Test
    fun `probe errors soft-allow reopen with the unverified hint`() = runTest {
        val harness = InteractionHarness(this, cursorDetail())
        harness.api.cursorChatStoreFailure = RuntimeException("RPC handler not registered")
        harness.viewModel.start()

        harness.viewModel.cursorReopenGate.first { it.probeUnverified }
        assertNull(harness.viewModel.cursorReopenGate.value.disabledReason)
        // Unknown is NOT missing: send-to-resume stays available.
        testScheduler.advanceTimeBy(150)
        testScheduler.runCurrent()
        assertTrue(harness.viewModel.uiState.value.inactiveCanResume)
    }

    @Test
    fun `an on-disk store keeps the gate open and other sessions never probe`() = runTest {
        val harness = InteractionHarness(this, cursorDetail())
        harness.api.cursorChatStoreResult = app.hapi.protocol.wire.CursorChatStoreStatus(onDisk = true, store = "legacy")
        harness.viewModel.start()

        // Wait on the probe itself — the gate's open state is also the
        // initial value, so waiting on it would race ahead of the probe.
        harness.api.cursorChatStoreCalls.first { it == 1 }
        assertNull(harness.viewModel.cursorReopenGate.value.disabledReason)
        assertFalse(harness.viewModel.cursorReopenGate.value.probeUnverified)

        // Non-cursor (and active) sessions are not applicable — no probe call.
        val claude = InteractionHarness(this, detail(active = false))
        claude.viewModel.start()
        testScheduler.advanceTimeBy(150)
        testScheduler.runCurrent()
        assertEquals(0, claude.api.cursorChatStoreCalls.value)
        assertNull(claude.viewModel.cursorReopenGate.value.disabledReason)
    }

    @Test
    fun `cursor migration banner rides the session metadata`() = runTest {
        val harness = InteractionHarness(this, cursorDetail(onDiskMetadata = "in_progress"))
        harness.viewModel.start()

        harness.viewModel.cursorMigrationBanner.first { it == CursorMigrationBannerState.InProgress }

        // Sequence past start()'s own detail fetch before staging metadata
        // transitions — the scripted load overwrites whatever the map holds,
        // so a later landing would clobber the staged writes below.
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        // Hub flips to ambiguous (#873): same SSE metadata channel, new state.
        harness.sessionStore.setDetail(cursorDetail(onDiskMetadata = "ambiguous"))
        harness.viewModel.cursorMigrationBanner.first { it == CursorMigrationBannerState.Ambiguous }

        // …and clears it with the same write that flips cursorSessionProtocol.
        harness.sessionStore.setDetail(cursorDetail())
        harness.viewModel.cursorMigrationBanner.first { it == null }
    }

    @Test
    fun `session_inactive send on a missing cursor store fails without calling resume`() = runTest {
        val harness = InteractionHarness(this, cursorDetail())
        harness.api.cursorChatStoreResult = app.hapi.protocol.wire.CursorChatStoreStatus(onDisk = false, store = null)
        harness.viewModel.start()
        harness.viewModel.cursorReopenGate.first { it.disabledReason == CursorReopenGateReason.Missing }

        // The first POST must 409 (session_inactive) to enter the retry path;
        // the pre-check there refuses before POST /resume. Android sends first
        // and resumes on 409 (established interaction architecture), where the
        // web refuses in resolveSessionId before any request — the refusal
        // point, not the request count, is the ported semantics.
        harness.api.sendFailures += ApiError(409, code = "session_inactive")

        val notices = mutableListOf<ChatNotice>()
        val collector = backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) {
            harness.viewModel.events.filterIsInstance<ChatEvent.Notice>().collect { notices += it.notice }
        }
        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        harness.viewModel.composerSendError.first { it != null }
        collector.cancel()
        testScheduler.runCurrent()

        // Pre-check refuses before POST /resume: the hub is never asked.
        assertTrue(harness.api.resumeCalls.value.isEmpty())
        assertEquals(1, harness.api.sendCalls.value.size)
        // As where the web refuses before any request (`resolveSessionId`'s own `session_inactive`): nothing is
        // said by a toast; the text is back in the composer under the page's sentence — with no Reopen, since this
        // check just said the session cannot come back (web `canOfferInactiveReopen`).
        assertTrue(notices.isEmpty(), "no toast: $notices")
        val line = harness.viewModel.composerSendError.value!!
        assertEquals(SendErrorWords.Resume(ResumeFailure.SessionInactive), line.words)
        assertFalse(line.reopen)
        assertTrue(backInTheComposer(harness, "wake up"))
    }

    // ------------------------------------- composer scratchlist mode (B18b) --

    @Test
    fun `scratchlist send routing keeps a pending schedule ahead of the mode`() {
        assertFalse(scratchlistSendRouting(scratchlistMode = false, schedulePending = false))
        assertFalse(scratchlistSendRouting(scratchlistMode = false, schedulePending = true))
        assertTrue(scratchlistSendRouting(scratchlistMode = true, schedulePending = false))
        assertFalse(
            scratchlistSendRouting(scratchlistMode = true, schedulePending = true),
            "a pending scheduled send still delivers — the schedule wins (web contract)",
        )
    }

    @Test
    fun `send parks instead of sending while the mode is on and sends after exit`() = runTest {
        val scratch = FakeScratchlist()
        val harness = InteractionHarness(this, scratchlist = scratch)
        harness.viewModel.start()
        val vm = harness.viewModel

        vm.setComposerText("hold this thought")
        vm.composer.first { it.text.isNotEmpty() }
        vm.setScratchlistMode(true)
        vm.composer.first { it.routesToScratchlist }

        vm.sendMessage()
        vm.composer.first { it.text.isEmpty() }

        assertEquals(listOf(IX_SESSION to "hold this thought"), scratch.created)
        assertTrue(harness.api.sendCalls.value.isEmpty(), "the draft was parked, not sent")

        vm.setScratchlistMode(false)
        vm.composer.first { !it.routesToScratchlist }
        vm.setComposerText("real message")
        vm.sendMessage()
        assertEquals("real message", harness.api.sendCalls.first { it.isNotEmpty() }.single().second.text)
    }

    @Test
    fun `promote to queue delivers the entry text as a durable-queue send and exits the mode`() = runTest {
        val harness = InteractionHarness(this, scratchlist = FakeScratchlist())
        harness.viewModel.start()
        val vm = harness.viewModel
        vm.setScratchlistMode(true)
        vm.composer.first { it.routesToScratchlist }

        val accepted = vm.sendScratchlistEntryToQueue(ScratchlistEntry("e1", "ship this note", 1, 1))

        assertTrue(accepted)
        vm.composer.first { !it.routesToScratchlist }
        val (session, request) = harness.api.sendCalls.first { it.isNotEmpty() }.single()
        assertEquals(IX_SESSION, session)
        assertEquals("ship this note", request.text)
        assertEquals("queue", request.deliveryMode)
    }

    @Test
    fun `promote to queue stages hub blobs through the chat upload pipeline`() = runTest {
        val fetched = mutableListOf<String>()
        val harness = InteractionHarness(
            this,
            scratchlist = FakeScratchlist(),
            blobFetcher = ScratchlistPromoter.AttachmentFetcher { _, attachmentId ->
                fetched += attachmentId
                ScratchlistAttachmentFile(byteArrayOf(1, 2, 3, 4), "image/png")
            },
        )
        harness.viewModel.start()
        val entry = ScratchlistEntry(
            "e1", "with a blob", 1, 1,
            attachments = listOf(
                ScratchlistAttachment("a1", "blob.png", "image/png", 4, "hapi-hub:scratchlist/a1")
            ),
        )

        val accepted = harness.viewModel.sendScratchlistEntryToQueue(entry)

        assertTrue(accepted)
        assertEquals(listOf("a1"), fetched)
        assertEquals(listOf("blob.png"), harness.api.uploadCalls.value)
        val request = harness.api.sendCalls.value.single().second
        val metadata = request.attachments!!.single()
        assertEquals("a1", metadata.id)
        assertEquals("blob.png", metadata.filename)
        assertEquals("/uploads/ok", metadata.path)
        assertTrue(metadata.previewUrl!!.startsWith("data:image/png;base64,"))
    }

    @Test
    fun `promote to queue staging failure keeps the entry, rolls back and never sends`() = runTest {
        val harness = InteractionHarness(
            this,
            scratchlist = FakeScratchlist(),
            blobFetcher = ScratchlistPromoter.AttachmentFetcher { _, attachmentId ->
                if (attachmentId == "bad") null
                else ScratchlistAttachmentFile(byteArrayOf(1), "image/png")
            },
        )
        harness.viewModel.start()
        val vm = harness.viewModel
        val entry = ScratchlistEntry(
            "e1", "half staged", 1, 1,
            attachments = listOf(
                ScratchlistAttachment("good", "good.png", "image/png", 4, "hapi-hub:scratchlist/good"),
                ScratchlistAttachment("bad", "bad.png", "image/png", 4, "hapi-hub:scratchlist/bad"),
            ),
        )

        val accepted = vm.sendScratchlistEntryToQueue(entry)

        assertFalse(accepted)
        assertTrue(harness.api.sendCalls.value.isEmpty(), "a failed stage never reaches sendMessage")
        assertEquals(listOf("good.png"), harness.api.uploadCalls.value)
        assertEquals(listOf("/uploads/ok"), harness.api.deleteUploadCalls.value, "the staged upload is rolled back")
    }

    @Test
    fun `promote to queue reports rejection when the hub send itself fails`() = runTest {
        val harness = InteractionHarness(this, scratchlist = FakeScratchlist())
        harness.viewModel.start()
        harness.api.sendFailures += RuntimeException("hub down")

        val accepted = harness.viewModel.sendScratchlistEntryToQueue(ScratchlistEntry("e1", "retry me", 1, 1))

        assertFalse(accepted)
        assertTrue(harness.api.sendCalls.value.isNotEmpty(), "the send was attempted")
    }

    @Test
    fun `promote to composer exits the mode, inserts the text and rehydrates attachments`() = runTest {
        val harness = InteractionHarness(
            this,
            scratchlist = FakeScratchlist(),
            blobFetcher = ScratchlistPromoter.AttachmentFetcher { _, attachmentId ->
                ScratchlistAttachmentFile(byteArrayOf(1), "image/png")
            },
            pickPreparer = ScratchlistPromoter.PickPreparer { attachment, bytes, mimeType ->
                PreparedAttachment(
                    id = "pick-${attachment.id}",
                    filename = attachment.filename,
                    mimeType = mimeType,
                    bytes = bytes,
                    previewBytes = null,
                )
            },
        )
        val vm = harness.viewModel
        vm.setScratchlistMode(true)
        vm.composer.first { it.routesToScratchlist }

        vm.promoteScratchlistEntryToComposer(
            ScratchlistEntry(
                "e1", "finish this thought", 1, 1,
                attachments = listOf(
                    ScratchlistAttachment("a1", "note.png", "image/png", 4, "hapi-hub:scratchlist/a1")
                ),
            )
        )

        vm.composer.first { !it.routesToScratchlist }
        vm.composer.first { it.text == "finish this thought" }
        vm.attachments.items.first { chips -> chips.any { it.id == "pick-a1" } }
        assertEquals(
            listOf("note.png"),
            harness.api.uploadCalls.first { it.isNotEmpty() },
            "the rehydrated pick re-uploads through the chat pipeline",
        )
    }

    @Test
    fun `promote to composer warns when an attachment fails to rehydrate`() = runTest {
        val harness = InteractionHarness(
            this,
            scratchlist = FakeScratchlist(),
            blobFetcher = ScratchlistPromoter.AttachmentFetcher { _, attachmentId ->
                if (attachmentId == "a2") null
                else ScratchlistAttachmentFile(byteArrayOf(1), "image/png")
            },
            pickPreparer = ScratchlistPromoter.PickPreparer { attachment, bytes, mimeType ->
                PreparedAttachment(
                    id = "pick-${attachment.id}",
                    filename = attachment.filename,
                    mimeType = mimeType,
                    bytes = bytes,
                    previewBytes = null,
                )
            },
        )
        val vm = harness.viewModel

        vm.promoteScratchlistEntryToComposer(
            ScratchlistEntry(
                "e1", "half comes back", 1, 1,
                attachments = listOf(
                    ScratchlistAttachment("a1", "one.png", "image/png", 4, "hapi-hub:scratchlist/a1"),
                    ScratchlistAttachment("a2", "two.png", "image/png", 4, "hapi-hub:scratchlist/a2"),
                ),
            )
        )

        vm.attachments.items.first { chips -> chips.any { it.id == "pick-a1" } }
    }

    // ------------------------------------------- park attachment migration --

    @Test
    fun `park migrates ready chips to hub blobs and cleans the chat upload`() = runTest {
        val scratch = FakeScratchlist()
        val harness = InteractionHarness(this, scratchlist = scratch)
        val vm = harness.viewModel

        vm.attachments.add(preparedShot())
        vm.attachments.items.first { chips -> chips.size == 1 && chips[0].status == ComposerAttachmentStatus.Ready }
        vm.setComposerText("park with a picture")
        vm.composer.first { it.text.isNotEmpty() }

        vm.parkComposerDraft()

        vm.composer.first { it.text.isEmpty() }
        assertEquals(listOf("shot.jpg" to "image/jpeg"), scratch.uploaded)
        assertEquals(listOf(IX_SESSION to "park with a picture"), scratch.created)
        val migrated = scratch.createdAttachments.single().single()
        assertEquals("hub-att-0", migrated.id)
        assertEquals("hapi-hub:scratchlist/shot.jpg", migrated.path)
        vm.attachments.items.first { it.isEmpty() }
        assertTrue(
            harness.api.deleteUploadCalls.value.contains("/uploads/ok"),
            "the chat upload is deleted once the entry write is accepted",
        )
    }

    @Test
    fun `park migration failure keeps the draft and chips and frees the hub blob`() = runTest {
        val scratch = FakeScratchlist().apply {
            uploadResult = { ScratchlistUploadResult.Failed("hub down") }
        }
        val harness = InteractionHarness(this, scratchlist = scratch)
        val vm = harness.viewModel

        vm.attachments.add(preparedShot())
        vm.attachments.items.first { chips -> chips.size == 1 && chips[0].status == ComposerAttachmentStatus.Ready }
        vm.setComposerText("do not lose me")
        vm.composer.first { it.text.isNotEmpty() }

        vm.parkComposerDraft()

        assertTrue(scratch.created.isEmpty(), "the entry is never written on a failed migration")
        assertEquals("do not lose me", vm.composer.value.text)
        vm.attachments.items.first { chips -> chips.size == 1 && chips[0].status == ComposerAttachmentStatus.Ready }
    }

    // ------------------------------------------- a send stopped on its wire --
    // The web's `PendingUserMessages.test.tsx` and `UserMessage.failed.test.tsx`, where a send's
    // request is still out from this device.

    /** A conversation whose stopped sends are watched, started, with nothing said yet. */
    private suspend fun TestScope.wireHarness(): InteractionHarness {
        val harness = InteractionHarness(this, withStoppedSends = true)
        harness.viewModel.start()
        harness.window()
        settle()
        return harness
    }

    /** Sends [text] and holds its request on the wire; the row the conversation shows for it. */
    private suspend fun TestScope.sendOnItsWire(harness: InteractionHarness, text: String = "stop this one"): QueuedRowUi {
        harness.api.sendGate = CompletableDeferred()
        harness.viewModel.setComposerText(text)
        harness.viewModel.sendMessage()
        val row = harness.viewModel.waiting.first { it.inThread != null || it.inPanel.isNotEmpty() }
            .let { listOfNotNull(it.inThread?.row) + it.inPanel }.first()
        settle()
        return row
    }

    /** What the chat is told from now on. */
    private fun TestScope.noticesOf(harness: InteractionHarness): List<ChatNotice> {
        val heard = ArrayList<ChatNotice>()
        backgroundScope.launch {
            harness.viewModel.events.collect { (it as? ChatEvent.Notice)?.let { heard += it.notice } }
        }
        return heard
    }

    private fun InteractionHarness.stopped() = stopped!!.ledger

    private suspend fun rowsOf(harness: InteractionHarness) = harness.window().state.value.messages

    @Test
    fun `while its request is on the wire a send offers edit and cancel, and stops being this device's to stop once the hub has it`() = runTest {
        val harness = wireHarness()
        val row = sendOnItsWire(harness)

        assertTrue(row.canStopSend)
        assertFalse(row.canAct, "the hub has echoed nothing of it yet")
        assertTrue(row.sending)

        // The hub took the request; nothing of it is left on this device to stop.
        harness.api.sendGate!!.complete(Unit)
        harness.viewModel.composer.first { !it.isSending }
        settle()
        val after = harness.viewModel.waiting.value.let { listOfNotNull(it.inThread?.row) + it.inPanel }.first()
        assertFalse(after.canStopSend)
        assertTrue(harness.api.sendsStopped.value.isEmpty())
        assertTrue(harness.api.pageCancels.value.isEmpty())
    }

    @Test
    fun `x stops on the device a send whose request is still on the wire, and tells the hub at once, by local id`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        val row = sendOnItsWire(harness)

        harness.viewModel.cancelQueuedMessage(row.id)
        settle()

        assertEquals(listOf("local-1"), harness.api.sendsStopped.value, "its request is aborted here")
        assertEquals(listOf("local-1"), harness.api.pageCancels.value, "the hub hears of the cancel now, as the page's own request")
        assertTrue(harness.api.cancelCalls.value.isEmpty(), "not waited for, and not the user's own request")
        assertTrue(harness.stopped().isAborted(IX_SESSION, "local-1"), "remembered until the hub has answered for it")
        assertTrue(rowsOf(harness).isEmpty(), "the row goes at once")
        assertTrue(heard.isEmpty(), "nothing is said here: whether the hub heard is the reconciler's to settle, and to say")
    }

    @Test
    fun `and how the cancel went is said once the hub has answered for it`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        val row = sendOnItsWire(harness)
        harness.api.queuedState = { ids -> QueuedStateResponse(queuedLocalIds = emptyList(), invokedLocalMessages = emptyList(), cancelledBeforeArrivalLocalIds = ids) }

        harness.viewModel.cancelQueuedMessage(row.id)
        settle()
        assertTrue(heard.isEmpty())
        assertTrue(harness.api.queuedStateAsks.value.isEmpty(), "asked after a pause, not at once")

        pass(1_000)

        assertEquals(listOf(ChatNotice.SendCancelled), heard)
        assertFalse(harness.stopped().isAborted(IX_SESSION, "local-1"))
        val asks = harness.api.queuedStateAsks.value.size
        pass(30_000)
        assertEquals(asks, harness.api.queuedStateAsks.value.size, "nothing left to ask about")
    }

    @Test
    fun `tells the hub of a cancel on the wire even when the hub cannot answer, and says nothing of it`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        harness.api.pageCancelFailure = IllegalStateException("down")
        val row = sendOnItsWire(harness)

        harness.viewModel.cancelQueuedMessage(row.id)
        settle()

        assertEquals(listOf("local-1"), harness.api.pageCancels.value)
        assertEquals(listOf("local-1"), harness.api.sendsStopped.value)
        assertTrue(heard.isEmpty())
        assertTrue(harness.stopped().isAborted(IX_SESSION, "local-1"))
    }

    @Test
    fun `asks the hub when the request settled in the breath between the tap and the stop`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        // The device's own copy of a row whose request is settled and gone from this device's hands.
        harness.window().appendOptimistic(buildOptimisticMessage("local-9", "just landed", createdAt = 1))
        settle()

        harness.viewModel.cancelQueuedMessage("local-9")
        settle()

        assertEquals(listOf("local-9"), harness.api.cancelCalls.value, "the user's own cancel, by local id: the hub knows a row by it too")
        assertEquals(listOf(ChatNotice.SendCancelled), heard)
        assertTrue(rowsOf(harness).isEmpty())
        assertTrue(harness.stopped().abortedOf(IX_SESSION).isEmpty())
    }

    @Test
    fun `a send the hub already has, its request still out here, is cancelled on the hub - the request stopped here first`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        val row = sendOnItsWire(harness)
        // The hub's echo lands while the request is still out.
        val own = rowsOf(harness).single()
        harness.window().ingestSseMessages(listOf(own.copy(wire = own.wire.copy(id = "srv-1", seq = 3))))
        settle()

        harness.viewModel.cancelQueuedMessage("srv-1")
        settle()

        assertEquals(listOf("local-1"), harness.api.sendsStopped.value)
        assertEquals(listOf("srv-1"), harness.api.cancelCalls.value)
        assertEquals(listOf(ChatNotice.SendCancelled), heard)
        assertTrue(rowsOf(harness).isEmpty())
        assertFalse(harness.stopped().isAborted(IX_SESSION, "local-1"), "over, for a request sent once")
    }

    @Test
    fun `edit stops a send that is on the wire, and takes the text back once the hub has answered for the cancel`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        harness.api.pageCancelGate = CompletableDeferred()
        val row = sendOnItsWire(harness, "said too soon")

        harness.viewModel.editQueuedMessage(row.id)
        settle()

        assertEquals(listOf("local-1"), harness.api.sendsStopped.value)
        assertEquals(listOf("local-1"), harness.api.pageCancels.value, "asked of the hub at once, as the page's own request")
        assertEquals("", harness.viewModel.composer.value.text, "not before the hub's word")
        assertTrue(rowsOf(harness).isEmpty())
        assertEquals("said too soon", harness.stopped().keptCopiesOf(IX_SESSION, "local-1").single().text, "meanwhile the message is carried")

        harness.api.pageCancelGate!!.complete(Unit)
        settle()

        assertEquals("said too soon", harness.viewModel.composer.value.text)
        assertTrue(harness.stopped().keptCopiesOf(IX_SESSION, "local-1").isEmpty(), "nothing left to carry")
        assertTrue(heard.isEmpty())
    }

    @Test
    fun `the text goes back only into an empty composer - a draft there is the user's, and the message is left on its way`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        val row = sendOnItsWire(harness)
        harness.viewModel.setComposerText("the next message")

        harness.viewModel.editQueuedMessage(row.id)
        settle()

        assertEquals(listOf(ChatNotice.SendEditDraftKept), heard)
        assertTrue(harness.api.sendsStopped.value.isEmpty())
        assertTrue(harness.api.pageCancels.value.isEmpty())
        assertEquals("the next message", harness.viewModel.composer.value.text)
        assertEquals("local-1", harness.viewModel.waiting.value.inThread?.row?.id)
    }

    @Test
    fun `nor when the hub does not answer - the message is kept as not sent, and is not to be sent again meanwhile`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        harness.api.pageCancelFailure = IllegalStateException("offline")
        val row = sendOnItsWire(harness, "said too soon")

        harness.viewModel.editQueuedMessage(row.id)
        settle()

        assertEquals(listOf(ChatNotice.SendEditNotReachedKept), heard)
        assertEquals("", harness.viewModel.composer.value.text, "the original request may still reach the agent")
        val copy = harness.stopped().failedCopiesOf(IX_SESSION).single()
        assertEquals("said too soon", copy.text)
        val keptRow = rowsOf(harness).single()
        assertEquals(copy.id, keptRow.id, "in the thread as a failed row, to be edited from there")
        assertEquals(MessageStatus.Failed, keptRow.status)
        assertTrue(harness.stopped().isAborted(IX_SESSION, "local-1"), "the abort is remembered: the reconciler has the send")
        assertEquals(setOf(copy.id), harness.viewModel.sendAwaitingCancel.value)
    }

    @Test
    fun `nor when the hub could not cancel it - the row is put back as one whose outcome is unknown, the user's to resolve`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        harness.api.pageCancelResult = CancelMessageResponse("busy", localId = "local-1")
        val row = sendOnItsWire(harness, "said too soon")

        harness.viewModel.editQueuedMessage(row.id)
        settle()

        assertEquals(ChatNotice.SendEditBusyNotRestored, heard.first())
        assertEquals("", harness.viewModel.composer.value.text)
        assertEquals("local-1", rowsOf(harness).single().localId)
        assertEquals(MessageStatus.Indeterminate, rowsOf(harness).single().status)
        assertTrue(harness.stopped().keptCopiesOf(IX_SESSION, "local-1").isEmpty())
    }

    @Test
    fun `says so when the agent took it before its edit could stop it - a sent message, and not to be edited`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        val taken = buildOptimisticMessage("local-1", "said too soon", createdAt = 1).withInvokedAt(77).wire.let { it.copy(id = "srv-1", seq = 3) }
        harness.api.pageCancelResult = CancelMessageResponse("invoked", message = taken)
        val row = sendOnItsWire(harness, "said too soon")

        harness.viewModel.editQueuedMessage(row.id)
        settle()

        // Then, as for any stopped send found taken, the ledger says so too (web `useAbortedSendReconciler`).
        assertEquals(ChatNotice.SendEditAlreadyInvoked, heard.first())
        assertEquals(ChatNotice.SendCancelTooLate, heard.last())
        assertEquals("", harness.viewModel.composer.value.text)
        assertEquals("srv-1", rowsOf(harness).single().id)
        assertEquals(MessageStatus.Sent, rowsOf(harness).single().status)
        assertTrue(harness.stopped().keptCopiesOf(IX_SESSION, "local-1").isEmpty())
    }

    @Test
    fun `a draft typed while the hub was asked keeps the copy as a failed row`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        harness.api.pageCancelGate = CompletableDeferred()
        val row = sendOnItsWire(harness, "said too soon")
        harness.viewModel.editQueuedMessage(row.id)
        settle()
        harness.viewModel.setComposerText("typed meanwhile")

        harness.api.pageCancelGate!!.complete(Unit)
        settle()

        assertEquals(listOf(ChatNotice.SendEditKeptAsUnsent), heard)
        assertEquals("typed meanwhile", harness.viewModel.composer.value.text)
        val copy = harness.stopped().failedCopiesOf(IX_SESSION).single()
        assertEquals("said too soon", copy.text)
        assertTrue(rowsOf(harness).any { it.id == copy.id && it.status == MessageStatus.Failed })
        assertEquals(AbortedSendWord.ACCEPTED, harness.stopped().list(IX_SESSION).single().word)
    }

    @Test
    fun `a copy kept as a failed row offers no retry and no edit until the hub says the cancel stands, and both once it has`() = runTest {
        val harness = wireHarness()
        noticesOf(harness)
        harness.api.pageCancelFailure = IllegalStateException("offline")
        val row = sendOnItsWire(harness, "said too soon")
        harness.viewModel.editQueuedMessage(row.id)
        settle()
        val copy = harness.stopped().failedCopiesOf(IX_SESSION).single()

        harness.viewModel.retryFailedMessage(copy.id)
        settle()
        assertEquals(1, harness.api.sendCalls.value.size, "not sent again meanwhile: the same prompt would go out twice")
        harness.viewModel.editFailedMessage(copy.id)
        settle()
        assertEquals("", harness.viewModel.composer.value.text, "not edited from there either")
        assertTrue(rowsOf(harness).any { it.id == copy.id })

        // The hub is asked again, and now answers.
        harness.api.pageCancelFailure = null
        pass(1_000)
        assertTrue(harness.viewModel.sendAwaitingCancel.value.isEmpty())

        harness.api.sendGate = null
        harness.viewModel.retryFailedMessage(copy.id)
        settle()
        assertEquals(2, harness.api.sendCalls.value.size)
        assertEquals(copy.id, harness.api.sendCalls.value.last().second.localId, "under its own id: a retry under the old one would be turned away")
        assertTrue(rowsOf(harness).none { it.id == copy.id && it.status == MessageStatus.Failed })
    }

    @Test
    fun `x on a failed row tells the hub at once and remembers the cancel - the request may have landed after all`() = runTest {
        val harness = wireHarness()
        harness.api.sendFailures.addLast(RuntimeException("boom"))
        harness.viewModel.setComposerText("never left")
        harness.viewModel.sendMessage()
        settle()
        assertEquals(MessageStatus.Failed, rowsOf(harness).single().status)

        harness.viewModel.dropFailedMessage("local-1")
        settle()

        assertTrue(rowsOf(harness).isEmpty())
        assertEquals(listOf("local-1"), harness.api.pageCancels.value)
        assertTrue(harness.stopped().isAborted(IX_SESSION, "local-1"))
    }

    @Test
    fun `leaving the chat while the hub is asked keeps the copy as its failed row, and it is there when the chat opens again`() = runTest {
        val harness = wireHarness()
        harness.api.pageCancelGate = CompletableDeferred()
        val row = sendOnItsWire(harness, "said too soon")
        harness.viewModel.editQueuedMessage(row.id)
        settle()

        harness.viewModel.stop()
        harness.api.pageCancelGate!!.complete(Unit)
        settle()

        val copy = harness.stopped().failedCopiesOf(IX_SESSION).single()
        assertEquals("said too soon", copy.text)
        assertEquals("", harness.viewModel.composer.value.text, "nobody is left to hand the text to")

        val again = InteractionHarness(this, stoppedSends = harness.stopped)
        noticesOf(again)
        again.viewModel.start()
        val window = again.window()
        settle()

        assertEquals(listOf(copy.id), window.state.value.messages.map { it.id })
        assertEquals(MessageStatus.Failed, window.state.value.messages.single().status)
    }

    @Test
    fun `what was said of a stopped send while its chat was closed is said when the chat opens`() = runTest {
        val harness = wireHarness()
        val row = sendOnItsWire(harness)
        harness.viewModel.cancelQueuedMessage(row.id)
        settle()
        harness.viewModel.stop()

        // The ledger goes on watching without the chat; the hub answers for the row it holds.
        pass(1_000)
        assertTrue(harness.api.pageCancels.value.size >= 1)

        val again = InteractionHarness(this, stoppedSends = harness.stopped)
        val heard = noticesOf(again)
        again.viewModel.start()
        settle()

        assertEquals(listOf(ChatNotice.SendCancelled), heard)
        assertTrue(again.viewModel.waiting.value.inThread == null)
    }

    @Test
    fun `a retry stopped on its wire stays watched after the hub's answer for its row`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        harness.api.sendFailures.addLast(RuntimeException("boom"))
        harness.viewModel.setComposerText("said twice")
        harness.viewModel.sendMessage()
        settle()
        assertEquals(MessageStatus.Failed, rowsOf(harness).single().status)

        harness.api.sendGate = CompletableDeferred()
        harness.viewModel.retryFailedMessage("local-1")
        val sending = harness.viewModel.waiting.first { it.inThread?.row?.canStopSend == true || it.inPanel.any { it.canStopSend } }
            .let { listOfNotNull(it.inThread?.row) + it.inPanel }.first { it.canStopSend }
        settle()
        assertTrue(sending.canStopSend)
        harness.viewModel.cancelQueuedMessage(sending.id)
        settle()

        assertEquals(2, harness.api.sendCalls.value.size)
        assertEquals(listOf("local-1"), harness.api.sendsStopped.value)
        assertEquals(listOf("local-1"), harness.api.pageCancels.value)
        assertTrue(harness.stopped().list(IX_SESSION).single().again, "a message sent before: one more request of it may be on its way")

        pass(1_000)

        assertEquals(listOf(ChatNotice.SendCancelled), heard)
        val entry = harness.stopped().list(IX_SESSION).single()
        assertEquals(AbortedSendWord.CANCELLED, entry.word)
        assertTrue(harness.stopped().isAborted(IX_SESSION, "local-1"), "the hub's answer for one row of it is not the end")
    }

    /** A failed row the hub echoed after all: `server-failed` for the local id `local-5`. */
    private suspend fun TestScope.echoedFailedRow(harness: InteractionHarness) {
        val own = buildOptimisticMessage("local-5", "did not get through", createdAt = 1)
        harness.window().appendOptimistic(own.copy(wire = own.wire.copy(id = "server-failed", seq = 2), status = MessageStatus.Failed))
        settle()
    }

    @Test
    fun `edit on a failed row the hub echoed cancels it there first, and hands the text back once the hub says it is cancelled`() = runTest {
        val harness = wireHarness()
        echoedFailedRow(harness)

        harness.viewModel.editFailedMessage("local-5")
        settle()

        assertEquals(listOf("server-failed"), harness.api.cancelCalls.value, "or the edited message would be sent twice")
        assertEquals("did not get through", harness.viewModel.composer.value.text)
        assertTrue(rowsOf(harness).isEmpty())
    }

    @Test
    fun `and not when the agent had already taken it`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        echoedFailedRow(harness)
        val taken = buildOptimisticMessage("local-5", "did not get through", createdAt = 1).withInvokedAt(9_000).wire
            .let { it.copy(id = "server-failed", seq = 2) }
        harness.api.cancelResult = CancelMessageResponse("invoked", message = taken)

        harness.viewModel.editFailedMessage("local-5")
        settle()

        assertEquals(listOf(ChatNotice.SendEditAlreadyInvoked), heard)
        assertEquals("", harness.viewModel.composer.value.text, "the text in the composer would send the message a second time")
        assertEquals("server-failed", rowsOf(harness).single().id)
    }

    @Test
    fun `nor when the hub could not cancel it - the failed row is left as one whose outcome is unknown`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        echoedFailedRow(harness)
        harness.api.cancelResult = CancelMessageResponse("busy", localId = "local-5")

        harness.viewModel.editFailedMessage("local-5")
        settle()

        assertEquals(listOf(ChatNotice.SendEditBusyNotRestored), heard)
        assertEquals("", harness.viewModel.composer.value.text)
        assertEquals(MessageStatus.Indeterminate, rowsOf(harness).single().status)
    }

    @Test
    fun `a send stopped while its session was coming back does not go out, and nothing of it is kept as a failed send`() = runTest {
        val harness = InteractionHarness(this, detail(active = false), withStoppedSends = true)
        val heard = noticesOf(harness)
        harness.api.sendFailures += ApiError(409, code = "session_inactive")
        harness.api.resumeResult = ResumeSessionResponse(sessionId = IX_SESSION)
        harness.api.resumeGate = CompletableDeferred()
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }

        harness.viewModel.setComposerText("wake up")
        harness.viewModel.sendMessage()
        harness.api.resumeCalls.first { it.isNotEmpty() }
        settle()
        // Its request is not out — the session is being resumed — and it is still this device's to stop.
        val row = harness.viewModel.waiting.value.let { listOfNotNull(it.inThread?.row) + it.inPanel }.first()
        assertTrue(row.canStopSend)

        harness.viewModel.cancelQueuedMessage(row.id)
        settle()

        assertTrue(rowsOf(harness).isEmpty())
        assertEquals(listOf("local-1"), harness.api.pageCancels.value)
        assertTrue(harness.api.sendsStopped.value.isEmpty(), "there was no request to abort")

        harness.api.resumeGate!!.complete(Unit)
        settle()

        assertEquals(1, harness.api.sendCalls.value.size, "it does not go out once the session is back")
        assertTrue(harness.viewModel.sendFailures.value.isEmpty())
        assertTrue(heard.isEmpty(), "the session came back: there is nothing to say of it but the hub's word")
    }

    // ------------------------------------------ sends typed behind another --
    // The web's `useSendMessage.test.tsx` (the pipeline) and `PendingUserMessages.test.tsx`.

    /** Every row the conversation draws for messages the agent does not have yet, the thread's first. */
    private fun allRows(harness: InteractionHarness): List<QueuedRowUi> =
        harness.viewModel.waiting.value.let { listOfNotNull(it.inThread?.row) + it.inPanel }

    /** What reached the hub's door, in the order posted. */
    private fun posted(harness: InteractionHarness): List<String> = harness.api.sendCalls.value.map { it.second.text }

    /** Types another message behind what is on its hands. */
    private suspend fun TestScope.typeBehind(harness: InteractionHarness, text: String): QueuedRowUi {
        harness.viewModel.setComposerText(text)
        harness.viewModel.sendMessage()
        settle()
        return allRows(harness).first { it.text == text }
    }

    @Test
    fun `posts one at a time, in the order typed, while every row goes up at once - and the one behind waits two seconds at most`() = runTest {
        val harness = wireHarness()
        sendOnItsWire(harness, "first")
        val second = typeBehind(harness, "second")
        val third = typeBehind(harness, "third")

        assertEquals(listOf("first", "second", "third"), allRows(harness).map { it.text })
        assertEquals(listOf("first"), posted(harness))
        assertTrue(allRows(harness).all { it.sending }, "each says it is on its way from the moment it is sent")
        assertTrue(second.canStopSend && third.canStopSend, "what waits here is this device's to stop too")
        assertFalse(harness.viewModel.composer.value.isSending, "a live session does not lock the composer")

        harness.api.sendGate!!.complete(Unit)
        settle()
        assertEquals(listOf("first"), posted(harness), "the second waits for the agent to take the first")
        pass(2_000)
        assertEquals(listOf("first", "second"), posted(harness), "two seconds at most, then the hub holds it")
        pass(2_000)
        assertEquals(listOf("first", "second", "third"), posted(harness))
    }

    @Test
    fun `the one behind goes as soon as the agent has taken the first`() = runTest {
        val harness = wireHarness()
        val first = sendOnItsWire(harness, "first")
        typeBehind(harness, "second")
        harness.api.sendGate!!.complete(Unit)
        settle()
        assertEquals(listOf("first"), posted(harness))

        harness.window().markConsumed(listOf(first.localId!!), 5L)
        settle()

        assertEquals(listOf("first", "second"), posted(harness))
    }

    @Test
    fun `the one behind goes at once when the hub drops the first`() = runTest {
        val harness = wireHarness()
        val first = sendOnItsWire(harness, "first")
        typeBehind(harness, "second")
        harness.api.sendGate!!.complete(Unit)
        settle()
        assertEquals(listOf("first"), posted(harness))

        harness.viewModel.cancelQueuedMessage(first.id)
        settle()

        assertEquals(listOf("first", "second"), posted(harness))
    }

    @Test
    fun `the one behind goes at once when the first did not reach the agent`() = runTest {
        val harness = wireHarness()
        harness.api.sendFailures.addLast(RuntimeException("boom"))
        sendOnItsWire(harness, "first")
        typeBehind(harness, "second")
        harness.api.sendGate!!.complete(Unit)
        settle()

        assertEquals(listOf("first", "second"), posted(harness))
        assertEquals(MessageStatus.Failed, rowsOf(harness).first { it.localId == "local-1" }.status)
    }

    @Test
    fun `a failed message retried behind one still waiting here goes out behind it, and the thread shows it there`() = runTest {
        // The wall clock moves with each message: where a waiting row stands in the line is by when it was sent.
        var clock = 1_000L
        val harness = InteractionHarness(this, withStoppedSends = true, clock = { clock })
        harness.viewModel.start()
        harness.window()
        settle()
        harness.api.sendFailures.addLast(RuntimeException("boom"))
        harness.viewModel.setComposerText("said before")
        harness.viewModel.sendMessage()
        settle()
        assertEquals(MessageStatus.Failed, rowsOf(harness).single().status)

        clock += 1_000
        harness.api.sendGate = CompletableDeferred()
        harness.viewModel.setComposerText("first")
        harness.viewModel.sendMessage()
        settle()
        clock += 1_000
        val behind = typeBehind(harness, "behind")
        clock += 1_000
        harness.viewModel.retryFailedMessage("local-1")
        settle()
        assertEquals(listOf("said before", "first"), posted(harness))
        assertEquals(listOf("first", "behind", "said before"), allRows(harness).map { it.text }, "the retry takes its place at the end of the line")
        assertTrue(behind.canStopSend)

        harness.api.sendGate!!.complete(Unit)
        pass(4_000)
        assertEquals(listOf("said before", "first", "behind", "said before"), posted(harness))
    }

    @Test
    fun `x on a message typed behind another drops it while it is still waiting here - said at once, the hub asked nothing, and nothing of it is posted later`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        sendOnItsWire(harness, "first")
        val second = typeBehind(harness, "second")

        harness.viewModel.cancelQueuedMessage(second.id)
        settle()

        assertEquals(listOf("first"), allRows(harness).map { it.text }, "the row goes at once")
        assertEquals(listOf(ChatNotice.SendCancelled), heard, "nothing of it ever left this device: that is the whole of it")
        assertTrue(harness.api.pageCancels.value.isEmpty() && harness.api.cancelCalls.value.isEmpty(), "the hub is asked nothing")
        assertTrue(harness.stopped().abortedOf(IX_SESSION).isEmpty(), "and there is nothing to remember")

        harness.api.sendGate!!.complete(Unit)
        pass(10_000)
        assertEquals(listOf("first"), posted(harness))
    }

    @Test
    fun `edit on a message typed behind another hands its text back at once`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        sendOnItsWire(harness, "first")
        val second = typeBehind(harness, "second")

        harness.viewModel.editQueuedMessage(second.id)
        settle()

        assertEquals("second", harness.viewModel.composer.value.text)
        assertEquals(listOf("first"), allRows(harness).map { it.text })
        assertTrue(heard.isEmpty())
        assertTrue(harness.api.pageCancels.value.isEmpty() && harness.api.cancelCalls.value.isEmpty())
    }

    @Test
    fun `x on a retry waiting for the wire is not declared cancelled on the spot - the hub is told at once, and the word is for the reconciler`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        harness.api.sendFailures.addLast(RuntimeException("boom"))
        harness.viewModel.setComposerText("said before")
        harness.viewModel.sendMessage()
        settle()

        sendOnItsWire(harness, "first")
        harness.viewModel.retryFailedMessage("local-1")
        settle()
        val retry = allRows(harness).first { it.text == "said before" }
        assertTrue(retry.canStopSend)
        assertEquals(listOf("said before", "first"), posted(harness), "the retry waits for the wire")

        harness.viewModel.cancelQueuedMessage(retry.id)
        settle()

        assertTrue(heard.isEmpty(), "not declared cancelled on the spot")
        assertEquals(listOf("local-1"), harness.api.pageCancels.value, "the hub hears of the cancel now, by local id")
        val entry = harness.stopped().list(IX_SESSION).single()
        assertEquals("local-1", entry.localId)
        assertTrue(entry.again, "a message sent before: one more request of it may be on its way")
        assertEquals(listOf("first"), allRows(harness).map { it.text })

        harness.api.sendGate!!.complete(Unit)
        pass(10_000)
        assertEquals(listOf("said before", "first"), posted(harness), "the retry never went out")
    }

    @Test
    fun `edit on a failed row the hub echoed, its retry waiting for the wire - the retry is stopped here, the row cancelled at the hub, then the text handed back`() = runTest {
        val harness = wireHarness()
        noticesOf(harness)
        val own = buildOptimisticMessage("local-7", "said before", createdAt = 1)
        harness.window().appendOptimistic(own.copy(wire = own.wire.copy(id = "srv-7", seq = 2), status = MessageStatus.Failed))
        settle()
        sendOnItsWire(harness, "first")
        harness.viewModel.retryFailedMessage("local-7")
        settle()
        assertEquals(listOf("first"), posted(harness), "the retry waits for the wire")

        harness.viewModel.editQueuedMessage("srv-7")
        settle()

        assertEquals(listOf("srv-7"), harness.api.cancelCalls.value, "cancelled at the hub, as ever")
        assertEquals("said before", harness.viewModel.composer.value.text)
        assertTrue(rowsOf(harness).none { it.localId == "local-7" })
        assertEquals(listOf(AbortedSendWord.CANCELLED), harness.stopped().list(IX_SESSION).map { it.word }, "and it goes on watching")

        harness.api.sendGate!!.complete(Unit)
        pass(10_000)
        assertEquals(listOf("first"), posted(harness), "the retry never went out: it would have sent the message twice")
    }

    @Test
    fun `the composer is not locked while a request is in flight - and still is for a session that is not live`() = runTest {
        val harness = wireHarness()
        sendOnItsWire(harness, "first")
        assertFalse(harness.viewModel.composer.value.isSending)
        typeBehind(harness, "second")
        assertEquals(listOf("first", "second"), allRows(harness).map { it.text })

        val offline = InteractionHarness(this, detail(active = false))
        offline.api.sendFailures += ApiError(409, code = "session_inactive")
        offline.api.resumeResult = ResumeSessionResponse(sessionId = IX_SESSION)
        offline.api.resumeGate = CompletableDeferred()
        offline.viewModel.start()
        offline.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        offline.viewModel.setComposerText("wake up")
        offline.viewModel.sendMessage()
        offline.api.resumeCalls.first { it.isNotEmpty() }
        settle()
        assertTrue(offline.viewModel.composer.value.isSending, "a session that is not live is resumed first: the composer waits")

        offline.viewModel.setComposerText("me too")
        offline.viewModel.sendMessage()
        settle()
        assertEquals(1, offline.api.sendCalls.value.size, "refused while the first is on its hands")

        offline.api.resumeGate!!.complete(Unit)
        settle()
        assertFalse(offline.viewModel.composer.value.isSending)
        assertEquals(2, offline.api.sendCalls.value.size, "the retry after the resume")
    }

    @Test
    fun `the screen gone for good - the request out goes on, and what was typed behind goes out too`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val harness = InteractionHarness(this, ownScope = scope)
        harness.api.sendGate = CompletableDeferred()
        harness.viewModel.start()
        harness.window()
        settle()
        harness.viewModel.setComposerText("first")
        harness.viewModel.sendMessage()
        harness.viewModel.setComposerText("second")
        harness.viewModel.sendMessage()
        settle()
        assertEquals(listOf("first"), posted(harness))

        // Leaving for good: the screen's scope is torn down.
        harness.viewModel.stop()
        scope.cancel()
        advanceUntilIdle()
        assertEquals(listOf("first"), posted(harness))

        harness.api.sendGate!!.complete(Unit)
        advanceUntilIdle()

        assertEquals(listOf("first", "second"), posted(harness), "a request once out is not the screen's to interrupt; the one behind it follows")
        assertTrue(rowsOf(harness).none { it.status == MessageStatus.Sending || it.status == MessageStatus.Failed })
    }

    @Test
    fun `a request the hub turns away - it had been told of a cancel for that message - leaves no row`() = runTest {
        val harness = wireHarness()
        harness.api.turnedAway.value = setOf("local-1")
        sendOnItsWire(harness, "first")
        typeBehind(harness, "second")

        harness.api.sendGate!!.complete(Unit)
        settle()

        assertTrue(rowsOf(harness).none { it.localId == "local-1" }, "its row goes as it does for a cancel")
        assertEquals(listOf("first", "second"), posted(harness), "and it holds nobody: the next went out at once")
    }


    // ------------------------------------------------------ a send that gets no answer --
    // The web's `useSendMessage.test.tsx`, "send watchdog" — and what its row offers once the
    // watchdog has spoken, read off the web itself (`pending-shoot.cjs … stalled`).

    /** The conversation's row of a send as the window holds it: where a failed one is seen, no longer a waiting row. */
    private suspend fun messageRow(harness: InteractionHarness, localId: String) =
        rowsOf(harness).first { it.localId == localId }

    /** Every row the conversation shows as on its way or waiting, the thread's first (none once the row failed). */
    private fun waitingRows(harness: InteractionHarness): List<QueuedRowUi> =
        harness.viewModel.waiting.value.let { listOfNotNull(it.inThread?.row) + it.inPanel }

    @Test
    fun `with no answer for ten seconds a send cancels its request, says not sent, and a late SSE echo heals it`() = runTest {
        val harness = wireHarness()
        val first = sendOnItsWire(harness, "wedged send")
        assertEquals("local-1", first.localId)

        pass(9_999)
        assertEquals(MessageStatus.Sending, messageRow(harness, "local-1").status, "a moment sooner it is still on its way")
        assertEquals(listOf("wedged send"), waitingRows(harness).map { it.text })
        assertTrue(harness.api.sendsStopped.value.isEmpty(), "not cancelled before 10s")

        pass(2)
        assertEquals(MessageStatus.Failed, messageRow(harness, "local-1").status, "ten seconds, to the tick")
        assertEquals(listOf("local-1"), harness.api.sendsStopped.value, "watchdog truly cancels the wedged HTTP call")
        assertTrue(waitingRows(harness).isEmpty(), "a failed row is a message in the thread, not one on its way")
        assertTrue(harness.viewModel.sendFailures.value.isEmpty(), "no spurious CancellationException reason shown")
        assertEquals(listOf("wedged send"), posted(harness), "and it is not auto-sent again")

        // Said once; stays Failed without auto-retrying.
        pass(60_000)
        assertEquals(MessageStatus.Failed, messageRow(harness, "local-1").status)
        assertEquals(listOf("wedged send"), posted(harness))

        // If the hub had received the bytes after all, a late SSE echo overwrites the failed badge.
        harness.window().ingestSseMessages(listOf(waitingRow("srv-late", "local-1", "wedged send")))
        settle()
        assertEquals("srv-late", messageRow(harness, "local-1").id)
        assertEquals(MessageStatus.Sent, messageRow(harness, "local-1").status)
    }

    @Test
    fun `retry once the watchdog cancelled the wedged request leaves immediately without 60s deadlock`() = runTest {
        val harness = wireHarness()
        sendOnItsWire(harness, "wedged send")
        pass(10_001)
        assertEquals(listOf("local-1"), harness.api.sendsStopped.value, "first call was cancelled")

        // Unblock subsequent requests (the dead first call's sendGate is STILL uncompleted!).
        harness.api.sendGate = null
        harness.viewModel.retryFailedMessage("local-1")
        settle()

        // The retry must go out IMMEDIATELY instead of deadlocking behind the dead first call.
        assertEquals(listOf("wedged send", "wedged send"), posted(harness))
        assertEquals(MessageStatus.Sent, messageRow(harness, "local-1").status)
    }

    @Test
    fun `double retry while another send is on the wire deduplicates typedBehind by localId`() = runTest {
        val harness = wireHarness()
        // First, create a failed row "local-1".
        harness.api.sendGate = null
        harness.api.sendFailures.addLast(RuntimeException("transient"))
        harness.viewModel.setComposerText("retry me")
        harness.viewModel.sendMessage()
        settle()
        assertEquals(MessageStatus.Failed, messageRow(harness, "local-1").status)

        // Now put a DIFFERENT send ("local-2") on the wire so subsequent retries wait in typedBehind.
        harness.api.sendGate = CompletableDeferred()
        harness.viewModel.setComposerText("blocker")
        harness.viewModel.sendMessage()
        settle()
        assertEquals(listOf("retry me", "blocker"), posted(harness))

        // First retry queues "local-1" behind "local-2".
        harness.viewModel.retryFailedMessage("local-1")
        settle()
        // Force row back to Failed (simulating rapid double-tap / stale UI state) and retry again.
        harness.window().updateStatus("local-1", MessageStatus.Failed)
        harness.viewModel.retryFailedMessage("local-1")
        settle()

        // Complete "local-2" -> "local-1" must be posted ONLY ONCE (deduplicated in typedBehind).
        val gate = harness.api.sendGate!!
        harness.api.sendGate = null
        gate.complete(Unit)
        settle()
        pass(2_000)

        assertEquals(
            listOf("retry me", "blocker", "retry me"),
            posted(harness),
            "duplicate retry in typedBehind must be deduplicated by localId",
        )
    }

    @Test
    fun `x on a send the watchdog gave up on - the row goes, the request still out is stopped here, and the hub is told`() = runTest {
        val harness = wireHarness()
        val heard = noticesOf(harness)
        sendOnItsWire(harness, "wedged send")
        pass(10_001)

        harness.viewModel.dropFailedMessage("local-1")
        settle()

        assertTrue(rowsOf(harness).none { it.localId == "local-1" }, "the row goes at once")
        assertEquals(listOf("local-1"), harness.api.sendsStopped.value, "its request is aborted, not left to land")
        assertEquals(listOf("local-1"), harness.api.pageCancels.value, "and the hub is told at once, by local id")
        assertEquals(listOf("local-1"), harness.stopped().list(IX_SESSION).map { it.localId }, "remembered until the hub has answered")
        assertTrue(heard.isEmpty(), "nothing more is said on the spot")

        pass(60_000)
        assertTrue(rowsOf(harness).none { it.localId == "local-1" }, "and nothing of it comes back")
    }

    @Test
    fun `edit on a send the watchdog gave up on hands its text back at once`() = runTest {
        val harness = wireHarness()
        sendOnItsWire(harness, "wedged send")
        pass(10_001)

        harness.viewModel.editFailedMessage("local-1")
        settle()

        assertEquals("wedged send", harness.viewModel.composer.value.text)
        assertTrue(rowsOf(harness).none { it.localId == "local-1" })
        assertEquals(listOf("local-1"), harness.api.sendsStopped.value, "the request still out is stopped")
        assertEquals(listOf("local-1"), harness.api.pageCancels.value)
    }

    @Test
    fun `stopped on its wire before the watchdog fires, the watchdog finds no row to speak of`() = runTest {
        val harness = wireHarness()
        val row = sendOnItsWire(harness, "stop this one")
        harness.viewModel.cancelQueuedMessage(row.id)
        settle()

        pass(60_000)

        assertTrue(rowsOf(harness).none { it.localId == "local-1" })
    }

    @Test
    fun `the hub's row of it turns up while its request is out, and the watchdog fires - the echoed row stays sent`() = runTest {
        val harness = wireHarness()
        val row = sendOnItsWire(harness, "landed after all")
        // The request reached the hub before its answer was lost on the way back: its row arrives by SSE.
        harness.window().ingestSseMessages(listOf(waitingRow("srv-9", row.localId!!, "landed after all")))
        settle()
        assertEquals("srv-9", messageRow(harness, row.localId!!).id)

        // At 10s the watchdog cancels the wedged HTTP response, but preserves the echoed server row as Sent.
        pass(10_001)
        assertEquals(listOf("local-1"), harness.api.sendsStopped.value)

        val after = messageRow(harness, row.localId!!)
        assertEquals("srv-9", after.id)
        assertEquals(MessageStatus.Sent, after.status, "echoed row must never be downgraded to Failed")
        assertTrue(harness.viewModel.sendFailures.value.isEmpty())
    }

    @Test
    fun `a message typed behind one that stalls for 10s is unblocked immediately when the watchdog cancels the first`() = runTest {
        val harness = wireHarness()
        sendOnItsWire(harness, "wedged send")
        typeBehind(harness, "typed behind")

        // First call hangs; once cancelled at 10s, the second call should succeed immediately!
        val firstGate = harness.api.sendGate!!
        harness.api.sendGate = null
        // Re-install firstGate only for the already-running call (which already captured firstGate).
        assertTrue(!firstGate.isCompleted)

        pass(10_001)

        assertEquals(listOf("local-1"), harness.api.sendsStopped.value, "first call cancelled at 10s")
        assertEquals(MessageStatus.Failed, messageRow(harness, "local-1").status)
        assertEquals(
            listOf("wedged send", "typed behind"),
            posted(harness),
            "typed-behind message goes out immediately at 10s instead of waiting 60s",
        )
        assertEquals(MessageStatus.Sent, messageRow(harness, "local-2").status)
    }

    @Test
    fun `a send said again that gets no answer is given up on in its turn, with nothing left of why it failed before`() = runTest {
        val harness = wireHarness()
        harness.api.sendFailures.addLast(RuntimeException("boom"))
        harness.viewModel.setComposerText("say it again")
        harness.viewModel.sendMessage()
        settle()
        assertEquals("boom", harness.viewModel.sendFailures.value["local-1"])

        harness.api.sendGate = CompletableDeferred()
        harness.viewModel.retryFailedMessage("local-1")
        settle()
        pass(9_999)
        assertEquals(MessageStatus.Sending, messageRow(harness, "local-1").status)

        pass(2)
        assertEquals(MessageStatus.Failed, messageRow(harness, "local-1").status)
        assertTrue(harness.viewModel.sendFailures.value.isEmpty(), "why it failed before is not why it has no answer now")
    }

    @Test
    fun `the watchdog counts from the request, not from the resume before it`() = runTest {
        val offline = InteractionHarness(this, detail(active = false))
        offline.api.sendFailures += ApiError(409, code = "session_inactive")
        offline.api.resumeResult = ResumeSessionResponse(sessionId = IX_SESSION)
        offline.api.resumeGate = CompletableDeferred()
        offline.viewModel.start()
        offline.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        offline.viewModel.setComposerText("wake up")
        offline.viewModel.sendMessage()
        // The first request came back at once; the session is being resumed, and no request is out.
        offline.api.resumeCalls.first { it.isNotEmpty() }
        offline.api.sendGate = CompletableDeferred()
        settle()
        pass(30_000)
        assertEquals(MessageStatus.Sending, rowsOf(offline).first { it.localId == "local-1" }.status, "a resume is not a request: nothing is said of it")

        // The resumed session takes the request: from there the ten seconds count.
        offline.api.resumeGate!!.complete(Unit)
        settle()
        assertEquals(2, offline.api.sendCalls.value.size)
        pass(9_999)
        assertEquals(MessageStatus.Sending, rowsOf(offline).first { it.localId == "local-1" }.status)
        pass(2)
        assertEquals(MessageStatus.Failed, rowsOf(offline).first { it.localId == "local-1" }.status)
        assertEquals(listOf("local-1"), offline.api.sendsStopped.value)
    }

    // --------------------------------------------------- OPT-18 alignment --

    @Test
    fun `cancel queued message busy emits SendCancelBusy toast and holds queuedOperationPending while in flight`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        val heard = noticesOf(harness)
        harness.viewModel.start()
        harness.window().ingestSseMessages(listOf(waitingRow("srv-1", "loc-1", "busy prompt")))
        settle()

        val cancelGate = CompletableDeferred<Unit>()
        harness.api.cancelGate = cancelGate
        harness.api.cancelResult = CancelMessageResponse(status = "busy", localId = "loc-1")

        harness.viewModel.cancelQueuedMessage("srv-1")
        settle()
        assertTrue(
            harness.viewModel.queuedOperationPending.value,
            "queuedOperationPending must stay true during DELETE so PendingPanel does not silently close",
        )

        cancelGate.complete(Unit)
        settle()

        assertFalse(harness.viewModel.queuedOperationPending.value)
        assertEquals(listOf(ChatNotice.SendCancelBusy), heard)
        assertEquals(MessageStatus.Indeterminate, messageRow(harness, "loc-1").status)
    }

    @Test
    fun `cancel queued message with unconfirmed true emits SendCancelledUnconfirmed toast`() = runTest {
        val harness = InteractionHarness(this, detail(thinking = true))
        val heard = noticesOf(harness)
        harness.viewModel.start()
        harness.window().ingestSseMessages(listOf(waitingRow("srv-2", "loc-2", "offline agent prompt")))
        settle()

        harness.api.cancelResult = CancelMessageResponse(status = "cancelled", localId = "loc-2", unconfirmed = true)
        harness.viewModel.cancelQueuedMessage("srv-2")
        settle()

        assertEquals(listOf(ChatNotice.SendCancelledUnconfirmed), heard)
    }

    @Test
    fun `resolvePermission failure reloads session detail so stale permission cards clear when SSE is down`() = runTest {
        val harness = InteractionHarness(this, detail(active = true))
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$IX_SESSION" in it }
        val beforeCount = harness.sessionStore.calls.value.count { it == "loadDetail:$IX_SESSION" }

        harness.api.approveFailure = java.io.IOException("network dropped")
        harness.viewModel.resolvePermission("req-1", PermissionAction.Allow)
        settle()

        val afterCount = harness.sessionStore.calls.value.count { it == "loadDetail:$IX_SESSION" }
        assertTrue(
            afterCount > beforeCount,
            "resolvePermission failure must trigger sessionStore.loadSessionDetail so stale cards clear without SSE",
        )
    }

    @Test
    fun `waiting row is NOT falsely marked parked while SSE is disconnected and parks once SSE connects`() = runTest {
        var clock = 1_000L
        val connectGate = CompletableDeferred<Unit>()
        val gatedTransport = object : SseTransport {
            override fun open(url: String, lastEventId: String?) = flow<TransportEvent> {
                connectGate.await()
                emit(TransportEvent.Connected)
                emit(
                    TransportEvent.Event(
                        SseRawEvent(
                            id = null,
                            data = """{"type":"connection-changed","data":{"status":"connected","subscriptionId":"sub-1","resume":"ok"}}""",
                        ),
                    ),
                )
                awaitCancellation()
            }
        }
        val harness = InteractionHarness(this, detail(active = true, thinking = false), clock = { clock }, sseTransport = gatedTransport)
        harness.viewModel.start()
        harness.window().ingestSseMessages(listOf(waitingRow("p-gate", "lp-gate", "in flight during reconnect")))
        harness.viewModel.waiting.first { it.inThread?.row?.id == "p-gate" }

        // Even 5 seconds after REST brought the row, SSE is NOT Connected -> must NOT be falsely parked!
        clock += 5_000L
        testScheduler.advanceTimeBy(5_000L)
        testScheduler.runCurrent()
        assertFalse(
            harness.viewModel.waiting.value.inThread?.row?.parked == true,
            "must not park while SSE is not Connected",
        )

        // Now SSE connects -> 1.5s later the row is legitimately parked!
        connectGate.complete(Unit)
        testScheduler.runCurrent()
        clock += 1_600L
        testScheduler.advanceTimeBy(1_600L)
        testScheduler.runCurrent()
        val parked = harness.viewModel.waiting.first { it.inThread?.row?.parked == true }
        assertEquals("p-gate", parked.inThread?.row?.id)
    }

    @Test
    fun `the screen gone for good - nothing is left to say of a row that it was not sent`() = runTest {
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val harness = InteractionHarness(this, ownScope = scope)
        harness.api.sendGate = CompletableDeferred()
        harness.viewModel.start()
        harness.window()
        settle()
        harness.viewModel.setComposerText("out it goes")
        harness.viewModel.sendMessage()
        settle()

        harness.viewModel.stop()
        scope.cancel()
        advanceUntilIdle()
        pass(60_000)
        assertEquals(MessageStatus.Sending, rowsOf(harness).first { it.localId == "local-1" }.status, "no watchdog without a screen")

        harness.api.sendGate!!.complete(Unit)
        advanceUntilIdle()
        assertEquals(MessageStatus.Sent, rowsOf(harness).first { it.localId == "local-1" }.status)
    }
}
