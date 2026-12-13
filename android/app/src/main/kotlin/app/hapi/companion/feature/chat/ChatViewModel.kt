package app.hapi.companion.feature.chat

import androidx.annotation.MainThread
import androidx.annotation.StringRes
import app.hapi.companion.R
import app.hapi.companion.feature.chat.attachments.AttachmentPolicy
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentFailure
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentStatus
import app.hapi.companion.feature.chat.attachments.ComposerAttachments
import app.hapi.companion.feature.chat.attachments.ScratchlistPromoter
import app.hapi.companion.feature.chat.attachments.chatUploadBase64
import app.hapi.companion.feature.chat.attachments.PrepareResult
import app.hapi.companion.feature.chat.composer.appendSharedText
import app.hapi.companion.feature.share.PendingShare
import app.hapi.companion.feature.share.SharedFile
import app.hapi.companion.feature.share.SharedFileStatus
import app.hapi.companion.feature.chat.composer.AttachmentDrafts
import app.hapi.companion.feature.chat.composer.ChatDrafts
import app.hapi.companion.feature.chat.composer.RecentSkills
import app.hapi.companion.feature.chat.composer.SkillSuggestions
import app.hapi.companion.feature.chat.composer.ComposerDraftSnapshot
import app.hapi.companion.feature.chat.composer.contextUsageDetails
import app.hapi.companion.feature.chat.composer.AGENT_QUOTA_REFRESH_MS
import app.hapi.companion.feature.chat.composer.ComposerDraftSnapshots
import app.hapi.companion.feature.chat.composer.composerQuotaBuckets
import app.hapi.companion.feature.chat.composer.MentionPrefs
import app.hapi.companion.feature.chat.composer.MentionSuggestion
import app.hapi.companion.feature.chat.composer.Mentions
import app.hapi.companion.feature.chat.composer.ComposerEdit
import app.hapi.companion.feature.chat.composer.ComposerInputValue
import app.hapi.companion.feature.chat.composer.ComposerSegments
import app.hapi.companion.feature.chat.composer.ComposerSelection
import app.hapi.companion.feature.chat.composer.PendingRequestTarget
import app.hapi.companion.feature.chat.composer.PendingSchedule
import app.hapi.companion.feature.chat.composer.pendingRequestTargets
import app.hapi.companion.feature.chat.composer.ScheduleSend
import app.hapi.companion.feature.chat.composer.SlashCommands
import app.hapi.companion.feature.chat.composer.appendTranscript
import app.hapi.companion.feature.chat.share.ShareTurnSessionInfo
import app.hapi.companion.feature.chat.trace.OpenTraceLegKind
import app.hapi.companion.feature.chat.trace.SessionOpenTrace
import app.hapi.companion.feature.chat.trace.SessionOpenTraceTracker
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.data.store.AgyCatalogAnnouncements
import app.hapi.data.store.AgyCatalogRefresh
import app.hapi.data.store.BotApi
import app.hapi.data.store.BotArchiveAfterRemoval
import app.hapi.data.store.BotHomeChatGuard
import app.hapi.data.store.BotListState
import app.hapi.data.store.BotStore
import app.hapi.data.store.SessionTaskStore
import app.hapi.data.store.SessionTasksState
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AggregatedAssistantMeta
import app.hapi.companion.feature.home.GlobalConnectionNotice
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.feature.sessions.PinMode
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.feature.sessions.apiErrorMessage
import app.hapi.companion.feature.sessions.configChangeRefusal
import app.hapi.companion.feature.sessions.CursorReopenGate
import app.hapi.companion.feature.sessions.DialogRefusal
import app.hapi.companion.feature.sessions.dialogRefusal
import app.hapi.companion.feature.sessions.runOnScope
import app.hapi.companion.feature.sessions.formatArchiveError
import app.hapi.companion.feature.sessions.formatReopenError
import app.hapi.companion.feature.sessions.hubNeverAnswered
import app.hapi.companion.feature.sessions.isLiveLifecycleState
import app.hapi.companion.feature.newsession.CursorModels
import app.hapi.companion.feature.sessions.inactiveSessionCanResume
import app.hapi.companion.feature.sessions.isCursorChatStoreProbeApplicable
import app.hapi.companion.feature.sessions.resolveCursorReopenGate
import app.hapi.companion.feature.settings.SessionHeaderMetadata
import app.hapi.companion.feature.settings.SingleRestartState
import app.hapi.companion.feature.settings.SingleSessionRestart
import app.hapi.companion.feature.settings.SingleSessionRestartGateway
import app.hapi.companion.feature.settings.ChatPrefs
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.ToolCardDisplayMode
import app.hapi.data.api.ApiError
import app.hapi.data.api.ChatSessionApi
import app.hapi.data.sse.ConnectionState
import app.hapi.data.sse.EngineEvent
import app.hapi.data.sse.OutageNotice
import app.hapi.data.sse.SseEngine
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.sse.SyncEventRouter
import app.hapi.data.send.AbortedSendNotice
import app.hapi.data.send.AbortedSendSaying
import app.hapi.data.send.AbortedSends
import app.hapi.data.send.AbortedSendWord
import app.hapi.data.send.KeptSend
import app.hapi.data.send.OutboxSendInput
import app.hapi.data.send.OutboxedSend
import app.hapi.data.send.SendOutbox
import app.hapi.data.sse.SyncTargets
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.mergeMachineLabels
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.MessageWindowStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.data.store.ScratchlistCreateResult
import app.hapi.data.store.ScratchlistUploadResult
import app.hapi.data.store.SessionDetailStore
import app.hapi.data.store.SessionScratchlist
import app.hapi.protocol.catalog.CatalogOption
import app.hapi.protocol.catalog.CodexCollaborationMode
import app.hapi.protocol.catalog.CopilotAgentMode
import app.hapi.protocol.catalog.Flavors
import app.hapi.protocol.catalog.ModelCatalog
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.chat.AgentEvent
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.ConversationOutlineItem
import app.hapi.protocol.chat.ForkPreviewView
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.SessionStatusData
import app.hapi.protocol.chat.TeamRosterModel
import app.hapi.protocol.chat.NormalizedAgentContent
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.ThreadGoal
import app.hapi.protocol.wire.SessionRestartOutcomes
import app.hapi.protocol.wire.SessionRestartResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.aggregateResponseGroups
import app.hapi.protocol.chat.buildConversationOutline
import app.hapi.protocol.chat.buildForkPreviewView
import app.hapi.protocol.chat.findLatestCompletedBoundaryKey
import app.hapi.protocol.chat.deriveDshHistoryPoints
import app.hapi.protocol.chat.resolveAssistantForkAnchors
import app.hapi.protocol.chat.buildSessionStatusData
import app.hapi.protocol.chat.getInputStringAny
import app.hapi.protocol.chat.isAsyncRequestUserInput
import app.hapi.protocol.chat.normalizeDecryptedMessage
import app.hapi.protocol.chat.toTeamRosterModel
import app.hapi.protocol.voice.VoiceContextFormatters
import app.hapi.protocol.voice.VoiceContextPermissionRequest
import app.hapi.protocol.voice.VoiceContextSession
import app.hapi.protocol.voice.VoiceSessionContext
import app.hapi.protocol.window.MessageContextLoadResult
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.MessageWindowState
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.window.NewerLoadOutcome
import app.hapi.protocol.window.OlderLoadOutcome
import app.hapi.protocol.window.WindowMessage
import app.hapi.protocol.window.buildOptimisticMessage
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.BOUNDARY_MOVED_CODE
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.ConversationBranchMetadata
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.ForceStopRequest
import app.hapi.protocol.wire.ForkBoundary
import app.hapi.protocol.wire.ForkPreviewResponse
import app.hapi.protocol.wire.RunnerSkew
import app.hapi.protocol.wire.GithubPrExternalRef
import app.hapi.protocol.wire.isSessionTaskMessageLocalId
import app.hapi.protocol.wire.botOwningSession
import app.hapi.protocol.wire.AgentQuotaBucket
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.MachineAgentQuotasResponse
import app.hapi.protocol.wire.AttachmentMetadata
import app.hapi.protocol.wire.CancelMessageResponse
import app.hapi.protocol.wire.AcpCatalogModelSummary
import app.hapi.protocol.wire.CodexModelSummary
import app.hapi.protocol.wire.ClaudeModelSummary
import app.hapi.protocol.wire.ClaudeModelsResponse
import app.hapi.protocol.wire.DshModelSummary
import app.hapi.protocol.wire.GrokReasoningEffortOption
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.OpencodeModelSummary
import app.hapi.protocol.wire.OpencodeReasoningEffortOption
import app.hapi.protocol.wire.PiModelSummary
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.catalog.AgyModelChoice
import app.hapi.protocol.catalog.AgySessionSelection
import app.hapi.protocol.catalog.agyEffortForModelChange
import app.hapi.protocol.catalog.agyPresetCatalog
import app.hapi.protocol.catalog.agySessionModelOptions
import app.hapi.protocol.catalog.agySessionSelection
import app.hapi.protocol.catalog.copilotSessionModelOptions
import app.hapi.protocol.catalog.getAgyModelChoices
import app.hapi.protocol.catalog.kimiSessionModelOptions
import app.hapi.protocol.wire.AgyModelSummary
import app.hapi.protocol.wire.CopilotModelSummary
import app.hapi.protocol.wire.KimiModelSummary
import app.hapi.protocol.wire.LastModelError
import app.hapi.protocol.wire.ModelErrorBridgeFailure
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.isModelErrorBridgeSettling
import app.hapi.protocol.wire.modelErrorShown
import app.hapi.protocol.wire.shouldKeepPendingBridge
import app.hapi.protocol.wire.visibleBridgeFailureReason
import app.hapi.protocol.wire.SessionReadState
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionTaskLimits
import app.hapi.protocol.wire.SkillSummary
import app.hapi.protocol.wire.SlashCommand
import app.hapi.protocol.wire.ScratchlistAttachment
import app.hapi.protocol.wire.ScratchlistEntry
import app.hapi.protocol.wire.SessionContentMatch
import app.hapi.protocol.wire.SessionContentMatchesResponse
import app.hapi.protocol.wire.SummaryPatching
import app.hapi.protocol.wire.arrayOrNull
import app.hapi.protocol.wire.decodeTeamState
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentUi
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import app.hapi.companion.feature.telemetry.SessionVisitTracker
import app.hapi.protocol.wire.CreateSessionTaskRequest
import app.hapi.protocol.wire.UpdateSessionTaskRequest
import app.hapi.companion.feature.chat.tasks.TaskHistorySource

/**
 * Web `PageLoadError`: why a page of the conversation could not be read, so
 * the notice over the thread can say which page it was and its Retry can
 * re-issue exactly that ask instead of the whole tail sync.
 *
 * [Kind.NEWER] is carried here for the forward pager (web `fetchNewerMessages`);
 * the notice and the dispatch exist, the pager registers
 * [ChatViewModel.newerPageLoader] when it lands.
 */
data class ChatPageLoadError(
    val kind: Kind,
    /** The row a `context` load was after (web `targetMessageId`). */
    val targetMessageId: String? = null,
    /** The locate attempt a `context` failure belongs to ([ChatViewModel.retryLocateTarget]'s guard). */
    val locateVersion: Int? = null,
) {
    enum class Kind { OLDER, NEWER, CONTEXT }
}

/** No route arguments survive completion, but an applied message keeps its highlight until dismissed. */
internal sealed interface LocateTarget {
    val version: Int

    data class Pending(val target: ChatOpenTarget, override val version: Int) : LocateTarget
    data class Resolving(
        override val version: Int,
        val destination: Destination? = null,
        val pendingRequestId: String? = null,
        /** The word the jump carried and where it first hits the located message, once known. */
        val search: SearchMatchTarget? = null,
    ) : LocateTarget
    data class Applied(
        override val version: Int,
        val messageBlockId: String?,
        /** The word the jump carried and where it first hits the located message. */
        val search: SearchMatchTarget? = null,
    ) : LocateTarget
    data class Missing(override val version: Int, val messageUnavailable: Boolean) : LocateTarget
    /** Retry budget exhausted; the route has been consumed, but the user can try again. */
    data class Failed(override val version: Int, val target: ChatOpenTarget) : LocateTarget

    sealed interface Destination {
        data class Message(
            val id: String,
            val blockId: String? = null,
            /** The search word the jump carried, if any (what the located card highlights). */
            val query: String? = null,
        ) : Destination
        data class AsyncQuestion(val requestId: String) : Destination
    }
}

/**
 * Web `HappyThread`'s search target carried by a locate result
 * (`searchQuery` + the first hit): the word a search jump brought, and the
 * place in the located block's own text it first lands on (`-1` while the
 * block shows no such text — a tool card, say). The transcript paints those
 * words with the search match background and scrolls the first one into
 * view; where the block renders the word outside its selectable text (a code
 * fence), the paint is skipped and the located card's outline says where the
 * hit is, as the web does.
 */
internal data class SearchMatchTarget(val query: String, val firstOffset: Int = -1) {
    val active: Boolean get() = query.isNotBlank()
}

/** The words a search jump can highlight in a block; null when the block shows no text of its own. */
internal fun searchableText(block: VisibleChatBlock?): String? = when (block) {
    is UserTextBlock -> block.text
    is AgentTextBlock -> block.text
    is AgentReasoningBlock -> block.text
    is app.hapi.protocol.chat.CliOutputBlock -> block.text
    else -> null
}

internal val LocateTarget?.messageAnchorId: String?
    get() = when (this) {
        is LocateTarget.Pending -> target.messageId
        is LocateTarget.Resolving -> (destination as? LocateTarget.Destination.Message)?.let { it.blockId ?: it.id }
        is LocateTarget.Applied -> messageBlockId
        else -> null
    }

/**
 * The in-session search-match navigation state (web `HappyThread`'s
 * `searchMatches` block): the matches for the word a search jump carried,
 * which the transcript's match bar walks with its ↑/↓ arrows.
 *
 * One state per word — [query] is null while no search navigation is
 * active (the bar is hidden, web `hasSearchTarget`). The jump that opened it
 * stays the current row until an arrow moves it; [currentIndex] is its place
 * in [matches], or -1 while it is not among them (still loading, or beyond
 * the 500-match cap — the protocol has no search cursor).
 */
internal data class InSessionMatches(
    /** The word the jump target carried; null while the navigation is off. */
    val query: String? = null,
    /** The hub's answer, newest first; capped at 500 rows (the single-session limit). */
    val matches: List<SessionContentMatch> = emptyList(),
    /** The hub's count of every match; can exceed [matches] when the answer was capped. */
    val total: Int = 0,
    /** Place in [matches] of the row the transcript is on; -1 while unknown. */
    val currentIndex: Int = -1,
    /** True while the hub's answer for the active word is still on its way. */
    val loading: Boolean = false,
    /** The message the navigation last settled on (the jump's id, then each arrow's pick). */
    val currentMessageId: String? = null,
) {
    /** Web `hasSearchTarget`: a jump word is active and the bar is shown. */
    val active: Boolean get() = query != null

    /** Web `disabled={searchMatches.length === 0}`: zero matches disable both arrows. */
    val canNavigate: Boolean get() = matches.isNotEmpty()

    /**
     * Web `${matches.length}+`: the answer was capped (500-limit semantics)
     * and the count label says so instead of the real [total]. No paging.
     */
    val totalExceedsLoaded: Boolean get() = total > matches.size
}

/**
 * Web `HappyThread`'s session-content-search `staleTime` (30 s): a word's
 * matches younger than this are served from memory, never from disk.
 */
internal const val IN_SESSION_MATCH_TTL_MS: Long = 30_000

/**
 * Process-wide memory for in-session search matches (web React Query's
 * `sessionContentSearch(sessionId, query)` cache with `staleTime` 30 s):
 * one object shared by every holder of the same hub, so re-entering a
 * conversation hits it the way the web's remount does. Keyed
 * hub+session+word; entries expire after [IN_SESSION_MATCH_TTL_MS] and are
 * never written to disk (§5: nothing here persists).
 */
interface InSessionMatchCache {
    /** The hub's answer for the key while it is younger than the TTL, else null. */
    fun load(hubKey: String, sessionId: String, query: String, now: Long): SessionContentMatchesResponse?

    /** Remembers the hub's answer under the key from [now] on. */
    fun store(hubKey: String, sessionId: String, query: String, answer: SessionContentMatchesResponse, now: Long)
}

/** Thread-safe in-memory [InSessionMatchCache]; shared by injection, private per holder by default. */
class InSessionMatchMemoryCache : InSessionMatchCache {
    private class Entry(val answer: SessionContentMatchesResponse, val storedAt: Long)

    private val entries = HashMap<Triple<String, String, String>, Entry>()

    override fun load(hubKey: String, sessionId: String, query: String, now: Long): SessionContentMatchesResponse? =
        synchronized(entries) {
            val key = Triple(hubKey, sessionId, query)
            val entry = entries[key] ?: return null
            if (now - entry.storedAt >= IN_SESSION_MATCH_TTL_MS) {
                entries.remove(key)
                return null
            }
            entry.answer
        }

    override fun store(hubKey: String, sessionId: String, query: String, answer: SessionContentMatchesResponse, now: Long) {
        synchronized(entries) {
            entries[Triple(hubKey, sessionId, query)] = Entry(answer, now)
        }
    }
}

/** Chat top-bar model: title cascade + status + meta line. */
data class ChatHeaderUi(
    val title: String,
    /**
     * The agent under the title: its flavor as the hub spells it (`claude`),
     * as the web's phone header shows it; null when there is none or the
     * Display switch for it is off.
     */
    val agentLabel: String? = null,
    /**
     * The one item after the agent (web `mobileSecondary`): the first of the
     * web's phone order that is switched on and known; null when there is none.
     */
    val secondary: HeaderSecondary? = null,
    /**
     * Every item the header could show of the session — the same list
     * [secondary] is picked from, in the web's order. A wide screen draws the
     * whole row (P6s; web `SessionHeader`'s `sm:` layout), a narrow one keeps
     * [secondary] alone.
     */
    val secondaryAll: List<HeaderSecondary> = emptyList(),
    /** The Display switch "Show field labels": whether [secondary] carries its "Project: "-style label. */
    val showLabels: Boolean = true,
    /** Raw `metadata.flavor` — drives the brand icon next to the meta line. */
    val flavor: String? = null,
    /** Raw custom `metadata.name` (rename-dialog prefill; the title cascade may show more). */
    val name: String? = null,
    /**
     * Whether the session carries a workspace path (`metadata.path`). The web
     * gates the files entry on exactly this (`SessionChat.tsx:2679`:
     * `onToggleFiles={session.metadata?.path ? … : undefined}`,
     * `files.tsx:539`): with no workspace there is nothing to browse, so the
     * header offers no files button at all, and a files route that arrives
     * anyway (a restored stack, a deep link) shows its own missing note. The
     * default suits a header drawn without a session behind it (fixtures,
     * previews); the conversation's own header is built from the detail or the
     * list row, so it says what the session says.
     */
    val hasWorkspacePath: Boolean = true,
    /** `metadata.titleLocked` — the rename dialog's padlock as the session has it (web `currentTitleLocked`). */
    val titleLocked: Boolean = false,
    val active: Boolean,
    val thinking: Boolean,
    /**
     * Permission / input requests waiting on the user (web `agentState.requests`),
     * with their kinds (`permission`, `input`) — for the line above the composer.
     */
    val pendingRequestsCount: Int = 0,
    val pendingRequestKinds: List<String> = emptyList(),
    /**
     * Those requests, one row each, in the transcript's own order (oldest
     * first, ties by id) — what the line above the composer lists on a tap,
     * and where a lone one goes straight. Detail-only: the list summary
     * carries ids and kinds but no arguments to say a row's line with.
     */
    val pendingTargets: List<PendingRequestTarget> = emptyList(),
    /**
     * Of those, the questions the agent asked without waiting for them (web the
     * `AsyncQuestionsPanel`'s list), oldest first — for the fold over the composer.
     * Empty while there are none, and from the detail only: a list summary carries
     * no requests to tell which kind they are.
     */
    val asyncQuestions: List<AsyncQuestion> = emptyList(),
    /** Background tasks still running between turns (web `backgroundTaskCount`). */
    val backgroundTaskCount: Int = 0,
    /**
     * `detail.metadata.capabilities.terminal ?? true` — gates the overflow-menu
     * terminal entry. Detail-only: the list summary metadata carries no
     * capabilities field, so an unloaded detail optimistically allows it (the
     * terminal screen re-checks and shows unsupported state).
     */
    val terminalSupported: Boolean = true,
    /**
     * `detail.metadata.startingMode === 'pty'` (web `canViewAgentTerminal`) —
     * gates the agent-terminal panel entry. Detail-only like the web's full
     * session object: the list summary carries no startingMode, so an unloaded
     * detail hides the entry (the panel itself re-checks and shows a reason).
     */
    val agentPty: Boolean = false,
    /** Hub-owned `metadata.translateInput` from the detail (the list summary does not carry it). */
    val translateInput: Boolean = false,
    /** Linked external refs (`metadata.externalRefs`) from detail or list summary. */
    val externalRefs: List<GithubPrExternalRef> = emptyList(),
    /** True when the session can manually pull updates from local Codex Desktop. */
    val canSyncCodex: Boolean = false,
    /** True when the session can manually pull updates from local Pi transcripts. */
    val canSyncPi: Boolean = false,
    /** Machine id hosting the session (gates portable Branch conversation). */
    val machineId: String? = null,
    /**
     * The header Archive's gate (web `canArchive`): the hub still considers
     * the session live — its transport connected, or an agent-lifecycle
     * value that means a CLI still owns it (`running`/`idle`).
     */
    val canArchive: Boolean = false,
    /** Only branch sessions render a `branch-` user row as imported reference. */
    val hasConversationBranch: Boolean = false,
    /**
     * `metadata.conversationBranch` of this session — where the portable
     * branch that created it came from, for the banner above the thread (web
     * `SessionChat.tsx`'s `conversationBranch` link). Null for an ordinary
     * session, and for one whose metadata has not loaded yet.
     */
    val branchSource: ConversationBranchMetadata? = null,
    /**
     * A model (or other session-config) change is on its way to the hub (web
     * `isModelChanging` beside the model name in `SessionHeader.tsx:559,594`):
     * the meta line says "Changing…" with a turning dot until the hub takes it,
     * and the change itself lands when the running task finishes.
     */
    val modelChangePending: Boolean = false,
)

/** Server-backed actions and their optimistic state, independent of transcript sampling. */
data class ChatSessionMenuState(
    val unread: Boolean = false,
    val manualUnread: Boolean = false,
    val pinned: Boolean = false,
    val globalPinned: Boolean = false,
    val available: Boolean = false,
)

/**
 * Optimistic-permission UI state layered over the reduced blocks (M3b): what
 * the card shows of an answer that was sent, on top of the request it is for.
 */
sealed interface PermissionRowOverride {
    /**
     * Decision POSTed; waiting for the agentState patch to settle it. [action]
     * is the one on its wire — the card shows its spinner in that answer's
     * button (web `loading` / `loadingForSession` / `loadingAllEdits`); null
     * for an answer to a question.
     */
    data class Resolving(val action: PermissionAction? = null) : PermissionRowOverride

    /**
     * The hub said the request is no longer pending — a 404, or a 409 that is
     * not `session_inactive` (web `requestIsGone`): answered elsewhere or
     * withdrawn. The card says the agent is no longer waiting and asks the
     * conversation again; its answers stay, as on the web, until the thread
     * comes back without the request.
     */
    data object AlreadyHandled : PermissionRowOverride

    /**
     * The hub did not take the answer. Said inside the card, in the red block
     * under its summary (web `permissionReplyFailed`) — the card stays and
     * asks again; [refusal] is the hub's sentence, or that the server could
     * not be reached, or nothing (the card then says the request failed).
     */
    data class Failed(val refusal: DialogRefusal) : PermissionRowOverride
}
/** What [ChatScreen] renders. */
data class ChatUiState(
    val sessionId: String,
    val header: ChatHeaderUi,
    /** Raw agent flavor id (`claude`, `codex`, …); drives permission button sets. */
    val flavor: String?,
    /** Workspace root, for path display in tool cards. */
    val basePath: String?,
    val blocks: List<VisibleChatBlock>,
    /** Per-request optimistic permission state, keyed by request id. */
    val permissionOverrides: Map<String, PermissionRowOverride>,
    val hasMore: Boolean,
    /**
     * Newer history exists between the loaded window and the live head (web
     * `hasMoreNewer`): a search jump landed mid-history, and the reader can
     * walk the gap forward a page at a time. The transcript asks for those
     * pages instead of treating the window's bottom as the conversation's.
     */
    val hasMoreNewer: Boolean = false,
    /** An older page (or a forward page — one slot serves both) is in flight. */
    val isLoadingOlder: Boolean = false,
    val isSyncingTail: Boolean,
    /** First sync still running and nothing (snapshot included) to show yet. */
    val isInitialLoading: Boolean,
    /** Initial load produced nothing and the last attempt failed → error state. */
    val loadFailed: Boolean,
    /**
     * The failed load's retry is out (web `MessageWindowLoadStatus`'s
     * `retrying`): the failure notice stays — with its button saying so and
     * disabled until the attempt settles — rather than trading it for the
     * first-page skeleton and back. Never true together with [isInitialLoading].
     */
    val loadRetrying: Boolean = false,
    /**
     * The window has rows on screen and its last tail sync failed (web `loadStatus === 'failed'` with
     * `rawMessagesCount > 0`): the failure is said over the rows rather than as an empty thread, and it
     * stays said while the automatic retry is out — the syncing pill does not take its place.
     */
    val tailLoadFailed: Boolean = false,
    /** Tail sync warning — the connection/staleness banner. */
    val warning: String?,
    /**
     * A history page failed and the reader can re-ask for that page alone
     * (web `pageLoadError`): `older` is a backward page, `newer` a forward
     * one, `context` the searched row a jump could not read. Null while no
     * page load is outstanding.
     */
    val pageLoadError: ChatPageLoadError? = null,
    /** Bumps on tail-side content changes. */
    val tailRevision: Long,
    val historyVersion: Long = 0,
    val messagesVersion: Long = 0,
    val requiresLatestReset: Boolean = false,
    val processSteps: Map<String, Int> = emptyMap(),
    /**
     * Web `inactiveSessionCanResume` port: whether the inactive-session bar
     * may offer send-to-resume / Reopen. Cursor + definitive `onDisk:false`
     * forces false; probe unknown soft-allows (#1084).
     */
    val inactiveCanResume: Boolean = true,
    /**
     * The stopped session is archived (web `metadata.lifecycleState ===
     * 'archived'`): its notice then speaks of the archive, not of a lost
     * connection.
     */
    val inactiveArchived: Boolean = false,
    /**
     * The conversation could be picked up again were its process ended now
     * (web `canEndProcess`): only then may a stop end it — the session is
     * offline until its next message, and that message resumes it.
     */
    val canEndProcess: Boolean = true,
    /**
     * Conversation-history action availability shared by every message row
     * (fork current / fork at message / rewind). Default = off — inspection
     * hosts and pre-detail states render no actions.
     */
    val historyGate: ChatHistoryGate = ChatHistoryGate(),
    /**
     * Live "what is happening now" snapshot (goal, todos, subagents,
     * background terminals) or null when the session has none. Derived from
     * the reduced block tree before projection strips tool results, so the
     * panel keeps seeing the raw evidence it needs.
     */
    val sessionStatus: SessionStatusData? = null,
    /**
     * Subagent team roster carried by the session record, or null while the
     * session has no team (or the payload is undecodable). Replaced
     * wholesale whenever the hub broadcasts a newer team state.
     */
    val teamRoster: TeamRosterModel? = null,
    /**
     * Jump-to-message outline of the loaded window: one entry per locatable
     * user message, stored order. Each entry targets the same block id the
     * transcript rows are keyed by, so it stays scroll-addressable.
     */
    val conversationOutline: List<ConversationOutlineItem> = emptyList(),
    val readThroughRevision: Long? = null,
    val renderedReadState: SessionReadState? = null,
    /** Summed usage metadata per response group, keyed by first-block id. */
    val messageAggregates: Map<String, AggregatedAssistantMeta> = emptyMap(),
    /** Context-remaining readout for the composer strip; null until usage arrives. */
    val contextUsage: ContextUsageIndicator? = null,
    /**
     * The same readout in full — what the cache answered and what is left of
     * the window — for the figure's tap; null with [contextUsage]. Computed
     * off the same window, so the two never disagree.
     */
    val contextDetails: ContextUsageDetails? = null,
    /** Session facts cited by the shared-turn card header. */
    val shareTurnInfo: ShareTurnSessionInfo? = null,
)

/** Composer bar state (M3a). */
data class ComposerUiState(
    val text: String,
    /**
     * The composer has to wait before the next send (web `isComposerLocked`):
     * a request is out for a session that is not live — it is resumed first.
     * A live session never locks it: the next message can be typed straight
     * away, and waits on this device until the one before it is taken.
     */
    val isSending: Boolean,
    /** A turn is active: long-press send offers Steer; an empty draft shows Stop. */
    val canSteer: Boolean,
    /** Local focus intent; does not replace or send the draft. */
    val focusRequest: Long = 0,
    /**
     * Scratchlist mode: Send parks the draft instead of delivering (amber
     * send button, web `scratchlistMode`).
     */
    val routesToScratchlist: Boolean = false,
    val isImportingShare: Boolean = false,
    /** A stop is under way (web `isAborting`): the Stop button spins and does nothing. */
    val aborting: Boolean = false,
    /**
     * This hub carries as many sends as it keeps (web `outboxIsFull`): another
     * is refused before it leaves the composer, so the Send button waits too.
     */
    val outboxFull: Boolean = false,
    /** Caret in mirror space, not in the serialized Markdown. `-1` ⇒ tail for static previews. */
    val caretPosition: Int = -1,
    /** The authoritative editor document. Static previews may just supply [text]. */
    val input: ComposerInputValue? = null,
)

/**
 * Web `shouldRouteToScratchlist` (`HappyComposer.tsx` park interception):
 * while the composer sits in scratchlist mode, Send parks the draft instead
 * of delivering — unless a scheduled send is pending, which keeps the real
 * send contract. Callers pass the live pick (`pendingSchedule.value != null`):
 * a pending schedule outranks scratchlist mode on both the button's look and
 * the send's route, so a park never swallows the moment the operator picked.
 */
fun scratchlistSendRouting(scratchlistMode: Boolean, schedulePending: Boolean): Boolean =
    scratchlistMode && !schedulePending

/**
 * Why the composer refuses files arriving from outside it right now — a paste
 * or a drop — or null when it takes them.
 *
 * Web `handlePaste` (`HappyComposer.tsx:1626-1652`) drops a clipboard file
 * whole while a scheduled send is pending: the hub tears the per-CLI upload
 * dir down before a mature emit could read the files, so `scheduledAt` +
 * attachments is a submission it rejects. The web's attachment *button* is
 * disabled for the same reason (`ComposerButtons.hasAttachments`), which is
 * why the paste path needed its own guard — and on Android the paste and drop
 * paths bypass the button too. One gate answers both, and the screen says the
 * same sentence for either. A send already out is refused as well: the tray it
 * would land in is being consumed.
 *
 * The attach button itself keeps its own rule (`enabled = !hasSchedule`); this
 * gate is only the file paths that do not go through it.
 */
enum class AttachmentIntakeBlock {
    /** A scheduled send is pending: schedule + attachments cannot be submitted. */
    SCHEDULE,

    /** A send is in flight; the tray is spoken for until it settles. */
    SENDING,
}

/** The gate above, as one decision: which reason the composer is closed for, if any. */
fun attachmentIntakeBlock(hasSchedule: Boolean, isSending: Boolean): AttachmentIntakeBlock? = when {
    hasSchedule -> AttachmentIntakeBlock.SCHEDULE
    isSending -> AttachmentIntakeBlock.SENDING
    else -> null
}

/**
 * What a refused paste or drop says — the toast the intake posts and the line
 * its drag overlay shows, from one mapping so the two can never disagree.
 */
@StringRes
fun attachmentIntakeBlockNoticeRes(block: AttachmentIntakeBlock): Int = when (block) {
    AttachmentIntakeBlock.SCHEDULE -> R.string.chat_notice_attachment_schedule_pending
    AttachmentIntakeBlock.SENDING -> R.string.chat_notice_attachment_sending
}

/**
 * Web `getToolCardDisplayPresentation(mode).groupingMode`: `grouped` groups
 * every eligible tool; `compact` and `detailed` both switch the grouping to
 * `classified` — only the Codex exploration commands stay grouped, every
 * other tool renders standalone. (The `compact`/`detailed` distinction is
 * the card rendering's, not the grouping's.)
 */
internal fun toolGroupingModeOf(mode: ToolCardDisplayMode): String =
    if (mode == ToolCardDisplayMode.GROUPED) "grouped" else "classified"

data class ShareImportFailure(val fileId: String, val status: SharedFileStatus)

/**
 * The composer's input-translation badge model (web `SessionInputTranslation`
 * → `StatusBar`'s `InputTranslationChip`, `composer.translate.*`). One chip
 * state for both entrances (the chat header's toggle and the composer's):
 * they share the session's translation state by reading this.
 */
data class InputTranslationBadge(
    /** Hub has a provider, or this session is already on (so it can still be turned off). */
    val visible: Boolean,
    /** Effective state: the session's explicit choice, else the hub-wide default. */
    val enabled: Boolean,
    /** True when [enabled] comes from the hub default rather than a per-session choice. */
    val fromDefault: Boolean,
    /** A toggle is in flight: the chip waits (web disables it while `pending`). */
    val pending: Boolean,
)

/**
 * One message the agent does not have yet (an uninvoked send): a row of the
 * conversation's pending panel, or — the first in line while the agent is
 * free — the one the thread shows on its way (web `WaitingRow`, `PendingUserMessage`).
 */
data class QueuedRowUi(
    val id: String,
    val localId: String?,
    val text: String,
    val attachmentNames: List<String>,
    val scheduledAt: Long?,
    /**
     * Server echo has landed (`id != localId`) and no queued operation is in
     * flight — Cancel/Edit act only then (web `computeCanCancel`).
     */
    val canAct: Boolean,
    /**
     * Its request is still out from this device and the hub has echoed no row
     * of it (web `canStopSend`): before the echo there is no row of it to
     * cancel, so the only way to stop it is here. ✕ stops it; ✎ hands its text
     * back once the hub says the cancel stands.
     */
    val canStopSend: Boolean = false,
    /**
     * ⚡ offered (web `canSteerRow`): the session runs a turn that takes
     * steering — for most flavours the CLI has to say so — the message is
     * neither scheduled ahead nor of unknown delivery, and it can be acted on.
     */
    val canSteer: Boolean,
    /**
     * ↑ offered (web `canDeliverNowRow`): no turn is being dispatched and no
     * ⚡ can run, so the row would sit until sent by hand. A send still ahead
     * of its time is one of the scheduled rows, which have no buttons but
     * ✎ and ✕.
     */
    val canDeliverNow: Boolean = false,
    /** A delivery whose outcome could not be made out: the row offers ↻ and nothing else (web `needsResolution`). */
    val indeterminate: Boolean = false,
    /**
     * Web `waitingForCompaction`: the row's `deliveryState` is
     * `indeterminate`, but the Codex CLI's live compaction holds it
     * (`agentState.codexCompactionPendingMessageIds` while a steering turn is
     * active). Not unknown — no ↻; it says where it stands until the CLI
     * settles it. Mutually exclusive with [deliveryPending] in practice (the
     * hub never reports both for one row), and never true with [indeterminate].
     */
    val waitingForCompaction: Boolean = false,
    /**
     * Web `deliveryPending` / `queuedMessages.deliveryPending`: a live
     * dispatch is under way for this row (SSE `messages-indeterminate
     * {dispatching:true}`, the steer read-back, or the hub's
     * `deliveryPending` flag) while a turn is being dispatched
     * (`deliveryActive`). Waiting for the agent's confirmation, not for a
     * retry — and not a new Steer either.
     */
    val deliveryPending: Boolean = false,
    /**
     * A prompt a session task inserted (`localId` of `hapi-task:<taskId>:<n>`,
     * web `isSessionTaskMessageLocalId`): the task tracks this row, so it
     * offers Skip (an ordinary cancel), never Edit, Steer, or "send now",
     * and it never joins a stop's batch resend.
     */
    val fromTask: Boolean = false,
    /**
     * The agent is free and has not taken this row (web `parked`): it is not
     * on its way, and goes out only when it is sent — what a stop leaves in
     * the queue looks like this, and so does a row the hub holds for a session
     * that is not there. Its words say so, and its "send now" is a button in words.
     */
    val parked: Boolean = false,
    /** A parked row of a session that is offline: sending it resumes the session, whose queue then goes out (web `resumeToSend`). */
    val resumeToSend: Boolean = false,
    /** Still on its way to the hub: its request is out, and the hub has not echoed it (web `sending`). */
    val sending: Boolean = false,
    /** The hub has it, and the agent was already working when it was taken: it waits for that turn (web `queued`). */
    val queued: Boolean = false,
    /**
     * The hub holds the row, its delivery is not in doubt and it did not fail
     * (web `canBeParked`): with the agent free and not taking it, it is parked
     * after a moment. A row still on this device may yet be on its way.
     */
    val canBeParked: Boolean = false,
    /** This row's Steer POST is awaiting its receipt, rather than agent delivery. */
    val steerPending: Boolean = false,
) {
    /**
     * Web `isScheduledForLater`: due at a time still ahead of [now]. One whose
     * time has passed waits for the agent like any other message.
     */
    fun isScheduledLater(now: Long): Boolean {
        val at = scheduledAt ?: return false
        return at > now
    }
}

/** Session config sheet model (M3b switching; slice C adds the breadth sections). */
data class SessionConfigUi(
    val flavor: String?,
    val active: Boolean,
    /** Terminal-controlled sessions reject config posts with 409. */
    val controlledByUser: Boolean,
    /**
     * True while the sheet's terminal→remote hand-over is running or its
     * landing is being waited on; its button waits on it (web `isSwitching`,
     * which holds until the flag is observed gone).
     */
    val switchRemotePending: Boolean = false,
    /**
     * True when a hand-over was acked but its landing never came within the
     * budget and the fresh word still says the terminal owns the session:
     * the sheet says so and keeps the button inert — no POST may ride that
     * stale word (the CLI would read it as the opposite switch). The SSE
     * word that it landed clears it; an explicit failure is the only other
     * thing that re-arms the button.
     */
    val switchRemoteUnconfirmed: Boolean = false,
    /**
     * What the hub or the line said of the last hand-over that failed, for
     * the sheet to say under its button until a later attempt replaces it;
     * null when there is nothing to say.
     */
    val switchRemoteRefusal: DialogRefusal? = null,
    /** Raw wire mode; may be outside [permissionModes] (render verbatim). */
    val permissionMode: String?,
    /** Catalog modes for this flavor; empty → hide the section (pi). */
    val permissionModes: List<PermissionMode>,
    val model: String?,
    /** null → hide the model section (flavor without a known catalog). */
    val modelOptions: List<CatalogOption>?,
    /** True while the codex model catalog loads (sheet shows a spinner row). */
    val modelOptionsLoading: Boolean,
    /**
     * Claude `effort`, codex/opencode/dsh/hermes `modelReasoningEffort`,
     * grok/pi `effort`, whichever applies.
     */
    val effort: String?,
    /** null → hide the effort section. */
    val effortOptions: List<CatalogOption>?,
    /** Codex service tier (Fast mode); null = no override (renders Standard). */
    val serviceTier: String? = null,
    /** Fast mode section gate: the active codex model advertises a fast tier. */
    val fastModeAvailable: Boolean = false,
    /** Cursor variant rows (exact wire ids); null → hide the section. */
    val variantOptions: List<CatalogOption>? = null,
    /**
     * False while the session's model rows wait (web withholds `onModelChange`
     * for a Copilot session under local terminal control, whose CLI owns the
     * pick; the rows stay, greyed).
     */
    val modelChangeEnabled: Boolean = true,
    /**
     * Web `onShowMoreModels`: the hub owner's way from a Claude or DSH
     * session's model rows into the model catalog ("Show more models…" as
     * the list's last row). False for anyone else — the rows are the list
     * as it is — and until the hub's catalog answered that flavor's list.
     */
    val showMoreModels: Boolean = false,
    /**
     * Raw `session.collaborationMode` (codex): `'default' | 'plan'`. The sheet
     * shows its two rows only for an active codex session not driven from a
     * terminal (web `codexCollaborationModeSupported && session.active &&
     * !controlledByUser` withholds the callback otherwise), `default` when the
     * record names none.
     */
    val collaborationMode: String? = null,
    /**
     * Raw `session.copilotAgentMode` (copilot): `'interactive' | 'plan' |
     * 'autopilot'`, same gating as [collaborationMode] (web
     * `agentFlavor === 'copilot' && session.active && !controlledByUser`).
     */
    val copilotAgentMode: String? = null,
)

/** One-shot side effects for the screen. */
sealed interface ChatEvent {
    /** Resume/reopen returned a different session id — renavigate to it. */
    data class SessionSuperseded(val sessionId: String) : ChatEvent

    /** The session was deleted — leave the chat screen. */
    data object SessionDeleted : ChatEvent

    /** Transient failure/notice for a snackbar (resolved to a string at the UI layer). */
    data class Notice(val notice: ChatNotice) : ChatEvent
}

/**
 * Semantic snackbar notices (B-M5a): the ViewModel stays string-free so the
 * UI layer localizes; `detail` carries server/exception text and, when
 * present, is shown verbatim (matching the previous `message ?: fallback`
 * behavior).
 */
/**
 * What the conversation says of something that happened, in the web's terms
 * (the page says each of these with a toast, or not at all):
 *
 * - a toast is a [ChatEvent.Notice] that `chatNoticeToast` has words for;
 * - a reopen the hub refused is the app's failure dialog instead
 *   ([ReopenRefused]);
 * - what the web keeps silent is not a notice: a draft parked or not (the
 *   composer keeps it, `HappyComposer.tsx`), a read state it could not save
 *   (`sessionLastSeen.ts` asks again), a schedule an edit of a queued message
 *   could not put back, a send or a park the composer's own disabled buttons
 *   already keep from happening.
 * - And two things are said where the web says them, not by a toast: an
 *   answer the hub did not take, inside the permission card
 *   ([PermissionRowOverride.Failed]); a Codex session's models it could not
 *   list, over the composer ([codexModelsError]).
 */
sealed interface ChatNotice {
    /**
     * A resume (or a reopen off the card over a send) did not happen: said as
     * the web's toast (`resumeFailure`) — its title, and what kept it from happening.
     */
    data class ResumeFailed(val failure: ResumeFailure) : ChatNotice

    /** An edit of a queued message: the composer holds a draft (web `queuedMessages.editDraftKept`). */
    data object QueuedEditKeptDraft : ChatNotice

    /** An edit of a message the agent had already taken (web `queuedMessages.editAlreadyInvoked`). */
    data object QueuedAlreadyDelivered : ChatNotice

    /**
     * The hub refused to reopen the session from its header's menu: the app's
     * failure dialog says it (web `useSessionActions` →
     * `reportSessionActionFailure`), not a toast. [message] is the hub's
     * sentence when it gave one ([formatReopenError]); [neverAnswered] when
     * the request did not get through.
     */
    data class ReopenRefused(val message: String?, val neverAnswered: Boolean) : ChatNotice

    /**
     * The hub refused to archive the session from its header's menu: the
     * app's failure dialog says it (web `useSessionActions` →
     * `reportSessionActionFailure`), not a toast. [message] is the hub's
     * sentence when it gave one (web `formatArchiveError`); [neverAnswered]
     * when the request did not get through.
     */
    data class ArchiveRefused(val message: String?, val neverAnswered: Boolean) : ChatNotice

    /**
     * A bot whose conversation was archived or deleted could not be archived
     * with it (web `bots.ledger.archiveFailed`): a toast naming it —
     * [botName] — and never a failure of the removal that already succeeded.
     * The hub then lists the bot as failed, and its row offers the archive.
     */
    data class BotArchiveFailed(val botName: String) : ChatNotice
    data class CancelQueuedFailed(val detail: String?) : ChatNotice

    /**
     * Retrying a row whose delivery the hub could not make out failed (web
     * `queuedMessages.retryFailed`, `useRetryIndeterminateMessage`): a toast of
     * its own — not the cancel's — because nothing was cancelled here, and the
     * row may even be gone. [reason] is the page's own sentence for the hub's
     * code; [detail] is what the hub or the network said, shown under the
     * title when there is no page sentence.
     */
    /**
     * A picked file the hub would not take (web `attachment.uploadFailed`): the
     * chip keeps its bytes and offers its own retry, and the toast says the file
     * did not go — never that a session failed to come back, which the resume
     * gate says itself.
     */
    data object AttachmentUploadFailed : ChatNotice

    data class RetryQueuedFailed(val reason: Reason? = null, val detail: String? = null) : ChatNotice {
        /** Why there was nothing to retry (web `retryMissing` / `retryUnavailable`). */
        enum class Reason { MISSING, UNAVAILABLE }
    }

    data class SteerFailed(val detail: String?) : ChatNotice

    /** "Send now" found no runner to take the row; it stays where it is (web `queuedMessages.deliverNowUnavailable`). */
    data object DeliverNowUnavailable : ChatNotice
    data class DeliverNowFailed(val detail: String?) : ChatNotice

    /**
     * A setting the hub did not confirm the change of (web
     * `reportChangeNotConfirmed`): said once, with the hub's reason, and a way
     * to ask again — [retry] makes the same change once more.
     */
    data class ChangeNotConfirmed(val refusal: DialogRefusal, val retry: () -> Unit) : ChatNotice

    /** `/clear` or `/new` did not clear the conversation; the text is back in the composer. */
    data class ClearConversationFailed(val detail: String?) : ChatNotice

    data class CodexSynced(val count: Long) : ChatNotice
    data class PiSynced(val count: Long) : ChatNotice
    data class SyncFailed(val detail: String?) : ChatNotice
    data object SyncPiDiverged : ChatNotice
    data object SyncPiActive : ChatNotice

    // What is said of the session's tasks (web `SessionTaskRow`); each thing is said once, as the web's toasts.

    /** Paused, but the prompt already in the queue could not be pulled back; it will still be sent (web `tasks.pausedPromptKept`). */
    data object TaskPausedPromptKept : ChatNotice

    /**
     * Deleted. [prompt] is what became of a prompt the task had sent and the
     * agent had not taken yet (`SessionTaskDeleteResponse.prompt`).
     */
    data class TaskDeleted(val prompt: String) : ChatNotice

    /**
     * The hub refused a change to a task (web `taskRequestErrorMessage`):
     * [refusal] where the web has its own sentence for the hub's code, else
     * [said] — the hub's own sentence for any other client error — under the
     * web's sentence for what was tried.
     */
    data class TaskChangeFailed(val change: TaskChange, val refusal: TaskRefusal? = null, val said: String? = null) : ChatNotice

    /** What was tried on a task. */
    enum class TaskChange { PAUSE, RESUME, RUN_NOW, DELETE }

    /** The hub's reasons for refusing a change to a task that the web words itself (`composer.taskTooManyActive` …). */
    sealed interface TaskRefusal {
        /** The session already has [count] active tasks (`too_many_tasks`). */
        data class TooManyActive(val count: Int) : TaskRefusal

        /** That change does not apply to this kind of task (`wrong_task_kind`). */
        data object WrongKind : TaskRefusal

        /** The run limit is below the number of runs already sent (`invalid_max_runs`). */
        data object InvalidMaxRuns : TaskRefusal

        /** A prompt of this task is still waiting for the agent (`prompt_pending`). */
        data object PromptPending : TaskRefusal
    }

    // What is said of a send the user stopped while it was on the wire, and of an edit of one
    // (web `queuedMessages.cancel*`, `queuedMessages.edit*`); each thing is said once.

    /** The hub's word is that the message will not be had (web `queuedMessages.cancelled`). */
    data object SendCancelled : ChatNotice

    /** The hub dropped its row without agent-side confirmation (`cancelledUnconfirmed`). */
    data object SendCancelledUnconfirmed : ChatNotice

    /** The hub could not confirm cancel because delivery is still busy (`cancelBusy`). */
    data object SendCancelBusy : ChatNotice

    /** The hub has no such message yet; whether it was cancelled is checked again (`cancelPending`). */
    data object SendCancelPending : ChatNotice

    /** The hub could not be asked; it is asked again (`cancelNotReached`). */
    data object SendCancelNotReached : ChatNotice

    /** The agent took it before the cancel could matter (`cancelTooLate`). */
    data object SendCancelTooLate : ChatNotice

    /** The hub could not cancel it: its row is back, for the user to see (`cancelFailed`). */
    data object SendCancelFailed : ChatNotice

    /** Ten minutes and no word of the hub: the cancel was never confirmed (`cancelUnconfirmed`). */
    data object SendCancelUnconfirmed : ChatNotice

    /** ✎ on a message whose send is on its wire: the composer holds a draft, so the message was left in place (`editDraftKept`). */
    data object SendEditDraftKept : ChatNotice

    /** The agent took it before its edit could stop it: sent, and not to be edited (`editAlreadyInvoked`). */
    data object SendEditAlreadyInvoked : ChatNotice

    /** Delivery still unresolved — its text was not handed back (`editBusyNotRestored`). */
    data object SendEditBusyNotRestored : ChatNotice

    /** The composer holds a draft, so the message was kept as not sent — edit it from there (`editKeptAsUnsent`). */
    data object SendEditKeptAsUnsent : ChatNotice

    /** The hub could not be reached, so the cancel is not confirmed; the message is kept as not sent (`editNotReachedKept`). */
    data object SendEditNotReachedKept : ChatNotice

    /**
     * This hub carries as many sends as it keeps (web `send.blocked.outboxFull` / `outboxFullKept`):
     * one more could only be carried by letting the oldest go, which may be a message the user
     * has no other copy of. [kept]: the composer still holds this one's text (it never left);
     * false when what would have carried it keeps its own state instead (a voice note, a
     * scratchlist promote).
     */
    data class SendOutboxFull(val kept: Boolean) : ChatNotice
    data class TranslateInputFailed(val detail: String?) : ChatNotice
}

/** What is said of a send stopped on its wire, in the chat's own words. */
private fun AbortedSendSaying.asChatNotice(): ChatNotice = when (notice) {
    AbortedSendNotice.CANCELLED -> ChatNotice.SendCancelled
    AbortedSendNotice.CANCELLED_UNCONFIRMED -> ChatNotice.SendCancelledUnconfirmed
    AbortedSendNotice.CANCEL_PENDING -> ChatNotice.SendCancelPending
    AbortedSendNotice.CANCEL_NOT_REACHED -> ChatNotice.SendCancelNotReached
    AbortedSendNotice.CANCEL_TOO_LATE -> ChatNotice.SendCancelTooLate
    AbortedSendNotice.CANCEL_FAILED -> ChatNotice.SendCancelFailed
    AbortedSendNotice.CANCEL_UNCONFIRMED -> ChatNotice.SendCancelUnconfirmed
}

/**
 * The pending conversation-history action awaiting confirmation (its dialog
 * is [ChatViewModel.conversationHistory]); `messageLocalId` targets the
 * boundary for at-message fork and rewind.
 */
sealed interface PendingHistoryAction {
    data object ForkCurrent : PendingHistoryAction
    data class ForkAtMessage(val messageLocalId: String) : PendingHistoryAction
    data class Rewind(val messageLocalId: String) : PendingHistoryAction
}

/** Hub-answered fork/rewind preview awaiting confirmation (`useForkFlow`). */
data class ForkPreviewUiState(
    /** `'current' | 'message' | 'rewind'`. */
    val intent: String,
    val messageLocalId: String?,
    val response: ForkPreviewResponse,
    val view: ForkPreviewView,
)

/** Error from `POST /fork-preview` (non-404) shown in a retry/dismiss dialog. */
data class ForkPreviewErrorUi(
    /** `'current' | 'message' | 'rewind'`. */
    val intent: String,
    val refusal: DialogRefusal,
    /** True on connect-level errors (no hub answer); hub rejections are dismiss-only. */
    val canRetry: Boolean,
)

/** Dialog-state projection for the history actions (preview/confirm/fallback dialogs). */
data class ConversationHistoryUi(
    val dialog: PendingHistoryAction? = null,
    val preview: ForkPreviewUiState? = null,
    val previewLoading: Boolean = false,
    val previewStale: Boolean = false,
    val previewError: ForkPreviewErrorUi? = null,
    val hasMoreMessages: Boolean = false,
    val opPending: Boolean = false,
    /**
     * What the hub said of a fork or a rewind it refused: said in the dialog
     * that asked (web `ConfirmDialog` / `ForkPreviewDialog`), which stays open;
     * null when nothing is.
     */
    val refusal: DialogRefusal? = null,
    /**
     * Non-null while the rewind "fork here" fallback dialog is open — the
     * 409 `ambiguous_native_boundary_fork_safe` boundary local id.
     */
    val rewindFallbackLocalId: String? = null,
    /**
     * The open flow is the DSH live-derived historical fork: the preview
     * dialog adds the previous-completed-round / same-directory /
     * no-file-rollback note (web `forkPreview.dshHistoricalNote`).
     */
    val dshHistorical: Boolean = false,
) {
    /** True while any preview, legacy confirm, or error dialog holds the UI (web `flowOpen`). */
    val flowOpen: Boolean
        get() = preview != null || previewLoading || previewError != null || dialog != null
}

private data class HistoryPreviewSnapshot(
    val dialog: PendingHistoryAction?,
    val preview: ForkPreviewUiState?,
    val loading: Boolean,
    val stale: Boolean,
    val error: ForkPreviewErrorUi?,
)

private data class HistoryConfirmSnapshot(
    val pending: Boolean,
    val fallback: String?,
    val refusal: DialogRefusal?,
    val hasMore: Boolean,
)

/** A permission decision the UI can request (bodies mirror `PermissionFooter.tsx`). */
sealed interface PermissionAction {
    /** Plain allow — `{}` (claude family) or `{"decision":"approved"}` (codex family). */
    data object Allow : PermissionAction

    /** Claude: `{"allowTools":[…]}`; everyone else: `{"decision":"approved_for_session"}`. */
    data object AllowForSession : PermissionAction

    /** Claude edit tools: `{"mode":"acceptEdits"}`. */
    data object AllowAllEdits : PermissionAction

    /** Plain deny — `{}`. */
    data object Deny : PermissionAction

    /** Codex family: deny with `{"decision":"abort"}`. */
    data object Abort : PermissionAction

    /** AskUserQuestion: flat `{"<key>": ["label", …]}`. */
    data class FlatAnswers(val answers: Map<String, List<String>>) : PermissionAction

    /** request_user_input: nested `{"<fieldId>": {"answers": […]}}`. */
    data class NestedAnswers(val answers: Map<String, List<String>>) : PermissionAction
}

/**
 * The prompt a stop took back (P6s): the PTY launcher's `abort-restore` event
 * carries the exact words of the turn the user interrupted — [eventId] is the
 * event's own id, which is what keeps one event from being handed back twice.
 */
internal data class AbortRestorePrompt(val eventId: String, val text: String)

/**
 * The line above the composer that says a stop interrupted a prompt —
 * [restored] tells whether the words went back into an empty box, or stayed
 * out because the box already had the reader's own draft in it.
 */
internal data class InterruptedPromptNotice(val restored: Boolean)

/**
 * Web `AbortRestoreConsumer` (`SessionChat.tsx:477-520`): walk the normalized
 * messages backwards and take the launcher's `abort-restore` event — the exact
 * prompt an abort took back, carried on the event itself, so nothing has to be
 * guessed from earlier user turns.
 *
 * The walk stops at the first USER message: a message sent after the event
 * means the reader already resubmitted the prompt, so the event is stale and
 * consumed — which is what keeps the same prompt from coming back on every
 * resync, and what makes re-entering a session it already answered quiet.
 */
internal fun abortRestorePrompt(messages: List<NormalizedMessage>): AbortRestorePrompt? {
    for (index in messages.indices.reversed()) {
        val message = messages[index]
        if (message is NormalizedMessage.User) return null
        val event = message as? NormalizedMessage.Event ?: continue
        val restore = event.event as? AgentEvent.AbortRestore ?: continue
        val text = (restore.raw["text"] as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
        return AbortRestorePrompt(event.id, text)
    }
    return null
}

/**
 * How an `abort-restore` is answered (web `AbortRestoreConsumer`): the words go
 * back into an empty composer ([Restore]); a composer that already holds the
 * reader's draft keeps it and the prompt stays out ([KeptOut] — the line still
 * says what happened, since the prompt really was interrupted); and a stale or
 * already-applied event asks for nothing ([Nothing]).
 */
internal sealed interface AbortRestoreVerdict {
    data class Restore(val prompt: AbortRestorePrompt) : AbortRestoreVerdict
    data class KeptOut(val prompt: AbortRestorePrompt) : AbortRestoreVerdict
    data object Nothing : AbortRestoreVerdict
}

/**
 * The verdict on the reduce's abort-restore: stale events are out (a user
 * message followed them, see [abortRestorePrompt]), so is an event this view
 * model already handed back ([handled]), and so is one with no words to give.
 * The restored prompt IS the composer's draft, so re-entering a session shows
 * it from there — once.
 */
internal fun abortRestoreVerdict(
    messages: List<NormalizedMessage>,
    handled: Set<String>,
    composerText: String,
): AbortRestoreVerdict {
    val prompt = abortRestorePrompt(messages) ?: return AbortRestoreVerdict.Nothing
    if (prompt.eventId in handled || prompt.text.isBlank()) return AbortRestoreVerdict.Nothing
    return if (composerText.isBlank()) AbortRestoreVerdict.Restore(prompt) else AbortRestoreVerdict.KeptOut(prompt)
}

/**
 * Per-session chat state machine. The M2 read-only slice (SSE pipe + window +
 * pipeline, see below) plus the B-M3ab interaction layer:
 *
 * - **Composer** ([composer]/[setComposerText]/[sendMessage]): optimistic send
 *   (`appendOptimistic` → POST → status settle), queue-by-default with an
 *   explicit steer intent, failed rows retried via [retryFailedMessage];
 *   `session_inactive` (409) auto-resumes once and retries, following a
 *   superseding session id with a window seed + draft move +
 *   [ChatEvent.SessionSuperseded]. Drafts persist per session via [ChatDrafts].
 * - **Queued bar** ([queuedRows]): uninvoked sends with Cancel (DELETE,
 *   invoked-race ingested), Edit (cancel + prefill) and Steer (POST steer).
 * - **Permissions** ([resolvePermission]): flavor-exact approve/deny bodies,
 *   optimistic [PermissionRowOverride]s settled by the agentState patch.
 * - **Config** ([config]/[setPermissionMode]/[setModel]/[setEffort]):
 *   catalog pickers with optimistic detail updates, rolled back to server
 *   truth on error; per-flavor catalogs fetched per session
 *   ([loadModelOptions]) — codex models+efforts, opencode/grok dynamic
 *   efforts, pi thinking levels, cursor variants.
 *
 * B-M3f adds:
 * - **Attachments** ([attachments], a [ComposerAttachments] tray): picks are
 *   prepared by the screen (ContentResolver read + image downscale) and
 *   uploaded immediately; [sendMessage] refuses while any chip is unsettled,
 *   then rides the Ready set as `SendMessageRequest.attachments` — the
 *   optimistic row carries them so the user bubble shows thumbnails at once,
 *   and [retryFailedMessage] re-extracts them from the row's wire content.
 *   Drafts v2: Ready chips persist as attachment references with the same
 *   lifecycle as text drafts (restore on visit, carry whole across a
 *   superseding resume/reopen, clear on send) — [draftRefs]/
 *   [restoreDraftAttachments] on the tray, persisted via [attachmentDrafts]
 *   and mirrored in the process-wide [draftSnapshots] live ring.
 *
 * B-M3ce adds:
 * - **Slash commands** ([slashSuggestions]/[selectSlashCommand]): `/token`
 *   composer input opens the dropdown; sources = `metadata.slashCommands`
 *   names + the lazily-fetched `GET /slash-commands` list (RPC wins dedupe).
 * - **Dictation hand-off** ([appendDictatedText]): the screen-owned
 *   `DictationController` emits transcripts; they append via `appendTranscript`.
 * - **Session ops** ([renameSession]/[deleteSession]/[reopenSession]):
 *   store-optimistic rename, delete (409-aware) with [ChatEvent.SessionDeleted],
 *   reopen reusing the supersede path (window seed + draft move +
 *   [ChatEvent.SessionSuperseded]) and [formatReopenError] for 422s.
 *
 * B-M16a adds:
 * - **Composer mentions** ([mentionSuggestions]/[selectMentionSuggestion]): an
 *   active `@word` at the composer tail opens the mention dropdown. Sources:
 *   cached session rows (`matchSessionsForMention` — content gate, scored,
 *   self-excluded) merged ahead of `GET /files` hits (codex/copilot only,
 *   limit 50, silent on failure); selection swaps the whole word for the
 *   suggestion's insert text (Copy-reference prose / flavor `@path` form).
 *
 * B-M16b adds:
 * - **Scheduled send** ([pendingSchedule]/[setPendingSchedule]): the composer
 *   clock pick (web `ScheduleTimePicker`) resolves `scheduledAt` at the send
 *   instant inside [sendMessage] (a pending pick downgrades steer to queue),
 *   absolute picks auto-clear when their instant passes, and the queued
 *   bar's Edit re-arms a future fire time as a new pick
 *   (`computeEditPendingSchedule`).
 *
 * M2 core (unchanged): owns the session-scope SSE subscription while
 * [start]ed (dual-subscription model: `HubGraph` owns the global pipe) and
 * routes engine events into the shared [SyncTargets]; opens the
 * [MessageWindowStore], activates it, tail-syncs and reconciles queued state;
 * runs the normalize → reduce → toolGroups pipeline over the window + the
 * detail's `agentState` on [pipelineDispatcher], throttled to one run per
 * [pipelineIntervalMs]; stamps the [LastSeenStore] watermark.
 *
 * Plain constructor — JVM tests drive it with fake stores and a scripted
 * transport; Navigation hosts it behind a lifecycle-aware holder.
 */
class ChatViewModel(
    val sessionId: String,
    private val api: ChatSessionApi,
    private val sessionStore: SessionDetailStore,
    private val machineStore: MachineListStore,
    private val lastSeenStore: LastSeenStore,
    private val messageWindows: MessageWindowStores,
    private val sseEngine: SseEngine,
    private val syncTargets: SyncTargets,
    /**
     * `machine-agy-models-updated` fan-out ([AgyCatalogAnnouncements]): the model sheet's agy rows follow the
     * machine's listing while the sheet is open (web `useAgyModels`, mounted only there). Null ⇒ no sheet listening.
     */
    private val agyCatalogs: AgyCatalogAnnouncements? = null,
    private val scope: CoroutineScope,
    private val drafts: ChatDrafts? = null,
    /** Attachment-reference drafts; null ⇒ tray never persists (tests/previews). */
    private val attachmentDrafts: AttachmentDrafts? = null,
    /** In-memory live snapshots (text + refs) shared across screens in this process. */
    private val draftSnapshots: ComposerDraftSnapshots? = null,
    /** null ⇒ scratchlist UI hidden (badge, park) — tests/previews without a store. */
    private val scratchlist: SessionScratchlist? = null,
    /** null ⇒ `$`-menu ranking falls back to name order — tests/previews. */
    private val recentSkills: RecentSkills? = null,
    /**
     * Hub scratchlist blob fetch for the promote flows (web
     * `fetchScratchlistAttachmentBlob`); null ⇒ promotes degrade to
     * text-only (tests/previews without a hub).
     */
    private val scratchlistBlobFetcher: ScratchlistPromoter.AttachmentFetcher? = null,
    /**
     * Rebuilds fetched scratchlist bytes as composer picks (Android policy
     * pipeline); null ⇒ promote-to-composer skips attachment rehydration.
     */
    private val scratchlistPickPreparer: ScratchlistPromoter.PickPreparer? = null,
    /**
     * The session's repeat and queue tasks (web `useSessionTasks`): what the
     * pending panel shows of them, and pause / resume / run now / delete.
     * null ⇒ the panel has no task part (tests, previews without a store).
     */
    private val sessionTasks: SessionTaskStore? = null,
    /**
     * P2 display gates for the header subtitle segments (app-wide
     * `DisplayPrefs` flow; default = all visible, so tests and previews
     * construct without display prefs).
     */
    private val headerMetadata: Flow<SessionHeaderMetadata> = flowOf(SessionHeaderMetadata()),
    /**
     * The chat preferences that shape the thread — today the concise view (web
     * `useConciseChatMode`). null ⇒ none (tests and previews without a store):
     * the thread is never filtered and there is nothing to write.
     */
    private val chatPrefs: ChatPrefs? = null,
    /**
     * Web `api.getMachineAgentQuotas`, for the quota chip beside the context meter
     * (`AgentQuotaStatus`); null ⇒ no chip (tests and previews without it).
     */
    private val agentQuotas: (suspend (machineId: String) -> MachineAgentQuotasResponse)? = null,
    private val onSyncCodex: (suspend (app.hapi.protocol.wire.CodexDesktopSyncRequest) -> app.hapi.protocol.wire.CodexDesktopScriptResponse)? = null,
    private val onSyncPi: (suspend (app.hapi.protocol.wire.PiImportSessionsRequest) -> app.hapi.protocol.wire.PiImportSessionsResponse)? = null,
    /**
     * `POST /api/sessions/:id/restart` (web `api.restartSession`): this session onto the build its machine's runner
     * starts now. Null ⇒ the ⋮ menu carries no restart row (tests and previews without a hub's routes).
     */
    private val restartSession: (suspend (String) -> SessionRestartResponse)? = null,
    /**
     * `GET /api/maintenance/sessions/restart-all` (web `getCurrentSessionRestartRun`): the run of the moment in this
     * namespace — the gate the restart row says its reason with, since a single restart would race that run's own work.
     */
    private val currentRestartRun: (suspend () -> SessionRestartRun?)? = null,
    private val pipelineDispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val pipelineIntervalMs: Long = PIPELINE_INTERVAL_MS,
    private val draftSaveDebounceMs: Long = DRAFT_SAVE_DEBOUNCE_MS,
    private val now: () -> Long = System::currentTimeMillis,
    /**
     * The hub's clock, for ages of the rows the hub wrote (web `useHubClock`). `now` stays the
     * device's clock because it also stamps local messages and the scheduled-send bookkeeping;
     * an attached job's heartbeat is the hub's number and must be aged against the hub's
     * (`docs/api/client-contract/rest.md` — a phone twenty minutes fast read a live meter as a
     * leftover and deleted it). Defaults to [now] where there is no hub (tests, previews).
     */
    private val hubNow: () -> Long = now,
    /**
     * The instant a *claim* about the hub's work may be measured on, or `null` with no
     * sample of the hub's clock (`HubClock.hubNowMs`): "is this meter still reporting?"
     * is a claim, and a claim made on the phone's wall clock is worse than none — a phone
     * twenty minutes fast reads a live meter as a leftover. [hubNow] keeps drawing ages.
     * Defaults to [hubNow] where there is no hub (tests, previews).
     */
    private val hubClaimNow: () -> Long? = hubNow,
    /** Web `makeClientSideId('local')` twin; injectable for deterministic tests. */
    private val localIdGenerator: () -> String = { "local-${UUID.randomUUID()}" },
    /**
     * The sends the user stopped while their request was on the wire, and what
     * settles them (web `lib/abortedSends` + `useAbortedSendReconciler`); null
     * ⇒ a send on its wire cannot be stopped (tests and previews without it).
     */
    private val abortedSends: AbortedSends? = null,
    /**
     * Sends that left the composer and are not the hub's yet (web
     * `lib/sendOutbox`): what this device still carries of them, kept across
     * process death and brought back as rows on recovery. null ⇒ nothing is
     * carried across restarts (tests and previews without a hub's store).
     */
    private val sendOutbox: SendOutbox? = null,
    /** Serialized UI event loop; JVM tests inject their UI dispatcher. */
    uiDispatcher: CoroutineDispatcher = Dispatchers.Main,
    /** What a send's request runs on; it outlives [scope] (tests inject their dispatcher). */
    private val wireDispatcher: CoroutineDispatcher = Dispatchers.IO,
    /** Process foreground state; cold-open auto-retry pauses while backgrounded (OPT-27). */
    private val lifecycleForeground: StateFlow<Boolean> = MutableStateFlow(true),
    /** Global connection banner state (Offline / Reconnecting / Syncing) for chat chrome (OPT-27). */
    val globalConnectionNotice: StateFlow<GlobalConnectionNotice?> = MutableStateFlow(null),
    /** Exponential backoff ladder for cold-open load failure retries (OPT-27). */
    private val coldOpenRetryDelaysMs: List<Long> = DEFAULT_COLD_OPEN_RETRY_DELAYS_MS,
    /**
     * Exponential backoff ladder for a tail sync that failed while the session was open and has rows to
     * keep (web `TAIL_SYNC_RETRY_BASE_MS` / `TAIL_SYNC_RETRY_MAX_MS`): 2 s / 4 s / 8 s / 16 s / 30 s.
     */
    private val tailSyncRetryDelaysMs: List<Long> = DEFAULT_TAIL_SYNC_RETRY_DELAYS_MS,
    /** Shared hub `/api/features` flow (`githubPrAwareness`, `prChipDisplay`). */
    sharedFeatures: StateFlow<FeaturesResponse?>? = null,
    private val refreshFeatures: (suspend () -> FeaturesResponse)? = null,
    /**
     * Shared hub `/api/hub-settings` flow (web `HappyThread`'s 30s
     * `refetchInterval` query): when provided, `sessionSummaryInChat` follows
     * it hot — one poll per hub, last success kept on failure. Null (tests)
     * keeps the holder's own one-shot read.
     */
    private val sharedHubSettings: StateFlow<HubSettings?>? = null,
    /**
     * The telemetry SDK (web `useSessionVisitTelemetry` pipeline): when
     * provided, this chat's visit emits `session_open` / `session_close` /
     * `session_pause_resume` (hidden ≤ 15min splits the visit; longer closes
     * it and a synthetic open resumes it). Null (tests) instruments nothing.
     */
    private val telemetry: app.hapi.companion.feature.telemetry.TelemetryService? = null,
    /** Hub bot store + REST api for BotLedgerBar + BotLedgerSheet on bot home chats. */
    private val botStore: BotStore? = null,
    private val botApi: BotApi? = null,
    /**
     * The hub this conversation lives on — with [sessionId] and the word it
     * keys the shared match-answer cache. Empty by default (tests and
     * pre-wiring holders); the holder passes the real hub when it injects a
     * process-wide cache.
     */
    private val hubKey: String = "",
    /**
     * In-session match memory (30 s TTL, keyed hub+session+word): inject one
     * per process for cross-holder reuse, as the web's query cache gives its
     * remounts. Default = private to this holder.
     */
    private val inSessionMatchCache: InSessionMatchCache = InSessionMatchMemoryCache(),
    /**
     * Web `canEditCatalog`: whether the signed-in namespace is the hub's own
     * — the one account that may tick the model catalog, and so the only
     * one shown the "Show more models…" way into it from a session. The
     * holder passes the token lookup; null never may (tests, previews).
     */
    private val catalogEditor: (suspend () -> Boolean)? = null,
    /**
     * The composer's mention fold (web `useMentionInactiveCollapsed`): whether
     * the `@` list's inactive half is folded, kept across screens and
     * launches. Null (tests, previews) reads as unfolded and writes nothing.
     */
    private val mentionPrefs: MentionPrefs? = null,
    initialTarget: ChatOpenTarget? = null,
) {
    // The holder's scope is a Default worker scope, NOT the coordinator's
    // executor. Share its lifetime, but serialize all history/lifecycle state
    // with Compose callbacks. Use queued Main (not Main.immediate), so a
    // synchronous completion cannot clear a job before its handle is assigned.
    private val uiScope = CoroutineScope(scope.coroutineContext + uiDispatcher)

    /** The goal-mode banner (web `useGoalModeTransitionBanner`): what is up, and for how long. */
    private val goalBannerState = GoalBannerState(uiScope)
    /**
     * The session's agent's account-wide 5h and weekly windows, for the quota chip over the
     * composer (web `AgentQuotaStatus`): null while nothing was had, empty when there is
     * nothing of that agent's to show.
     */
    private val mutableAgentQuota = MutableStateFlow<List<AgentQuotaBucket>?>(null)
    val agentQuotaBuckets: StateFlow<List<AgentQuotaBucket>?> get() = mutableAgentQuota

    private val localFeatures = MutableStateFlow<FeaturesResponse?>(null)
    /** Hub `/api/features` (`githubPrAwareness`, `prChipDisplay`) for Link PR + overflow menu. */
    val hubFeatures: StateFlow<FeaturesResponse?> = sharedFeatures ?: localFeatures.asStateFlow()

    val homeBot: StateFlow<BotSummary?> = (botStore?.bots ?: MutableStateFlow(BotListState.Unsupported))
        .map { state ->
            val list = (state as? BotListState.Loaded)?.bots.orEmpty()
            botOwningSession(list, sessionId)
        }
        .stateIn(scope, SharingStarted.Eagerly, null)

    /**
     * The list row this conversation's job verdict rides on, read live (web
     * `useSessionListAttachedJob`): the detail the header renders carries no
     * attached job, so the delete-confirm copy reads *this row's* verdict
     * (`SessionSummary.jobState`) instead of re-deriving liveness from a
     * heartbeat. Null when the list has no row for the session — the hub's 409
     * fallback covers that case.
     */
    val listRow: StateFlow<SessionSummary?> = summaryFlow()
        .stateIn(scope, SharingStarted.Eagerly, null)

    /**
     * The list row's primary attached job for this session, read live (web
     * `useSessionListAttachedJob`): what the row draws. Whether it is *work in
     * progress* is [listRow]'s verdict (`isLive`/`isStale`), never this job's
     * heartbeat against the phone's clock. Null when the list has no row for the
     * session or the hub reports no job.
     */
    val runningAttachedJob: StateFlow<AttachedJob?> = listRow
        .map { it?.attachedJob }
        .distinctUntilChanged()
        .stateIn(scope, SharingStarted.Eagerly, null)

    /** Web `useBotHomeChatGuard`, the call layer archive and delete share. */
    private val botHomeChat = BotHomeChatGuard(botStore)

    val botLedgerTicks: StateFlow<Map<String, Long>> =
        botStore?.ledgerTicks ?: MutableStateFlow(emptyMap())

    /**
     * The instant an attached job's heartbeat may be aged against: the hub's clock (web
     * `useHubClock`), not the device's. A dialog that asks "is this meter still reporting?"
     * with the phone's clock disagrees with the row right beside it, which is drawn with the
     * hub's.
     */
    fun hubNowMillis(): Long = hubNow()

    /**
     * The instant a claim is measured on, or `null` when this phone holds no hub sample:
     * the delete confirmation asks this whether the meter beside it is still reporting,
     * while every age on the screen keeps [hubNowMillis].
     */
    fun hubClaimNowMillis(): Long? = hubClaimNow()

    fun createBotLedgerViewModel(bot: BotSummary): BotLedgerViewModel? {
        val apiClient = botApi ?: return null
        return BotLedgerViewModel(
            botId = bot.id,
            gateway = HubBotLedgerGateway(apiClient, botStore),
            scope = scope,
            initialBot = bot,
        )
    }

    fun onBotGone() {
        botStore?.refreshNow()
    }
    private var agentQuotaJob: Job? = null
    private var supersessionObserver: Job? = null
    private var lastObservedSupersession: ObservedSupersession? = null
    @Volatile private var supersessionRedirectEmitted = false
    private val workerContext = scope.coroutineContext.minusKey(Job)
    private val router = SyncEventRouter(syncTargets)
    private val subscriptionKey = SseSubscriptionKey.Session(sessionId)

    private val windowStore = MutableStateFlow<MessageWindowStore?>(null)
    private val detailLoadFailed = MutableStateFlow(false)

    private val mutableLocateTarget = MutableStateFlow<LocateTarget?>(
        initialTarget?.normalized()?.let { LocateTarget.Pending(it, version = 1) },
    )
    private val initialLocationVersion = mutableLocateTarget.value?.version
    internal val locateTarget: StateFlow<LocateTarget?> = mutableLocateTarget.asStateFlow()
    private val mutableInitialTargetConsumed = MutableStateFlow(initialLocationVersion == null)
    internal val initialTargetConsumed: StateFlow<Boolean> = mutableInitialTargetConsumed.asStateFlow()
    private var locationVersion = initialLocationVersion ?: 0
    private var locateJob: Job? = null
    /** Releases the window's target lock if the locate never settles (see [lockWindowForTarget]). */
    private var locateLockJob: Job? = null
    /** The locate attempt holding the window's target lock, and the row it was taken for. */
    private var targetLockVersion: Int? = null
    private var targetLockMessageId: String? = null
    /**
     * The page that failed, for the notice over the thread (web `pageLoadError`).
     * `context` failures are not written here: they are the locate's own
     * ([LocateTarget.Failed]) and the projection derives them, so the notice
     * can never disagree with the jump the reader is looking at.
     */
    private val mutablePageLoadError = MutableStateFlow<ChatPageLoadError?>(null)
    /**
     * Forward paging (web `fetchNewerMessages`) belongs to the newer-pagination
     * work: it registers its page runner here, and a `newer` failure's Retry
     * re-issues that page. Until then no newer page can fail, so nothing
     * dispatches to it.
     */
    internal var newerPageLoader: (() -> Unit)? = null
    private var openingDetailJob: Job? = null
    private var openingTailJob: Job? = null
    @Volatile private var deferredInitialTailSync = false

    private data class LocateProjection(
        val version: Int,
        val generation: Long,
        val messagesVersion: Long,
        val historyVersion: Long,
        val blockId: String?,
        /** The jump's word and its first hit in that block, when the target carried one. */
        val search: SearchMatchTarget? = null,
    )
    private val locateProjection = MutableStateFlow<LocateProjection?>(null)

    // ------------------------------------------------- in-session matches --

    /** One navigation word the match bar is for: [query] with the generation that issued it. Null while no search navigation is active. */
    private data class InSessionMatchRequest(val query: String, val generation: Long)

    private val mutableInSessionMatches = MutableStateFlow(InSessionMatches())
    /** Web `searchMatches` state — the match bar's model (§3.5). */
    internal val inSessionMatches: StateFlow<InSessionMatches> = mutableInSessionMatches.asStateFlow()
    private val inSessionMatchRequests = MutableStateFlow<InSessionMatchRequest?>(null)
    private var inSessionMatchGeneration = 0L
    private var inSessionMatchJob: Job? = null

    /**
     * One ordering for every in-session-match model write (the request
     * identity included): activation resets the state and only then emits
     * the request, and an answer, a failure, or a dismissal verifies the
     * request identity and writes the model inside the same lock — the
     * collector runs on a worker, so nothing can interleave a fast (cached)
     * answer with the reset that asked for it, or land a stale one after a
     * newer word. The hub call itself never runs under the lock.
     */
    private val inSessionMatchLock = Any()

    init {
        initialTarget?.normalized()?.let { activateInSessionMatches(it) }
        // The notice's Retry for a forward page re-issues exactly that page.
        newerPageLoader = { loadNewer() }
        // collectLatest: a replaced or cleared word cancels the request it
        // had in flight; the request identity kept in the model keeps a late
        // answer from landing in a navigation it was not asked for.
        inSessionMatchJob = scope.launch {
            inSessionMatchRequests.collectLatest { request ->
                if (request != null) loadInSessionMatches(request)
            }
        }
    }

    private var sseJob: Job? = null
    private var initJob: Job? = null
    private var olderJob: Job? = null
    /** The forward (search-gap) page load; shares the store's page-load slot with [olderJob]. */
    private var newerJob: Job? = null
    private var jumpJob: Job? = null
    private var coldRetryObserver: Job? = null
    private var coldRetryJob: Job? = null
    private var coldRetryAttempt: Int = 0
    private var tailRetryObserver: Job? = null
    /** The waiting timer of the failed-tail retry; null once its attempt is out (`isSyncingTail` then says so). */
    private var tailRetryJob: Job? = null
    private var tailRetryAttempt: Int = 0
    /** The REST fallback ticker that stands in for the streams while they are down (see [fallbackPoll]). */
    private var fallbackPollObserver: Job? = null

    /**
     * When the fallback last caught the tail up, for its idle floor (web
     * `lastIdleSyncAtRef`). Starts a gap in the past, so the first idle tick
     * polls instead of waiting out a gap that was never spent — the web's ref
     * starts at 0 against an epoch clock and reads the same way.
     */
    private var lastFallbackPollAtMs: Long = now() - FALLBACK_IDLE_MIN_GAP_MS
    private val mutableHistoryPaging = MutableStateFlow(ChatHistoryPagingState())
    val historyPaging: StateFlow<ChatHistoryPagingState> = mutableHistoryPaging.asStateFlow()
    private val mutableJumpToken = MutableStateFlow(0L)
    val jumpToken: StateFlow<Long> = mutableJumpToken.asStateFlow()
    private val mutableJumpingLatest = MutableStateFlow(false)
    val jumpingLatest: StateFlow<Boolean> = mutableJumpingLatest.asStateFlow()
    private var historyObserver: Job? = null
    private var historyRetryJob: Job? = null
    private var historyCancellation: Job? = null
    private var windowModeJob: Job? = null
    private var historyGate: AtomicBoolean? = null
    private var historyDemand = false
    private var readerFollowsTail = true
    private var transcriptVisible = true
    internal val inspection = ChatInspectionState()
    val reconnecting: StateFlow<Boolean> = sseEngine.reconnecting(subscriptionKey)
        .stateIn(scope, SharingStarted.Eagerly, false)

    /** Session-pipe outage attribution (disconnect reason + optional HTTP code, OPT-27). */
    val sessionOutageNotice: StateFlow<OutageNotice?> = sseEngine.connectionOutageNotice(subscriptionKey)
        .stateIn(scope, SharingStarted.Eagerly, null)

    // ------------------------------------------- Cursor chat-store gate (C) --

    /** One `GET /api/sessions/:id/cursor-chat-store` probe's lifecycle. */
    private sealed interface CursorChatStoreProbe {
        data object Idle : CursorChatStoreProbe
        data object Loading : CursorChatStoreProbe
        data class Loaded(val onDisk: Boolean) : CursorChatStoreProbe
        data object Failed : CursorChatStoreProbe
    }

    private val cursorChatStoreProbe = MutableStateFlow<CursorChatStoreProbe>(CursorChatStoreProbe.Idle)
    private var cursorProbeJob: Job? = null

    /**
     * `cursor-chat-store` probe applicability — web `shouldProbe`
     * (`useCursorChatStoreStatus.ts`): an inactive Cursor session with a
     * resume id and a workspace path. The detail metadata carries
     * `cursorSessionId`; before it loads, the list summary's hub-projected
     * `agentSessionId` stands in.
     */
    private fun cursorProbeApplicability() = combine(
        sessionStore.sessionDetail(sessionId),
        summaryFlow(),
    ) { detail, summary ->
        isCursorChatStoreProbeApplicable(
            active = detail?.active ?: summary?.active ?: false,
            flavor = detail?.metadata?.flavor ?: summary?.metadata?.flavor,
            cursorSessionId = detail?.metadata?.cursorSessionId ?: summary?.metadata?.agentSessionId,
            path = detail?.metadata?.path ?: summary?.metadata?.path,
        )
    }

    /**
     * Gate for this session's Cursor reopen affordances — web
     * `resolveCursorReopenGate` (`sessionResume.ts`). Only a definitive
     * `onDisk:false` disables; probe errors soft-allow with the unverified
     * hint (#1084).
     */
    val cursorReopenGate: StateFlow<CursorReopenGate> = combine(
        cursorProbeApplicability(),
        cursorChatStoreProbe,
    ) { applicable, probe ->
        resolveCursorReopenGate(
            applicable = applicable,
            onDisk = (probe as? CursorChatStoreProbe.Loaded)?.onDisk,
            probeFailed = probe is CursorChatStoreProbe.Failed,
            isLoading = probe is CursorChatStoreProbe.Loading,
        )
    }.stateIn(scope, SharingStarted.Eagerly, CursorReopenGate(disabledReason = null, probeUnverified = false))

    /**
     * Cursor migration banner state (tiann/hapi#873) — rides the session
     * metadata via SSE `session-updated`, so this reacts within one patch of
     * the hub flipping/clearing `cursorMigrationState`. Dedicated flow (not
     * the throttled pipeline): like the web banner it must appear promptly,
     * including during the initial transcript load. Detail-only: the list
     * summary projection does not carry the flag.
     */
    val cursorMigrationBanner: StateFlow<CursorMigrationBannerState?> =
        sessionStore.sessionDetail(sessionId)
            .map { detail -> cursorMigrationBannerState(detail?.metadata?.cursorMigrationState) }
            .stateIn(scope, SharingStarted.Eagerly, null)

    private suspend fun runCursorChatStoreProbe() {
        cursorChatStoreProbe.value = CursorChatStoreProbe.Loading
        cursorChatStoreProbe.value = try {
            CursorChatStoreProbe.Loaded(api.getCursorChatStoreStatus(sessionId).onDisk)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            CursorChatStoreProbe.Failed
        }
    }

    @MainThread
    internal fun setTranscriptVisible(visible: Boolean) {
        transcriptVisible = visible
        if (!visible) {
            historyDemand = false
            cancelHistory()
        }
    }

    val sessionMenuState: StateFlow<ChatSessionMenuState> =
        combine(sessionStore.sessionDetail(sessionId), summaryFlow(), lastSeenStore.state) { detail, summary, seen ->
            val current = sessionMenuSummary(detail, summary) ?: return@combine ChatSessionMenuState()
            ChatSessionMenuState(
                unread = LastSeenStore.isUnread(current, seen),
                manualUnread = LastSeenStore.isManuallyUnread(current, seen),
                pinned = current.pinned == true,
                globalPinned = current.globalPinned == true,
                available = true,
            )
        }.stateIn(scope, SharingStarted.Eagerly, ChatSessionMenuState())

    private fun sessionMenuSummary(detail: Session?, summary: SessionSummary?): SessionSummary? {
        if (detail == null) return summary
        if (summary == null) return SummaryPatching.toSessionSummary(detail)
        return summary.copy(
            contentRevision = maxOf(summary.contentRevision ?: 0, detail.contentRevision ?: 0),
            readState = SessionReadState.merge(summary.readState, detail.readState),
            pinned = summary.pinned ?: detail.pinned,
            globalPinned = summary.globalPinned ?: detail.globalPinned,
        )
    }

    private fun currentSessionMenuSummary(): SessionSummary? = sessionMenuSummary(
        sessionStore.currentDetail(sessionId),
        sessionStore.sessions.value.firstOrNull { it.id == sessionId },
    )

    fun markSessionRead() {
        val current = currentSessionMenuSummary() ?: return
        val state = SessionReadState.merge(lastSeenStore.state.value.server[sessionId], current.readState)
        scope.launch { applySessionReadAction { lastSeenStore.markSeen(sessionId, current.contentRevision ?: 0, state) } }
    }

    fun markSessionUnread() {
        val current = currentSessionMenuSummary() ?: return
        scope.launch { applySessionReadAction { lastSeenStore.markUnread(sessionId, current.readState) } }
    }

    private suspend fun applySessionReadAction(action: suspend () -> Unit) {
        try {
            action()
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // The shared durable read state will be reconciled on the next sync.
        }
    }

    fun setSessionPinMode(mode: PinMode) {
        if (currentSessionMenuSummary() == null) return
        scope.launch {
            try {
                sessionStore.setPinMode(sessionId, mode.wire)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                notice(ChatNotice.ChangeNotConfirmed(dialogRefusal(error)) { setSessionPinMode(mode) })
            }
        }
    }

    /** The UI calls only after laying out the observed tail in a resumed screen. */
    @MainThread
    internal fun markDisplayed(revision: Long?, serverState: SessionReadState?) {
        val rendered = uiState.value
        if (!started || !transcriptVisible || !readerFollowsTail || locateTarget.value.messageAnchorId != null || revision == null ||
            rendered.isSyncingTail || rendered.isInitialLoading || rendered.loadFailed ||
            rendered.warning != null || rendered.requiresLatestReset) return
        scope.launch {
            applySessionReadAction { lastSeenStore.markSeen(sessionId, revision, serverState, preservePendingUnread = true) }
        }
    }

    @MainThread
    internal fun beginInspection() {
        jumpJob?.cancel()
        jumpJob = null
        mutableJumpingLatest.value = false
        readingViewportChanged(followsTail = false, needsOlder = false)
        setTranscriptVisible(false)
    }
    private var historyPumpScheduled = false
    private var lastHistoryLayout: Pair<Long, Boolean>? = null
    private var lastHistoryEpoch: Long? = null
    private var started = false
    private var everStarted = false
    private var draftJob: Job? = null

    /** This screen observed a Ready chip — only then may an empty tray be persisted. */
    @Volatile private var traySawReadyChip = false

    /** The draft was carried into a superseding id: this session must not re-persist. */
    @Volatile private var supersededHandoff = false

    // ------------------------------------------------------------ M3 state --

    /** The document and live mirror selection move together. [ComposerInputValue.text] is the wire projection. */
    private val composerDraft = MutableStateFlow(ComposerInputValue(ComposerSegments.fromSerialized("")))
    internal fun currentComposerInput(): ComposerInputValue = composerDraft.value


    /**
     * A send this device has on its hands (web `SendMessageInput`, and the
     * pipeline's `inflight`): what ✎ and ✕ can still stop — on the wire, or
     * typed behind another send and waiting here.
     */
    private class SendAttempt(
        val localId: String,
        val request: SendMessageRequest,
        val createdAt: Long,
        val repeated: Boolean,
        /** The session was live when it left the composer (web `input.live`). */
        val live: Boolean = false,
        /** [composerTouches] when it left: a composer touched since is not the one it left (web `sendRestoreGuardRef`). */
        val composerTouch: Int = 0,
        /** The schedule's revision when it left: a pick made or cleared since is the user's (web `userScheduleGeneration`). */
        val scheduleRevision: Long = 0,
        /** It left this screen's composer: a full outbox refuses it by handing its text back there. */
        val fromComposer: Boolean = false,
        /**
         * The session its outbox entry is carried under, when a resume moved it to another id
         * (web: `input.sessionId` is the resumed one); null ⇒ this conversation's own.
         */
        val entrySession: String? = null,
    ) {
        /**
         * Web `onMutate`'s request-time context: whether the agent was busy
         * when this send's request left, and the idle epoch then. "Queued"
         * is decided from these at the answer — busy at the answer alone
         * proves nothing, since the hub reports a session as thinking from
         * the moment this very message is queued on it (web `acceptedStatus`).
         * Set by [dispatchSend] as the attempt leaves.
         */
        @Volatile var agentBusyWhenRequested: Boolean = false

        /** [agentBusyWhenRequested]'s epoch counterpart — see [agentIdleEpoch]. */
        @Volatile var agentIdleEpochAtRequest: Long = 0L

        /** The user stopped it: it is not to go out, and what comes back of it is not its row's business. */
        @Volatile var stopped = false

        /** The watchdog gave it up (web `watchdogFired`): its row has said "Not sent" a while, so its text does not go back to the composer. */
        @Volatile var gaveUp = false

        /** Its request, while it is out; what ✕ and ✎ abort. */
        @Volatile var call: Deferred<Boolean>? = null

        /** Whether the hub took the message, once that is known: what [sendScratchlistEntryToQueue] waits for. */
        val settled = CompletableDeferred<Boolean>()

        /** Held while what became of its request is put on its row, and by the watchdog that may say it first. */
        private val answering = Mutex()

        /** What became of its request has been put on its row: there is nothing left for the watchdog to say. */
        private var answered = false

        /** Puts what became of the request on its row; from here the watchdog is over with it (web: the timer cleared in `onSuccess` / `onError`). */
        suspend fun <T> answer(block: suspend () -> T): T = answering.withLock {
            answered = true
            block()
        }

        /**
         * The watchdog (web `SEND_WATCHDOG_MS`): its request has been out that long with no
         * answer, so the row says "Not sent" — with nothing after those words — and offers
         * Retry, as a failed one does, and the caller cancels the wedged in-flight request
         * so subsequent sends and manual retries are not head-of-line blocked.
         *
         * Returns true when the watchdog actually fired on this attempt (so the caller
         * should cancel [call]). If the hub already echoed the row via SSE before the timer
         * expired, the echoed row is not downgraded to Failed.
         */
        suspend fun sayItIsNotSent(store: MessageWindowStore): Boolean = answering.withLock {
            if (!answered && !stopped) {
                gaveUp = true
                val existing = store.state.value.messages.firstOrNull { it.localId == localId }
                if (existing == null || existing.id == localId) {
                    store.updateStatus(localId, MessageStatus.Failed)
                }
                true
            } else {
                false
            }
        }
    }

    /** What became of the send [stopSend] was asked to stop (web `stopSend`). */
    private enum class Stopped {
        /** Its request was on the wire. The row went at once; whether the hub was already holding it is settled afterwards. */
        ABORTED,

        /** The same, for a request sent again — a retry: an earlier request of the message may have reached the hub. */
        ABORTED_AGAIN,

        /** Typed behind another send and dropped before it was posted: nothing of it ever left this device. */
        DROPPED,

        /** The same, for a message sent before: an earlier request of it may be on its way to the hub. */
        DROPPED_AGAIN,
    }

    /** The send whose request is on the wire, if any (web `pipeline.inflight`). */
    private val wire = MutableStateFlow<SendAttempt?>(null)

    /** Sends typed behind another, not posted yet, in the order typed (web `pipeline.queued`). */
    private val typedBehind = kotlin.collections.ArrayDeque<SendAttempt>()

    /** What was typed behind another send, for the wire to take in order. */
    private val sendQueue = Channel<SendAttempt>(Channel.UNLIMITED)

    /** Moved whenever which sends can be stopped from their rows may have changed. */
    private val queueTick = MutableStateFlow(0L)

    /** The chat is closed: what waits only for the agent to take the one before it goes now (web `releaseFront`). */
    @Volatile private var frontReleased = false
    private val frontTick = MutableStateFlow(0L)

    /** Sends handed over and not yet in the queue: the composer of a session that is not live waits for them. */
    @Volatile private var leaving = 0

    /** A `/clear` or `/new` is out (not a message: it does not go through the queue). */
    @Volatile private var shortcutOut = false

    /**
     * Requests out for this conversation. Not tied to the screen, which may
     * close while one is out: the request goes on, and what comes of it is
     * read when it does (web: the page's mutation outlives the page, and
     * `keepalive`).
     */
    private val wireScope = CoroutineScope(SupervisorJob() + wireDispatcher)

    /** The one that posts what the conversation has waiting, while there is any. */
    private var pipeline: Job? = null

    /** Moved when the sends remembered as stopped change, or when the queue does: the rows are read again. */
    private val queueTicks: Flow<Long> = merge(abortedSends?.ledger?.version ?: flowOf(0L), queueTick)

    /** The conversation has sends on its hands: a request out, or sends typed behind it (web `pipelineIsBusy`). */
    private fun sendsOnTheirHands() = wire.value != null || shortcutOut || leaving > 0 || synchronized(typedBehind) { typedBehind.isNotEmpty() }

    /** The composer has to wait before the next send (web `isComposerLocked`): a request is out for a session that is not live. A live session never locks it. */
    private fun composerLocked() = sendsOnTheirHands() && currentSessionState().active != true

    /** Whether the send of this local id is still this device's to stop: on the wire, or typed behind another and waiting here. */
    private fun stoppable(localId: String?): Boolean {
        if (localId == null) return false
        wire.value?.let { if (it.localId == localId) return !it.stopped }
        return synchronized(typedBehind) { typedBehind.any { it.localId == localId && !it.stopped } }
    }

    private val mutableDraftsRestored = MutableStateFlow(false)

    /**
     * Flips once the async [restoreDraft] in [start] has settled — share
     * seeding waits on it so the seeded paragraph cannot be clobbered by a
     * draft restore that lands after it.
     */
    val draftsRestored: StateFlow<Boolean> = mutableDraftsRestored.asStateFlow()
    private val importingShare = MutableStateFlow(false)
    private val draftReady = CompletableDeferred<Unit>()
    private val importedShares = mutableSetOf<String>()
    private val importedShareTexts = mutableSetOf<String>()
    private val importedSharedFiles = mutableSetOf<String>()
    private val shareImportMutex = Mutex()

    /**
     * Pending scheduled-send pick (B-M16b, web SessionChat `pendingSchedule`):
     * null = immediate send; a pick makes the next Send carry
     * `scheduledAt` resolved at the send instant. Owned here so the queued
     * bar's Edit can re-arm it ([editQueuedMessage]) and the expiry auto-clear
     * below survives UI recomposition.
     */
    private val mutablePendingSchedule = MutableStateFlow<PendingSchedule?>(null)

    /** The composer clock-button state; collected by [ChatScreen]. */
    val pendingSchedule: StateFlow<PendingSchedule?> = mutablePendingSchedule.asStateFlow()

    /**
     * Monotonic revision of the pending-schedule slot (web
     * `pendingScheduleRevision`): bumped by EVERY schedule interaction —
     * picks, clears, send-consume clears, expiry auto-clears and edit
     * restores. Value equality cannot tell a pick from a pick→clear→re-pick
     * of the same value; the revision can, which is what the queued-edit
     * restore guard ([editQueuedMessage]) needs.
     */
    private val pendingScheduleRevision = AtomicLong(0L)

    /**
     * Serializes the pending-schedule transition (value swap + expiry
     * registration) across the Main thread (picker callbacks, send) and the
     * edit-restore coroutine on the holder's Default scope. Without the lock
     * an AtomicReference job handle still leaves a window: a restore could
     * publish pick A, a Main callback could select B before A's expiry job
     * is stored (B finds no timer to cancel), and A's stale timer would then
     * clear B at A's deadline — the next Send going out immediately despite
     * the newer pick. The mutex makes value+timer one critical section; the
     * revision check inside the timer is the second layer (an obsolete timer
     * can never clear a newer pick). Guarded by [scheduleMutex].
     */
    private val scheduleMutex = Mutex()

    /** Expiry auto-clear job for the current pick; guarded by [scheduleMutex]. */
    private var pendingScheduleExpiryJob: Job? = null

    /**
     * Composer attachment tray (B-M3f). The screen feeds prepared picks in
     * and renders `attachments.items`; [sendMessage] consumes the Ready set.
     */
    val attachments = ComposerAttachments(api = api, sessionId = sessionId, scope = scope)

    init {
        // A pick on a stopped session resumes it before the upload (the hub's
        // upload route refuses an inactive one) and moves the tray with it; the
        // reasons it could not are said here, in the page's own words.
        attachments.beforeUpload = { resumeForAttachmentUpload() }
        attachments.onUploadFailed = { _, reason ->
            // An inactive session is already said by the resume gate, with the
            // page's sentence for what kept it from coming back; the upload's
            // own failure is news of its own (web `attachment.uploadFailed`).
            if (reason == ComposerAttachmentFailure.UploadFailed) notice(ChatNotice.AttachmentUploadFailed)
        }
    }

    /**
     * The hub's upload route wants a live session: a pick on a stopped one
     * brings it back first (web `resolveSessionId` ahead of the upload) and
     * moves the tray and the draft to the id the hub hands back — a resume may
     * supersede the session, and uploads, later deletes and the parked draft
     * must follow it (the `resumeAndRetry` move, without the renavigation: the
     * pick is still uploading here, and its chip lives in this tray).
     *
     * Returns null when the upload may go, or why it may not — the same surface
     * as a resume that did not happen for a send.
     */
    private suspend fun resumeForAttachmentUpload(): ComposerAttachmentFailure? {
        if (currentSessionState().active) return null
        val detail = currentDetail()
        // Web `resolveSessionId` refuses the resume before the POST when the
        // session cannot come back at all (cursor store gone — #1084).
        if (!inactiveSessionCanResume(
                active = false,
                metadata = detail?.metadata,
                userMessageCount = awaitWindowStore().state.value.messages.count { !it.isQueuedForInvocation },
                cursorChatOnDisk = (cursorChatStoreProbe.value as? CursorChatStoreProbe.Loaded)?.onDisk,
            )
        ) {
            notice(ChatNotice.ResumeFailed(ResumeFailure.SessionInactive))
            return ComposerAttachmentFailure.SessionInactive
        }
        val target = try {
            api.resumeSession(sessionId, detail?.permissionMode).sessionId
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            sendReopenFailure.value = true
            notice(ChatNotice.ResumeFailed(resumeFailure(error)))
            return ComposerAttachmentFailure.SessionInactive
        }
        // The session is back: reflect it locally and refresh the list row.
        sessionStore.updateDetailLocal(sessionId) { it.copy(active = true) }
        sessionStore.scheduleRefresh()
        if (target != sessionId) {
            attachments.retarget(target)
            carryComposerDraftsTo(target)
        }
        return null
    }

    /**
     * Moved whenever the user touched the composer: typed, or changed its files
     * (web `userEditGeneration` / `userAttachmentGeneration`, which a send's
     * restore is measured against). What the app does itself — the clear of a
     * send, the text ✎ puts back — is no touch.
     */
    private val composerTouches = AtomicInteger(0)
    private val queuedOpPending = MutableStateFlow(false)
    private val steerRequestKey = MutableStateFlow<String?>(null)

    /** True while a queued-message cancel/edit/retry/deliver-now is in flight; keeps [PendingPanelHost] open. */
    val queuedOperationPending: StateFlow<Boolean> = queuedOpPending.asStateFlow()
    private val permissionOverrides = MutableStateFlow<Map<String, PermissionRowOverride>>(emptyMap())
    private val configOpPending = MutableStateFlow(false)

    /**
     * A session-config change is on its way to the hub (web `configOpPending`
     * and, in the header, `useIsMutating(sessionModelMutationKey)`): the one
     * latch every row of the settings sheet reads, and — beside the model name
     * — the header's own "Changing…" (web `SessionHeader.tsx:176-184`). While
     * it is up the sheet's rows stand disabled ([SessionConfigUi.pending]); the
     * header says the change will land when the current task finishes.
     */
    val configChangeInFlight: StateFlow<Boolean> = configOpPending.asStateFlow()

    /**
     * The terminal→remote hand-over's progress ([switchToRemoteMode]): the
     * busy latch the sheet's button waits on, whether its landing stayed
     * unconfirmed, and what the hub said of the last one that failed — the
     * sheet says the latter two under its button until a later word replaces
     * them.
     */
    private data class SwitchRemoteProgress(
        val pending: Boolean = false,
        val unconfirmed: Boolean = false,
        val refusal: DialogRefusal? = null,
    )

    private val switchRemoteProgress = MutableStateFlow(SwitchRemoteProgress())

    /** Single-flight guard: one hand-over may run — or be waited on — at a time. */
    private val switchRemoteFlight = AtomicBoolean(false)

    /** The standing watch for an unconfirmed hand-over's landing; null when there is none. */
    private var switchRemoteUnconfirmedJob: Job? = null
    private val composerFocusRequest = MutableStateFlow(0L)
    private data class CodexPlanOperations(
        val pendingPlanId: String? = null,
        val implementedPlanIds: Set<String> = emptySet(),
        val continuedPlanIds: Set<String> = emptySet(),
        val errors: Map<String, CodexPlanFailure> = emptyMap(),
    )
    private val codexPlanOperations = MutableStateFlow(CodexPlanOperations())

    /**
     * Per-flavor dynamic catalogs behind the config sheet. One
     * fetch per sheet open: [loadModelOptions] routes on the session flavor,
     * fills the fields that flavor needs, and leaves [loadedFlavor] null on
     * failure so the next open retries.
     */
    private data class ConfigCatalogs(
        val loading: Boolean = false,
        /** Flavor the catalogs were fetched for; null = not loaded yet / failed. */
        val loadedFlavor: String? = null,
        val codexModels: List<CodexModelSummary>? = null,
        val opencodeEfforts: List<OpencodeReasoningEffortOption>? = null,
        val grokEfforts: List<GrokReasoningEffortOption>? = null,
        val piModels: List<PiModelSummary>? = null,
        /** DSH session catalog (`GET /api/sessions/:id/dsh-models`); ids are opaque config-option values. */
        val dshModels: List<DshModelSummary>? = null,
        /** Present when the hub's model catalog answered the DSH list (its rows then name their gateway and reachability). */
        val dshCatalogRevision: Long? = null,
        /** The machine's Claude model list (`GET /api/machines/:id/claude-models`); null until it answered, and when it could not — the built-in list stands then. */
        val claudeModels: List<ClaudeModelSummary>? = null,
        /** Present when that list came from the hub's model catalog. */
        val claudeCatalogRevision: Long? = null,
        /** Hermes session catalog (`GET /api/sessions/:id/hermes-models`); ids are opaque `provider:model` picker values. */
        val hermesModels: List<AcpCatalogModelSummary>? = null,
        /** ZCode session catalog (`GET /api/sessions/:id/zcode-models`); ids are opaque `providerId\modelId` config-option values. */
        val zcodeModels: List<AcpCatalogModelSummary>? = null,
        /** Cursor session catalog (`GET /api/sessions/:id/cursor-models`). */
        val cursorSessionModels: List<OpencodeModelSummary>? = null,
        /** Machine catalog merge-in; fetch failure tolerated (stays null). */
        val cursorMachineModels: List<OpencodeModelSummary>? = null,
        val cursorSessionSkus: List<OpencodeModelSummary>? = null,
        val cursorMachineSkus: List<OpencodeModelSummary>? = null,
        /** The machine's live cursor wire (`currentModelId` of the session catalog). */
        val cursorCurrentModelId: String? = null,
        /** Copilot session catalog (`GET /api/sessions/:id/copilot-models`); null until it answered, and when it could not. */
        val copilotModels: List<CopilotModelSummary>? = null,
        /** Kimi session catalog (`GET /api/sessions/:id/kimi-models`); null until it answered, and when it could not. */
        val kimiModels: List<KimiModelSummary>? = null,
        /** The machine's agy catalog (`GET /api/machines/:id/agy-models`) — where the web's `useAgyModels` reads a session's; null until it answered non-empty. */
        val agyModels: List<AgyModelSummary>? = null,
        /**
         * Copilot's `thought_level` rows, for [copilotEffortsModel] only (web
         * keys that query by the model: a switch hides the previous model's
         * levels until the new ones are in); null while unanswered.
         */
        val copilotEfforts: List<GrokReasoningEffortOption>? = null,
        val copilotEffortsModel: String? = null,
        /** Kimi's, the same contract. */
        val kimiEfforts: List<GrokReasoningEffortOption>? = null,
        val kimiEffortsModel: String? = null,
    )

    private val catalogs = MutableStateFlow(ConfigCatalogs())

    /**
     * The notes the hub keeps on the session's model — a fallback (it runs on
     * another model than the one planned) and a stale plan (the catalog changed
     * under it, undelivered) — each closed for the record it was closed on
     * (`ModelNotes.kt`, web `ModelFallbackNotice`). The gateways' names are the
     * lists in hand's.
     */
    val modelNotes = ModelNotesTracker(
        scope = scope,
        detail = sessionStore.sessionDetail(sessionId),
        gateways = catalogs.map(::gatewayNamesOf).distinctUntilChanged(),
    )

    /** The gateways the lists in hand name: the dsh and Claude rows carry their gateway's id and name. */
    private fun gatewayNamesOf(catalogs: ConfigCatalogs): Map<String, String> {
        val names = mutableMapOf<String, String>()
        catalogs.dshModels.orEmpty().forEach { row ->
            val id = row.sourceId
            val name = row.sourceName
            if (id != null && name != null) names[id] = name
        }
        catalogs.claudeModels.orEmpty().forEach { row ->
            val id = row.sourceId
            val name = row.sourceName
            if (id != null && name != null) names[id] = name
        }
        return names
    }

    private sealed interface SlashFetch {
        data object Idle : SlashFetch
        data object Loading : SlashFetch
        data class Loaded(val commands: List<SlashCommand>) : SlashFetch
        data object Failed : SlashFetch
    }

    private val slashFetch = MutableStateFlow<SlashFetch>(SlashFetch.Idle)

    private sealed interface SkillFetch {
        data object Idle : SkillFetch
        data object Loading : SkillFetch
        data class Loaded(val skills: List<SkillSummary>) : SkillFetch
        data object Failed : SkillFetch
    }

    private val skillFetch = MutableStateFlow<SkillFetch>(SkillFetch.Idle)
    private val sessionOpPending = MutableStateFlow(false)

    /**
     * This conversation's archive while it is on its way to the hub (web
     * `sessionArchiveMutationKey(sessionId)` as `useIsMutating` reads it in
     * `DeleteSessionDialog.tsx:29-77`): the delete prompt of the same session
     * stands unconfirmable and says archiving is still in progress, and an
     * archive the hub refuses clears the mark with its own answer.
     */
    private val archivingSessions = MutableStateFlow<Set<String>>(emptySet())

    /** [archivingSessions] as the delete prompt reads it: this session's archive, while it is out. */
    val archiveInFlight: StateFlow<Set<String>> = archivingSessions.asStateFlow()

    /**
     * This conversation onto the build its machine's runner starts now — web
     * `useSessionRestart`, whose whole state lives in the machine: the question,
     * the ask, and what the hub said came of it (`skipped` with its gate is an
     * answer, not a failure). Null transport ⇒ the menu has no restart row.
     */
    private val restartMachine: SingleSessionRestart? =
        if (restartSession == null || currentRestartRun == null) {
            null
        } else {
            SingleSessionRestart(
                gateway = object : SingleSessionRestartGateway {
                    override suspend fun restart(sessionId: String): SessionRestartResponse =
                        restartSession.invoke(sessionId)

                    override suspend fun currentRun(): SessionRestartRun? = currentRestartRun.invoke()
                },
                scope = scope,
            )
        }

    /** Where this session's restart is: nothing open, asking, on its way, or the hub has answered. */
    val restart: StateFlow<SingleRestartState> = restartMachine?.state ?: MutableStateFlow(SingleRestartState())

    /** Whether this page can restart the session at all (a hub's routes are wired under it). */
    val restartAvailable: Boolean get() = restartMachine != null
    private val translateTogglePending = AtomicBoolean(false)
    private var featuresRequested = false

    /** Collector over the shared hub-settings flow; null/absent in tests. */
    private var hubSettingsJob: Job? = null
    private val mutableInputTranslationAvailable = MutableStateFlow(false)
    private val mutableTitleSuggestionAvailable = MutableStateFlow(false)
    private val mutableCodexModelsError = MutableStateFlow<String?>(null)

    /**
     * The models of a Codex session could not be listed, and the web would
     * say so over the composer (`session.codexModelsLoadFailed`: when the
     * session is not driven by the user's own terminal, as Codex's
     * collaboration settings are then offered): the reason, as the web reads
     * it (`useCodexModels`); null when there is nothing to say. Of other
     * flavors the web says nothing.
     */
    val codexModelsError: StateFlow<String?> = combine(mutableCodexModelsError, sessionStore.sessionDetail(sessionId)) { reason, session ->
        reason.takeIf { session != null && session.metadata?.flavor == "codex" && !terminalControlled(session) }
    }.stateIn(scope, SharingStarted.Eagerly, null)

    /**
     * The hub suggests titles (capability `titleSuggestion`): the rename
     * dialog then has "Generate" (web `SessionHeader`: `onSuggestTitle` is
     * passed only when `titleSuggestionAvailable`).
     */
    val titleSuggestionAvailable: StateFlow<Boolean> = mutableTitleSuggestionAvailable.asStateFlow()

    /**
     * `GET /api/features` `inputTranslation.available` — the hub has a
     * translation provider. With [ChatHeaderUi.translateInput] it gates the
     * menu toggle (web: `available || metadata.translateInput === true`, so a
     * session left on can still be switched off).
     */
    val inputTranslationAvailable: StateFlow<Boolean> = mutableInputTranslationAvailable.asStateFlow()

    /** Hub-wide `translateInputByDefault`; sessions without an explicit choice follow it. */
    private val translateInputByDefault = MutableStateFlow(false)

    /** Mirror of [translateTogglePending]'s state for flows (the badge waits on it). */
    private val translateTogglePendingState = MutableStateFlow(false)

    /**
     * The composer's "EN" badge (web `useSessionInputTranslation` →
     * `StatusBar`'s `InputTranslationChip`): visible when the hub has a
     * provider **or** the session is already on (a hub that lost its
     * provider must not strand a session it turned on — it can still be
     * switched off), the effective state (explicit `metadata.translateInput`
     * wins over the hub default), whether that came from the default rather
     * than a per-session choice, and whether a toggle is in flight (the chip
     * waits then; "提交期间禁用").
     */
    val inputTranslationBadge: StateFlow<InputTranslationBadge> = combine(
        inputTranslationAvailable,
        translateInputByDefault,
        sessionStore.sessionDetail(sessionId),
        translateTogglePendingState,
    ) { available, hubDefault, detail, pending ->
        val explicit = detail?.metadata?.translateInput
        InputTranslationBadge(
            visible = available || explicit == true,
            enabled = explicit ?: hubDefault,
            fromDefault = explicit == null,
            pending = pending,
        )
    }.stateIn(scope, SharingStarted.Eagerly, InputTranslationBadge(visible = false, enabled = false, fromDefault = true, pending = false))

    /**
     * Send-failure reopen card (slice 6d): a send failed because the session
     * was inactive AND the auto-resume failed — the card offers Reopen until
     * the session reflects active again (web `chat.sendError.sessionInactive`
     * + action). [reopenPendingState] is dedicated (not [sessionOpPending])
     * because rename/delete share that flag and would cross-talk.
     */
    private val sendReopenFailure = MutableStateFlow(false)
    /**
     * `GET /api/sessions/:id` reads that are out for this session (web
     * `useSession`'s `isFetching`). The inactive notice says "checking the
     * session connection" while one is out over a session last seen stopped
     * (`inactiveSessionBannerKey`, `web/src/lib/sessionResume.ts:77-83`) and
     * goes back to the archived/disconnected copy the moment it settles —
     * answered or not.
     */
    private val detailChecksInFlight = MutableStateFlow(0)
    val inactiveChecking: StateFlow<Boolean> = detailChecksInFlight
        .map { it > 0 }
        .stateIn(scope, SharingStarted.Eagerly, false)

    private val reopenPendingState = MutableStateFlow(false)

    /** A reopen is in flight — the line above the composer says "restoring" (web `resuming`). */
    val reopenPending: StateFlow<Boolean> = reopenPendingState.asStateFlow()

    private val _events = MutableSharedFlow<ChatEvent>(extraBufferCapacity = 16)

    /** Notices that came while no screen was listening, oldest first: told to the screen that listens. */
    private val unsaid = ArrayDeque<ChatNotice>()

    /**
     * One-shot effects: renavigation on supersede, snackbar notices. What was
     * said of this session's stopped sends before a screen listened is told first.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    val events: Flow<ChatEvent> = _events.onSubscription {
        while (true) {
            val next = synchronized(unsaid) { unsaid.removeFirstOrNull() } ?: break
            emit(ChatEvent.Notice(next))
        }
    }

    // Read on demand by the row renderer in the thread and inspectors; never part of publication.
    internal val markdownCache = MarkdownRenderCache()

    // Pipeline memo state — touched only inside the single uiState map stage.
    private val windowNormalization = ChatWindowNormalization()
    private val timelineMemo = ChatTimelineMemo()
    @Volatile
    private var truncatedMessageIdsByBlockKey: Map<String, Set<String>> = emptyMap()
    // Web `useGoalModeTransitionBanner`: the goal seen by the look before, whether there was a look, and the goal
    // events the last look found in the window.
    private var previousGoal: ThreadGoal? = null
    private var goalSeen = false
    private val knownGoalEvents = HashSet<String>()

    private data class PipelineInputs(
        val window: MessageWindowState,
        val detail: Session?,
        val summary: SessionSummary?,
        val machines: List<Machine>,
        val detailLoadFailed: Boolean,
        /** DSH historical fork entry suppressed by a hub 404 this session visit. */
        val dshHistoricalForkSuppressed: Boolean,
        val permissionOverrides: Map<String, PermissionRowOverride>,
        /** Cursor gate probe verdict; null = unknown/loading/failed (soft-allow). */
        val cursorChatOnDisk: Boolean?,
        val historyActionPending: Boolean,
        val headerMetadata: SessionHeaderMetadata,
        val translateInputByDefault: Boolean,
        /** The concise view is on (web `conciseChatMode`). */
        val conciseView: Boolean,
        /** Web `toolCardDisplayMode` (`grouped | compact | detailed`): the tool-card display setting. */
        val toolCardDisplayMode: ToolCardDisplayMode,
        /** Web `codexExplorationCollapsed`: the collapse switch, aimed at exploration groups. */
        val codexExplorationCollapsed: Boolean,
        val locateTarget: LocateTarget?,
        /**
         * Persisted machine id → name ([app.hapi.data.store.MachineLabelStore]):
         * the header still names a machine that is offline (web
         * `useMachineLabels`), instead of showing its id prefix.
         */
        val machineLabels: Map<String, String> = emptyMap(),
        /** The page that failed and whose Retry re-issues it (web `pageLoadError`). */
        val pageLoadError: ChatPageLoadError? = null,
        /** A session-config change is on its way (web `isModelChanging` in the header). */
        val configChangePending: Boolean = false,
    )

    /** What [chatPrefs] holds; the defaults while there is no store. */
    private val chatSettings: Flow<ChatSettings> = chatPrefs?.settings ?: flowOf(ChatSettings())

    /**
     * The hub answered 404 for a DSH historical fork (old hub without the
     * routes, or the session is gone): the derived entry hides for this
     * session visit — no legacy token-less confirm, no probing. Resets with
     * the view model (one per session open), like the web's per-visit state.
     */
    private val dshHistoricalForkSuppressed = MutableStateFlow(false)

    @OptIn(ExperimentalCoroutinesApi::class)
    val uiState: StateFlow<ChatUiState> = windowStore
        .filterNotNull()
        .flatMapLatest { store ->
            combine(
                store.state,
                sessionStore.sessionDetail(sessionId),
                summaryFlow(),
                machineStore.machines,
                detailLoadFailed,
                dshHistoricalForkSuppressed,
                permissionOverrides,
                cursorChatStoreProbe,
                combine(historyActionPending, historyPreviewLoading) { pending, loading -> pending || loading },
                headerMetadata,
                translateInputByDefault,
                chatSettings,
                locateTarget,
                machineStore.machineLabels,
                mutablePageLoadError,
                // The header's "Changing…" (web `isModelChanging`) is part of the
                // sampled frame: a config change on its way flips it on, and its
                // answer — confirmed or rolled back — flips it off.
                configOpPending,
            ) { values: Array<Any?> -> pipelineInputs(values) }
        }
        // The web samples pipeline runs through React batching; here: emit the
        // first value immediately, then at most one (latest) run per interval.
        .conflate()
        .transform { inputs ->
            emit(inputs)
            delay(pipelineIntervalMs)
        }
        .map(::buildUiState)
        .flowOn(pipelineDispatcher)
        .stateIn(scope, SharingStarted.Eagerly, initialState())

    /**
     * The session context the realtime voice assistant reads — the native half
     * of the web's `registerVoiceHooksStore` (`getSession` + `getMessages`) with
     * `voiceHooks`' `agentState.requests` and `thinking` edges folded in:
     * the raw wire messages of the loaded window, the pending requests, and
     * the header fields the voice formatters print.
     *
     * It only exposes what the chat already holds; what is *new* between two
     * snapshots is the voice controller's business (`VoiceContextTracker`).
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    val voiceContext: Flow<VoiceSessionContext> = windowStore
        .filterNotNull()
        .flatMapLatest { store ->
            combine(store.state, sessionStore.sessionDetail(sessionId)) { window, detail ->
                voiceSessionContext(window.messages, detail)
            }
        }

    /**
     * The context as it stands now, for a voice session that is connecting (the
     * connect payload) and for the permission tool's "first pending request".
     * Cheaper than waiting for [voiceContext] to emit, and never null.
     */
    fun voiceContextSnapshot(): VoiceSessionContext =
        voiceSessionContext(windowStore.value?.state?.value?.messages.orEmpty(), currentDetail())

    /** Web `getAgentLabel` + `formatSessionHeader` inputs, filled from the chat's own state. */
    private fun voiceSessionContext(messages: List<WindowMessage>, detail: Session?): VoiceSessionContext {
        val metadata = detail?.metadata
        val title = metadata?.name?.takeIf { it.isNotEmpty() }
            ?: metadata?.summary?.text?.takeIf { it.isNotEmpty() }
        val requests = detail?.agentState?.requests.orEmpty()
        return VoiceSessionContext(
            session = VoiceContextSession(
                id = sessionId,
                projectPath = metadata?.path,
                title = title,
                agentLabel = VoiceContextFormatters.agentLabel(metadata?.flavor),
            ),
            messages = messages.map { it.wire },
            pendingRequests = requests.map { (requestId, request) ->
                VoiceContextPermissionRequest(
                    requestId = requestId,
                    toolName = request.tool.ifBlank { "unknown" },
                    arguments = request.arguments,
                )
            },
            thinking = detail?.thinking == true,
        )
    }

    /**
     * Web `scratchlistMode` composer toggle: while on, Send parks the draft
     * (see [scratchlistSendRouting]); promote actions and the toggle itself
     * turn it back off.
     */
    private val scratchlistMode = MutableStateFlow(false)

    /** See [scratchlistMode] — consumed by the composer's amber send + hint bar. */
    val composerScratchlistMode: StateFlow<Boolean> = scratchlistMode.asStateFlow()

    /** Toggle the park-instead-of-send routing (web note-icon toggle). */
    fun setScratchlistMode(enabled: Boolean) {
        scratchlistMode.value = enabled
    }

    /**
     * Turn the concise view on or off (web `setConciseChatMode`): one stored
     * preference for the whole app, so the settings page's switch follows.
     * Nothing to write when the view model was built without a store.
     */
    fun setConciseView(enabled: Boolean) {
        val prefs = chatPrefs ?: return
        scope.launch { prefs.update { it.copy(conciseView = enabled) } }
    }

    /** The goal-mode banner that is up (web `GoalModeBanner`'s `banner`); null when none. */
    val goalBanner: StateFlow<GoalBanner?> get() = goalBannerState.banner

    /** Closes the goal-mode banner (its "x"). */
    fun dismissGoalBanner() = goalBannerState.dismiss()

    private val mutableDeveloperMode = MutableStateFlow(false)
    val developerMode: StateFlow<Boolean> = mutableDeveloperMode.asStateFlow()

    private val mutableShowSessionSummaryInChat = MutableStateFlow(false)
    val showSessionSummaryInChat: StateFlow<Boolean> = mutableShowSessionSummaryInChat.asStateFlow()

    private val openTraceOrigin = kotlin.time.TimeSource.Monotonic.markNow()
    private fun openTraceNow() = openTraceOrigin.elapsedNow().inWholeMilliseconds
    private val openTraceTracker = SessionOpenTraceTracker(nowMs = ::openTraceNow)
    val openTrace: StateFlow<SessionOpenTrace?> = openTraceTracker.trace

    internal fun noteFirstContentDraw() {
        if (started) openTraceTracker.markFirstContentDraw()
    }

    /**
     * The line a stop leaves over the composer (P6s, web `AbortRestoreConsumer`
     * → the composer's own restore): the words the stop interrupted are back in
     * the box, and the line says so. Null while no stop has taken anything
     * back, and once the reader sends or types again.
     */
    private val mutableInterruptedPrompt = MutableStateFlow<InterruptedPromptNotice?>(null)
    internal val interruptedPrompt: StateFlow<InterruptedPromptNotice?> = mutableInterruptedPrompt.asStateFlow()

    /** The `abort-restore` events this view model already applied, by event id: one event is handed back once. */
    private val handledAbortRestores = MutableStateFlow<Set<String>>(emptySet())

    /** Closes the "interrupted" line: the reader has seen it (sent, typed, or pressed it away). */
    fun dismissInterruptedPrompt() {
        mutableInterruptedPrompt.value = null
    }

    /**
     * The stop of this session and what is becoming of it (web `useStopSession`;
     * [StopFlow]). The Stop button starts it; the notice over the
     * conversation's top says where it stands.
     */
    private val stopFlow = StopFlow(
        scope = uiScope,
        sessionId = sessionId,
        abort = { api.abortSession(it) },
        forceStop = { id, kill -> api.forceStopSession(id, ForceStopRequest(kill)) },
        // Read when due: the pipeline's last word on the session.
        canKill = { uiState.value.canEndProcess },
        // The hub took the abort: what it holds for the session is read again.
        onAborted = { sessionStore.scheduleRefresh() },
    )

    /** Composer bar state (text is VM-owned so drafts and edit-prefill flow through it). */
    @OptIn(ExperimentalCoroutinesApi::class)
    private val outboxFull: Flow<Boolean> = sendOutbox?.let { carried ->
        carried.version.map { carried.isFull() }.distinctUntilChanged()
    } ?: flowOf(false)

    val composer: StateFlow<ComposerUiState> = combine(
        composerDraft,
        wire,
        sessionStateFlow(),
        composerFocusRequest,
        scratchlistMode,
        importingShare,
        stopFlow.progress,
        outboxFull,
        pendingSchedule,
    ) { values ->
        @Suppress("UNCHECKED_CAST")
        ComposerUiState(
            text = (values[0] as ComposerInputValue).text,
            isSending = (values[1] as SendAttempt?) != null && (values[2] as SessionLiveState?)?.active != true,
            canSteer = (values[2] as SessionLiveState?)?.let { it.thinking && it.active } == true,
            focusRequest = values[3] as Long,
            // A picked send time outranks scratchlist mode: parking would swallow it.
            routesToScratchlist = scratchlistSendRouting(
                values[4] as Boolean,
                schedulePending = (values[8] as PendingSchedule?) != null,
            ),
            isImportingShare = values[5] as Boolean,
            aborting = (values[6] as StopProgress).busy,
            outboxFull = values[7] as Boolean,
            caretPosition = (values[0] as ComposerInputValue).selectionEnd,
            input = values[0] as ComposerInputValue,
        )
    }.stateIn(scope, SharingStarted.Eagerly, ComposerUiState(text = "", isSending = false, canSteer = false, input = composerDraft.value))

    /**
     * The messages waiting for the agent, and where each is drawn (web
     * `useWaitingPlacement`): at most one in the thread, after the thread's own
     * messages — the first in line while the agent is free, and one it already
     * showed for as long as it waits — and the rest in the pending panel, with
     * the sends scheduled for later after them. The thread and the panel read
     * this one, so they never disagree about a row.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    internal val waiting: StateFlow<WaitingModel> = windowStore
        .filterNotNull()
        .flatMapLatest { store ->
            val steerAndQueue = combine(queueTicks, steerRequestKey) { _, steer -> steer }
            combine(store.state, queuedOpPending, sessionStateFlow(), parkedTick, steerAndQueue) { window, opPending, session, _, steer ->
                buildWaiting(window, opPending, session, steer)
            }
        }
        .stateIn(scope, SharingStarted.Eagerly, WaitingModel(inThread = null, inPanel = emptyList()))

    /**
     * Failed rows that are copies kept for an edit of a send the hub has not
     * answered for yet (web `sendIsAwaitingCancel`): the original may still go
     * out, so they offer no Retry and no Edit until it has — or the entry
     * expires.
     */
    val sendAwaitingCancel: StateFlow<Set<String>> = queueTicks
        .map { awaitingCopies() }
        .stateIn(scope, SharingStarted.Eagerly, emptySet())

    private fun awaitingCopies(): Set<String> {
        val ledger = abortedSends?.ledger ?: return emptySet()
        return ledger.list(sessionId)
            .filter { ledger.isUnsettled(sessionId, it.localId) }
            .mapNotNull { it.kept?.id }
            .toSet()
    }

    /** What waits in the pending panel, ordered like the web (immediate first, then scheduled). */
    val queuedRows: StateFlow<List<QueuedRowUi>> = waiting
        .map { it.inPanel }
        .stateIn(scope, SharingStarted.Eagerly, emptyList())

    /**
     * The session's repeat and queue tasks as the hub has them (web
     * `useSessionTasks`): what the pending panel shows of them and what it
     * can ask for. Null where this chat has no task store.
     */
    val sessionTaskList: StateFlow<SessionTasksState?> = sessionTasks?.state(sessionId) ?: MutableStateFlow(null)

    /** The sessions whose hub has no history route: the clock panel's History stays hidden there. */
    val taskHistoryBlind: StateFlow<Set<String>> = sessionTasks?.historyUnsupported ?: MutableStateFlow(emptySet())

    /**
     * The task history's invalidation word (web: `session-tasks-changed`
     * invalidates the `session-tasks` query prefix the history query lives
     * under, so React Query refetches it while the panel is open): each
     * session's generation, moved by every change of its tasks. The clock
     * panel's History hands its session's value to its load-while-shown, and
     * the runs are asked for again when it moves. Empty where this chat has
     * no task store.
     */
    val taskHistoryStale: StateFlow<Map<String, Long>> =
        sessionTasks?.historyStale ?: MutableStateFlow(emptyMap<String, Long>())

    /** Where the clock panel's History reads this session's runs; null where this chat has no task store. */
    fun taskHistorySource(): TaskHistorySource? = sessionTasks?.let { store -> TaskHistorySource { store.history(sessionId) } }

    // The session's tasks (web `SessionTaskRow`): a change is asked of the store, which shows it
    // at once and puts it back if the hub refuses it; what came of it is said as the web's toasts.

    /** Pauses or resumes a task. */
    fun setTaskPaused(taskId: String, paused: Boolean) {
        val tasks = sessionTasks ?: return
        scope.launch {
            tasks.setPaused(sessionId, taskId, paused)
                // A pause tries to pull a waiting prompt back and may take a few seconds: with the
                // prompt still pending it stays queued and will be sent, which is said (web `pausedPromptKept`).
                .onSuccess { task -> if (paused && task.pending) notice(ChatNotice.TaskPausedPromptKept) }
                .onFailure { error -> taskRefused(if (paused) ChatNotice.TaskChange.PAUSE else ChatNotice.TaskChange.RESUME, error) }
        }
    }

    /** Sends the task's next prompt now. */
    fun runTaskNow(taskId: String) {
        val tasks = sessionTasks ?: return
        scope.launch {
            tasks.runNow(sessionId, taskId).onFailure { error -> taskRefused(ChatNotice.TaskChange.RUN_NOW, error) }
        }
    }

    /** Deletes a task; what became of a prompt it had out is said, every time (web `confirmDelete`). */
    fun deleteTask(taskId: String) {
        val tasks = sessionTasks ?: return
        scope.launch {
            tasks.delete(sessionId, taskId)
                .onSuccess { answer -> notice(ChatNotice.TaskDeleted(answer.prompt)) }
                .onFailure { error -> taskRefused(ChatNotice.TaskChange.DELETE, error) }
        }
    }

    /** The list could not be read: it is asked for again (web the Retry button). */
    fun retryTaskList() {
        sessionTasks?.refresh(sessionId)
    }

    /**
     * Makes a task (web `createTask`). The composer's text that became it is
     * cleared once the task exists — only while the composer still holds it.
     * The form is answered with null, or with what the hub said; the answer is
     * given on the main thread, and still comes when the form is gone by then.
     */
    fun createTask(request: CreateSessionTaskRequest, madeFromComposer: String?, onDone: (Throwable?) -> Unit) {
        val tasks = sessionTasks
        if (tasks == null) {
            onDone(null)
            return
        }
        scope.launch {
            val error = tasks.create(sessionId, request).exceptionOrNull()
            if (error == null && madeFromComposer != null && composerDraft.value.text == madeFromComposer) setComposerText("")
            withContext(Dispatchers.Main.immediate) { onDone(error) }
        }
    }

    /** Sends a change to a task (web `updateTask`); the form is answered with null, or with what the hub said. */
    fun saveTask(taskId: String, request: UpdateSessionTaskRequest, onDone: (Throwable?) -> Unit) {
        val tasks = sessionTasks
        if (tasks == null) {
            onDone(null)
            return
        }
        scope.launch {
            val error = tasks.update(sessionId, taskId, request).exceptionOrNull()
            withContext(Dispatchers.Main.immediate) { onDone(error) }
        }
    }

    /**
     * The hub refused a change to a task (web `taskRequestErrorMessage`). A
     * 404 means the task is gone, which its row shows by leaving: nothing is
     * said (web `isSessionTaskGone`). Where the web has its own sentence for
     * the hub's code, that is the toast; any other client error is said with
     * the hub's own sentence under the web's.
     */
    private fun taskRefused(change: ChatNotice.TaskChange, error: Throwable) {
        val refused = error as? ApiError ?: return notice(ChatNotice.TaskChangeFailed(change))
        if (refused.status == 404) return
        val refusal = when (refused.code) {
            "too_many_tasks" -> ChatNotice.TaskRefusal.TooManyActive(SessionTaskLimits.MAX_ACTIVE_PER_SESSION)
            "wrong_task_kind" -> ChatNotice.TaskRefusal.WrongKind
            "invalid_max_runs" -> ChatNotice.TaskRefusal.InvalidMaxRuns
            "prompt_pending" -> ChatNotice.TaskRefusal.PromptPending
            else -> null
        }
        val said = if (refusal == null && refused.status in 400..499) hubSentence(refused.body) else null
        notice(ChatNotice.TaskChangeFailed(change, refusal, said))
    }

    /** The hub's own sentence of an error body (`{error: string, code?}`), when it gave one. */
    private fun hubSentence(body: String?): String? =
        runCatching { HapiJson.parseToJsonElement(body.orEmpty()).objOrNull?.get("error").stringOrNull }.getOrNull()?.takeIf { it.isNotBlank() }

    /** Where the waiting rows are drawn, and which have been (web `placeWaitingMessages`). */
    private val waitingPlacement = WaitingPlacement()

    /** Which waiting rows are parked: the agent is free and has not taken them (web `lib/parked-messages.ts`). */
    private val parked = ParkedTracker(now)

    /** Counted whenever a row's wait is up, so the rows are read again with it parked. */
    private val parkedTick = MutableStateFlow(0L)

    init {
        scope.launch { parkWhatTheAgentLeaves() }
        // The tasks are read when the chat opens (web: the panel's query is enabled with the page).
        sessionTasks?.refresh(sessionId)
        // The machine announced a newer agy listing (web `applyAgyCatalogAnnouncement`): the sheet that is
        // showing that machine's catalog reads it again — the rows change, the pick does not.
        agyCatalogs?.let { announcements ->
            scope.launch { announcements.refreshes.collect(::applyAgyCatalogRefresh) }
        }
        scope.launch { askForTheCodexModelsWhenTheSessionMayListThem() }
        // A file added, taken away or moved is a touch of the composer.
        scope.launch {
            var first = true
            attachments.items.map { it.map(ComposerAttachmentUi::id) }.distinctUntilChanged().collect {
                if (!first) composerTouches.incrementAndGet()
                first = false
            }
        }
    }

    /**
     * Whether the session may list the models of Codex: it is a Codex session
     * that is running, and not from the user's own terminal alone (web
     * `useCodexModels`'s `enabled`, `SessionChat.tsx`).
     */
    private fun mayListCodexModels(detail: Session): Boolean =
        detail.metadata?.flavor == "codex" && detail.active && !terminalControlled(detail)

    /** When the models were last asked for, on the clock [now] reads; before time was, so that the first time asks. */
    private var codexModelsAskedAt = Long.MIN_VALUE / 2

    /**
     * The models of a Codex session are asked for as soon as the session may
     * list them, not when the settings sheet opens (web `useCodexModels`: the
     * query runs while `enabled`, which is as soon as a running Codex session
     * is shown): so a failure is said over the composer from the start. Once
     * each time the session comes to may, unless asked less than 30 seconds
     * before (the web's `staleTime`); a failed listing is not asked for again
     * on every word the hub says of the session (the sheet's opening still
     * asks); one that succeeded is kept.
     */
    private suspend fun askForTheCodexModelsWhenTheSessionMayListThem() {
        sessionStore.sessionDetail(sessionId)
            .map { it?.takeIf(::mayListCodexModels) }
            .distinctUntilChangedBy { it != null }
            .collect { session ->
                val at = now()
                if (session != null && at - codexModelsAskedAt >= CODEX_MODELS_STALE_MS) {
                    codexModelsAskedAt = at
                    loadModelOptions()
                }
            }
    }

    /**
     * Whether at least one SSE pipe for this conversation is connected and has
     * completed its handshake (web `useStreamsTrusted`): gates [ParkedTracker]
     * so REST snapshots arriving before SSE reconnect never misclassify
     * in-flight messages as parked, and wakes owed stop resends on recovery.
     */
    private val sseStreamsConnected: Flow<Boolean> = combine(
        sseEngine.connectionState(subscriptionKey),
        sseEngine.connectionState(SseSubscriptionKey.Global),
    ) { sessionConn, globalConn ->
        sessionConn.phase == ConnectionState.Phase.Connected ||
            globalConn.phase == ConnectionState.Phase.Connected
    }.distinctUntilChanged()

    /**
     * Judged once the rows are placed, never while they are read (web
     * `useWaitingPlacement`'s effects): a row seen waiting with the agent free
     * is parked once its time is up, and the rows are read again with it so.
     * Gated on [sseStreamsConnected] (unless busy, offline, or stopped) so
     * REST-before-SSE recovery never falsely parks an in-flight message.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun parkWhatTheAgentLeaves() {
        windowStore.filterNotNull().flatMapLatest { store ->
            combine(
                store.state,
                queuedOpPending,
                sessionStateFlow(),
                queueTicks,
                sseStreamsConnected,
                stopFlow.progress.map { it.parkedAtOnce }.distinctUntilChanged(),
            ) { values ->
                @Suppress("UNCHECKED_CAST")
                ParkedJudgeInput(
                    window = values[0] as MessageWindowState,
                    opPending = values[1] as Boolean,
                    session = values[2] as SessionLiveState,
                    sseConnected = values[4] as Boolean,
                    stopLeftWaiting = values[5] as Boolean,
                )
            }
        }.collectLatest { input ->
            // Read without the flags, so that judging never reads what it is about to change.
            val keys = buildQueuedRows(input.window, input.opPending, input.session, parked = null)
                .filter { it.canBeParked }
                .map { it.waitingKey }
            val judgeAllowed = shouldJudgeParked(
                agentBusy = input.session.thinking,
                sessionOffline = !input.session.active,
                stopped = input.stopLeftWaiting,
                sseConnected = input.sseConnected,
            )
            parked.judge(keys, input.session.thinking, judgeAllowed = judgeAllowed)
            while (true) {
                val dueAt = parked.nextDueAt(judgeAllowed = judgeAllowed) ?: break
                delay((dueAt - now()).coerceAtLeast(0L))
                parked.markDue()
                parkedTick.value++
                // A clock that did not move past the time leaves the rest for the next change.
                if (parked.nextDueAt(judgeAllowed = judgeAllowed) == dueAt) break
            }
        }
    }

    private data class ParkedJudgeInput(
        val window: MessageWindowState,
        val opPending: Boolean,
        val session: SessionLiveState,
        val sseConnected: Boolean,
        val stopLeftWaiting: Boolean,
    )

    // ------------------------------------------------------------- the stop --

    /**
     * The turn the Stop button is for is still on (web `running`): the hub's
     * word on the session, or a child agent still at work among its blocks.
     */
    private val turnIsOn = combine(sessionStateFlow(), uiState) { session, state ->
        session.thinking || hasAbortableAgentRun(state.blocks)
    }.stateIn(uiScope, SharingStarted.Eagerly, false)

    /** How many waiting rows are parked: sent, and the agent has not taken them (web `parked.rows`). */
    private fun parkedCount(model: WaitingModel): Int =
        (model.inPanel + listOfNotNull(model.inThread?.row)).count { it.parked }

    /** Where the stop stands, whether or not its notice is up. */
    internal val stopProgress: StateFlow<StopProgress> = stopFlow.progress

    /** The notice of the stop that is up, for the screen to put into words ([stopNoticeFor]); null when none is. */
    internal val stopNotice: StateFlow<StopNoticeFacts?> = combine(stopFlow.progress, waiting) { progress, model ->
        progress.notice(parkedCount(model))
    }.stateIn(uiScope, SharingStarted.Eagerly, null)

    init {
        // What the hub says of the session is what the notice goes by.
        uiScope.launch { turnIsOn.collect { stopFlow.running.value = it } }
        // The idle epoch's input (web `agentIdleEpochRef`, fed on every
        // render there): every thinking word this screen sees moves it when
        // the agent goes idle — the word a send's "queued" verdict is read
        // against at the hub's answer.
        uiScope.launch {
            sessionStateFlow()
                .map { it.thinking }
                .distinctUntilChanged()
                .collect { thinking -> noteSessionThinking(thinking) }
        }
        uiScope.launch {
            // A notice that asks nothing stays its time and is closed (the web toast's own
            // timer), and the time starts again whenever the notice is replaced.
            var timer: Job? = null
            stopNotice.collect { facts ->
                timer?.cancel()
                val linger = facts?.let(::stopNoticeLingerMs) ?: return@collect
                timer = launch { delay(linger); stopFlow.dismiss() }
            }
        }
        uiScope.launch {
            // The session's last stop left rows waiting, or it did not: from then on they are
            // parked at once (web `noteStopped`).
            stopFlow.progress.map { it.parkedAtOnce }.distinctUntilChanged().collect { leftWaiting ->
                parked.noteStopped(leftWaiting)
                parkedTick.value++
            }
        }
        uiScope.launch {
            // When an SSE stream recovers after a line drop, re-send an owed stop abort.
            sseStreamsConnected.collect { connected ->
                if (connected) stopFlow.onConnectionRecovered(afterStream = true)
            }
        }
        uiScope.launch { healStalledEchoes() }
        uiScope.launch { healEchoedOutboxRows() }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun healStalledEchoes() {
        // Heal any watchdog-cancelled send whose stored server echo arrives late via SSE.
        windowStore.filterNotNull().flatMapLatest { store ->
            store.state.map { state -> store to state.messages }
        }.collect { (store, messages) ->
            if (stalledLocalIds.isEmpty()) return@collect
            for (row in messages) {
                val lid = row.localId ?: continue
                if (lid in stalledLocalIds && !row.isOptimistic) {
                    stalledLocalIds.remove(lid)
                    if (row.status == MessageStatus.Failed) {
                        store.updateStatus(lid, acceptedStatus(lid))
                    }
                    // The request had reached the hub after all: the send is not this device's
                    // to carry any more (web `rightRow`'s forget).
                    sendOutbox?.forget(sessionId, lid)
                }
            }
        }
    }

    /**
     * The hub's echo of a row this device had marked failed (web `rightEchoedFailedRows`,
     * subscribed to every window change): its request did reach the hub after all, whenever
     * the echo lands — over SSE, or in a tail-sync that raced the chat's open, which the
     * one-shot recovery pass never saw. The row is set right, the failure is forgotten, and
     * the outbox lets go of it, or the entry would squat on the outbox's room and come back
     * after a restart as a failed row of a message the hub has.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun healEchoedOutboxRows() {
        val outbox = sendOutbox ?: return
        outbox.whenLoaded()
        windowStore.filterNotNull().flatMapLatest { store ->
            store.state.map { state -> store to state.messages }
        }.collect { (store, messages) ->
            for (send in outbox.list(sessionId)) {
                val failedReason = send.failed ?: continue
                val localId = send.input.localId
                val row = messages.firstOrNull { it.localId == localId } ?: continue
                if (row.id != localId || row.invokedAtOrNull != null) {
                    if (row.status == MessageStatus.Failed) {
                        store.updateStatus(localId, acceptedStatus(localId))
                    }
                    outbox.forget(sessionId, localId)
                    if (failedReason.isNotBlank()) {
                        sendFailuresState.value = sendFailuresState.value - localId
                    }
                }
            }
        }
    }

    /**
     * Send-failure reopen card above the composer: visible only while the last
     * send failed inactive and the session is still inactive (web
     * `router.tsx` gating); a hub reopen flipping `active` hides it on its own.
     */
    val reopenCard: StateFlow<SendFailureReopenCard> = combine(
        sendReopenFailure,
        sessionStore.sessionDetail(sessionId),
        reopenPendingState,
    ) { failedInactive, detail, pending ->
        SendFailureReopenCardLogic.derive(
            lastSendFailedInactive = failedInactive,
            sessionActive = detail?.active == true,
            reopenPending = pending,
        )
    }.stateIn(scope, SharingStarted.Eagerly, SendFailureReopenCard(visible = false, reopenPending = false))

    /** Plan availability updates independently of the transcript pipeline. */
    val codexPlanActions: StateFlow<CodexPlanActions> = combine(
        sessionStore.sessionDetail(sessionId), codexPlanOperations, wire, configOpPending,
    ) { detail, operations, sent, configuring ->
        buildCodexPlanActions(detail, operations, sent != null || configuring)
    }.stateIn(scope, SharingStarted.Eagerly, CodexPlanActions())

    /**
     * Web `canEditCatalog`: ticking models is the hub owner's — the signed-in
     * namespace is the hub's own (`default`) — and only that account gets the
     * way from a session's model rows into the catalog. Asked of
     * [catalogEditor] once the first Claude or DSH list is in hand; false
     * without one (tests, previews), and until it answers.
     */
    private val mutableCanEditCatalog = MutableStateFlow(false)

    /** Session config sheet model. */
    val config: StateFlow<SessionConfigUi> = combine(
        sessionStore.sessionDetail(sessionId),
        summaryFlow(),
        catalogs,
        combine(configOpPending, switchRemoteProgress, mutableCanEditCatalog) { pending, progress, canEdit ->
            ConfigSideState(pending, progress, canEdit)
        },
    ) { detail, summary, catalogs, side ->
        buildConfigUi(detail, summary, catalogs, switchRemote = side.progress, canEditCatalog = side.canEditCatalog)
    }.stateIn(scope, SharingStarted.Eagerly, buildConfigUi(null, null, ConfigCatalogs()))

    private data class ConfigSideState(val pending: Boolean, val progress: SwitchRemoteProgress, val canEditCatalog: Boolean)

    // ------------------------------------------------- conversation history --

    /** Confirm dialog target; null = no dialog (legacy 404 fallback). */
    private val historyDialog = MutableStateFlow<PendingHistoryAction?>(null)

    /** Hub fork-preview answer; null when closed, loading initially, or legacy-only. */
    private val historyPreview = MutableStateFlow<ForkPreviewUiState?>(null)

    /** True while `POST /fork-preview` is in flight. */
    private val historyPreviewLoading = MutableStateFlow(false)

    /** True after 409 `boundary_moved` refreshed the preview in place. */
    private val historyPreviewStale = MutableStateFlow(false)

    /** Non-404 preview failure dialog state. */
    private val historyPreviewError = MutableStateFlow<ForkPreviewErrorUi?>(null)

    /** A fork/rewind RPC is in flight (locks the menus + dialog buttons). */
    private val historyActionPending = MutableStateFlow(false)

    /** Rewind fallback ("fork here") dialog: the boundary local id, or null. */
    private val rewindFallbackLocalId = MutableStateFlow<String?>(null)

    /**
     * The boundary local id whose fork-preview flow is the rewind's "fork here"
     * fallback (web `SessionChat.onRewindForkFallback` re-enters `openFork`).
     * The preview and its confirm are the fallback's, so a hub that refuses the
     * token-ed fork with the same 409 the fallback answers is forked without a
     * token once instead of reopening the fallback dialog (a loop).
     */
    private val fallbackForkTarget = MutableStateFlow<String?>(null)

    /** What the hub said of a fork or a rewind it refused, for the dialog that asked. */
    private val historyRefusal = MutableStateFlow<DialogRefusal?>(null)

    /**
     * The DSH historical-fork view is open for this session: DSH flavor +
     * native dsh id + the session's own machine online with the
     * `dsh-historical-fork-v1` capability, and not suppressed by a 404. Old
     * wrappers persist no conversationHistory capability or points, so this
     * is derived live — never written back to session metadata.
     */
    val dshHistoricalFork: StateFlow<Boolean> = combine(
        sessionStore.sessionDetail(sessionId),
        machineStore.machines,
        dshHistoricalForkSuppressed,
    ) { detail, machines, suppressed ->
        !suppressed && isDshHistoricalForkMachine(detail, machines)
    }.stateIn(scope, SharingStarted.Eagerly, false)

    /** Web `isDshHistoricalForkMachine`: same-machine online capability check. */
    private fun isDshHistoricalForkMachine(detail: Session?, machines: List<Machine>): Boolean {
        val metadata = detail?.metadata ?: return false
        if (metadata.flavor != "dsh" || metadata.dshSessionId.isNullOrEmpty() || metadata.machineId.isNullOrEmpty()) {
            return false
        }
        // The store keeps only online machines; the capability flag must be
        // advertised by this session's own machine (older runners stay off).
        val machine = machines.firstOrNull { it.id == metadata.machineId } ?: return false
        return machine.active
            && machine.metadata?.capabilities?.contains(RunnerSkew.CAPABILITY_DSH_HISTORICAL_FORK) == true
    }

    private val historyPreviewSeq = AtomicLong(0L)
    private var pendingPreviewRequest: Pair<HistoryIntent, String?>? = null
    private var lastFailedPreviewRequest: Pair<HistoryIntent, String?>? = null
    private var historyThinkingObserver: Job? = null
    private var lastObservedThinking: Boolean? = null

    /**
     * Dialog-state projection for the chat screen: the fork-preview flow,
     * legacy confirm dialog, in-flight flags, rewind fallback dialog, and
     * refusals. Deliberately outside the 100 ms-sampled transcript pipeline —
     * dialog transitions must be immediate.
     */
    val conversationHistory: StateFlow<ConversationHistoryUi> = combine(
        combine(historyDialog, historyPreview, historyPreviewLoading, historyPreviewStale, historyPreviewError) {
                dialog, preview, loading, stale, error ->
            HistoryPreviewSnapshot(dialog, preview, loading, stale, error)
        },
        combine(historyActionPending, rewindFallbackLocalId, historyRefusal, mutableHistoryPaging) {
                pending, fallback, refusal, paging ->
            HistoryConfirmSnapshot(pending, fallback, refusal, paging.phase != ChatHistoryPagingState.Phase.Exhausted)
        },
        dshHistoricalFork,
    ) { prev, conf, dshHistorical ->
        ConversationHistoryUi(
            dialog = prev.dialog,
            preview = prev.preview,
            previewLoading = prev.loading,
            previewStale = prev.stale,
            previewError = prev.error,
            hasMoreMessages = conf.hasMore,
            opPending = conf.pending,
            refusal = conf.refusal,
            rewindFallbackLocalId = conf.fallback,
            dshHistorical = dshHistorical,
        )
    }.stateIn(scope, SharingStarted.Eagerly, ConversationHistoryUi())

    /**
     * Slash-command dropdown rows (B-M3ce): non-empty only while the composer
     * detects a slash word at the collapsed mirror caret. Sources: the session's `metadata.slashCommands`
     * names merged with the `GET /slash-commands` RPC list (fetched lazily on
     * the first `/`), RPC entries winning dedupe.
     */
    val slashSuggestions: StateFlow<List<SlashCommand>> = combine(
        composerDraft,
        slashFetch,
        sessionStore.sessionDetail(sessionId),
    ) { draft, fetch, detail ->
        val query = composerQuery(draft, '/') ?: return@combine emptyList()
        val fetched = (fetch as? SlashFetch.Loaded)?.commands
        SlashCommands.filter(SlashCommands.merge(detail?.metadata?.slashCommands, fetched), query)
    }.stateIn(scope, SharingStarted.Eagerly, emptyList())

    /**
     * Skills dropdown rows (web `getSkillSuggestions`): non-empty only at an active `$token`.
     * Source: `GET /skills` (fetched lazily on the first `$`), ranked with the recency timestamps
     * when a [RecentSkills] store is wired.
     */
    val skillSuggestions: StateFlow<List<SkillSummary>> = combine(
        composerDraft,
        skillFetch,
        recentSkills?.timestamps ?: flowOf(emptyMap()),
    ) { draft, fetch, recent ->
        val query = composerQuery(draft, '$') ?: return@combine emptyList()
        val skills = (fetch as? SkillFetch.Loaded)?.skills ?: return@combine emptyList()
        SkillSuggestions.filter(skills, query, recent)
    }.stateIn(scope, SharingStarted.Eagerly, emptyList())

    /**
     * Mention dropdown rows (B-M16a): non-empty only while the composer tail
     * is an active `@word` (web `findActiveWord` rules — see [Mentions]).
     * Sources merge like the web (`[...sessionHits, ...fileHits]`):
     * Mention dropdown rows (B-M16a): non-empty only while the composer caret
     * sits in an active `@word` (web `findActiveWord` rules — see [Mentions];
     * a selected range suppresses detection). Sources merge like the web
     * (`[...sessionHits, ...fileHits]`):
     * - Sessions from the cached list (`matchSessionsForMention`: content
     *   filter + score, current session excluded, limit 20) — pure client.
     * - Files via `GET /api/sessions/:id/files` (limit 50) — codex/copilot
     *   flavors only; RPC failure is silently an empty file leg (web parity).
     * Each query change restarts the file leg (flatMapLatest = the web's
     * generation guard); the file leg emits an empty batch BEFORE awaiting
     * the RPC, so the new query's session hits publish immediately and the
     * previous query's rows never linger through the request (the web hides
     * suggestions the moment the input no longer matches).
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    val mentionSuggestions: StateFlow<List<MentionSuggestion>> = composerDraft
        .map { composerQuery(it, '@') }
        .distinctUntilChanged()
        .flatMapLatest { query ->
            if (query == null) {
                flowOf(emptyList())
            } else {
                val sessionFlow = combine(
                    sessionStore.sessions,
                    // The folding action row follows the operator's fold hot (web's
                    // `hapi-mention-inactive-collapsed` hook): folding it while the
                    // dropdown is open takes effect on the next emission.
                    mentionPrefs?.inactiveCollapsed ?: flowOf(false),
                ) { sessions, inactiveCollapsed ->
                    Mentions.buildSessionMentionSuggestions(
                        sessions = sessions,
                        query = query,
                        excludeId = sessionId,
                        inactiveCollapsed = inactiveCollapsed,
                    )
                }.distinctUntilChanged()
                val fileFlow = sessionStore.sessionDetail(sessionId)
                    .map { detail -> detail?.metadata?.flavor }
                    .distinctUntilChanged()
                    .flatMapLatest { flavor ->
                        if (flavor == null || flavor !in Mentions.FILE_MENTION_FLAVORS) {
                            flowOf(emptyList())
                        } else {
                            flow {
                                // Invalidate the previous query's rows right away
                                // (review fix): `combine` can publish this query's
                                // session hits while the file RPC is in flight.
                                emit(emptyList())
                                val files = try {
                                    val response = api.searchSessionFiles(sessionId, query, Mentions.FILE_SEARCH_LIMIT)
                                    if (response.success) response.files.orEmpty() else emptyList()
                                } catch (cancellation: CancellationException) {
                                    throw cancellation
                                } catch (_: Exception) {
                                    emptyList()
                                }
                                emit(files.map { Mentions.fileSuggestion(flavor, it) })
                            }
                        }
                    }
                combine(sessionFlow, fileFlow) { sessionHits, fileHits -> sessionHits + fileHits }
            }
        }
        .stateIn(scope, SharingStarted.Eagerly, emptyList())

    /**
     * The mention fold as this composer last saw it (web `useMentionInactiveCollapsed`'s
     * state): [toggleMentionInactiveCollapsed] flips this, the list itself
     * reads the store's flow (so another composer's fold lands here too).
     */
    private val mentionFold = MutableStateFlow(false)

    init {
        mentionPrefs?.let { prefs -> scope.launch { prefs.inactiveCollapsed.collect { mentionFold.value = it } } }
    }

    /**
     * Entry count feeding the session-delete dialog's scratchlist warning
     * (web `useScratchlistCount`); stays 0 without a wired store. Counts every
     * entry — attachment-only rows included. The store refetches on [start]
     * (open) and on the `scratchlistUpdatedAt` SSE trigger.
     */
    val scratchlistCount: StateFlow<Int> =
        (scratchlist?.state(sessionId)?.map { it.entries.size } ?: flowOf(0))
            .stateIn(scope, SharingStarted.Eagerly, 0)

    /** Whether a scratchlist store is wired — gates the badge and park affordances. */
    val scratchlistEnabled: Boolean = scratchlist != null

    /** Single-flight guard for the park pipeline (web `parkPending`). */
    private val parkPending = AtomicBoolean(false)

    /**
     * On-demand full message fetch (`R3-12`): when a collapsible card (tool,
     * reasoning, plan, event) expands or opens its inspector, loads every
     * truncated backing window message in place. Safe no-op when the block has
     * no truncated rows or the hub does not support single-message fetch.
     */
    fun ensureFullMessageForBlock(blockId: String) {
        if (blockId.isBlank()) return
        val index = truncatedMessageIdsByBlockKey
        val messageIds = index[blockId]
            ?: index[blockId.substringBefore(':')]
            ?: return
        messageIds.forEach(::loadFullMessage)
    }

    /**
     * Web `useExpandTruncatedMessages`' `loadingFullContent`: the row this block
     * came from is still the truncated copy the page carries, so the block's
     * own page is reading the rest of it. True only while that is so — the
     * fetch clears the truncation, and the next pass says no.
     */
    fun blockTextPendingFull(blockId: String): Boolean {
        if (blockId.isBlank()) return false
        val index = truncatedMessageIdsByBlockKey
        return index[blockId] != null || index[blockId.substringBefore(':')] != null
    }

    /** Directly fetch and replace one truncated message by id (`R3-12`). */
    fun loadFullMessage(messageId: String) {
        if (messageId.isBlank()) return
        val store = windowStore.value ?: return
        scope.launch(workerContext) {
            runCatching { store.loadFullMessage(messageId) }
        }
    }

    /** Chat-upload seams for scratchlist promote staging (see [ScratchlistPromoter]). */
    private val queueStagingUploader = ScratchlistPromoter.ChatUploader { id, filename, bytes, mimeType ->
        try {
            val response = if (bytes.size > app.hapi.data.api.HapiApi.CHUNKED_UPLOAD_THRESHOLD_BYTES) {
                api.uploadFileBytes(id, filename, bytes, mimeType)
            } else {
                api.uploadFile(id, filename, chatUploadBase64(bytes), mimeType)
            }
            if (response.success) response.path else null
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            null
        }
    }
    private val queueStagingDeleter = ScratchlistPromoter.ChatUploadDeleter { id, path ->
        try {
            api.deleteUpload(id, path)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // Best-effort by contract.
        }
    }

    // ---------------------------------------------------------- open target --

    /**
     * Web `setMessageWindowTargetLock`: while one searched row is being opened
     * the window belongs to that jump. No activation trim, no tail sync, no
     * gap-recovery replacement and no tail retry may land on it — any of them
     * would swap the rows the reader jumped to for the session's tail before
     * the targeted context has rendered.
     *
     * The lock names the row it is held for ([targetLockMessageId]) so a
     * superseded jump's exit cannot release the newer one's window, and it is
     * released on every way out of a locate: consumed ([consumeLocateTarget]),
     * missing, failed, dismissed ([dismissInSessionMatches]), left for the
     * latest ([jumpToLatest]), the screen going away ([stop]) — and by a
     * watchdog when a jump never settles ([LOCATE_TARGET_LOCK_TIMEOUT_MS]).
     */
    private fun lockWindowForTarget(messageId: String?, version: Int) {
        val store = windowStore.value ?: return
        if (targetLockVersion == version) return
        targetLockVersion = version
        targetLockMessageId = messageId
        store.setTargetLock(true, locatedMessageId = messageId)
        locateLockJob?.cancel()
        locateLockJob = uiScope.launch {
            delay(LOCATE_TARGET_LOCK_TIMEOUT_MS)
            // A jump that never settled must not keep the window for the rest
            // of the visit; a newer jump's lock is not this watchdog's to drop.
            if (targetLockVersion != version) return@launch
            releaseWindowTargetLock(version)
        }
    }

    /**
     * Lets background syncs have the window again. [version] names the jump
     * whose exit this is: one that no longer holds the lock (a superseded
     * jump's late callback) leaves the newer one in force.
     */
    private fun releaseWindowTargetLock(version: Int? = null) {
        val held = targetLockVersion ?: return
        if (version != null && version != held) return
        val messageId = targetLockMessageId
        targetLockVersion = null
        targetLockMessageId = null
        locateLockJob?.cancel()
        locateLockJob = null
        windowStore.value?.setTargetLock(false, locatedMessageId = messageId)
    }

    /** The ledger can also point back into the chat already on screen. */
    @MainThread
    internal fun openLocateTarget(target: ChatOpenTarget) {
        val normalized = target.normalized() ?: return
        locateTarget.value?.let { markInitialTargetConsumed(it.version) }
        val version = ++locationVersion
        mutableLocateTarget.value = LocateTarget.Pending(normalized, version)
        // The window belongs to this jump from the moment it is asked for: a
        // superseded lock is re-taken for the new row (the id guard makes the
        // older jump's late release a no-op).
        lockWindowForTarget(normalized.messageId, version)
        activateInSessionMatches(normalized)
        if (started && openingDetailJob != null) windowStore.value?.let(::resolvePendingLocation)
    }

    /**
     * Takes the word a jump target carried into the match bar (web
     * `hasSearchTarget`): a search word activates (or re-aims) the
     * navigation, any other target — a pending question — replaces it.
     * State first, request second, both under [inSessionMatchLock]: the
     * collector's answer (a cache hit lands before this returns) can only
     * ever land after the reset it belongs to.
     */
    private fun activateInSessionMatches(target: ChatOpenTarget) {
        val query = target.messageQuery
        if (query == null) {
            clearInSessionMatches()
            return
        }
        val messageId = target.messageId
        synchronized(inSessionMatchLock) {
            val current = inSessionMatchRequests.value
            if (current?.query == query) {
                // Same word (an arrow's pick, or another hit of the same search):
                // the fetched matches stand, only the current row moves.
                val state = mutableInSessionMatches.value
                val index = state.matches.indexOfFirst { it.messageId == messageId }
                mutableInSessionMatches.value = state.copy(
                    currentMessageId = messageId ?: state.currentMessageId,
                    currentIndex = if (index >= 0) index else -1,
                )
                return
            }
            mutableInSessionMatches.value = InSessionMatches(
                query = query,
                currentMessageId = messageId,
                loading = true,
            )
            inSessionMatchRequests.value = InSessionMatchRequest(query, ++inSessionMatchGeneration)
        }
    }

    /** Clears the word — and cancels whatever it had in flight — without touching the locate target. */
    private fun clearInSessionMatches() {
        synchronized(inSessionMatchLock) {
            inSessionMatchRequests.value = null
            mutableInSessionMatches.value = InSessionMatches()
        }
    }

    /**
     * The match bar's ✕ (web `dismissSearchTarget` → `onSearchTargetDismissed`):
     * the word and its in-flight request go, and so does the highlight — the
     * route target is cleared like [jumpToLatest] clears it. Like a target
     * that finished without an anchor, the reader stays on retained history
     * (which keeps its explicit latest-reset affordance); with nothing
     * retained — the search was the only thing holding the reader off the
     * tail — it goes back to the latest instead of stranding an empty thread.
     */
    @MainThread
    internal fun dismissInSessionMatches() {
        clearInSessionMatches()
        val active = locateTarget.value
        val locating = if (active is LocateTarget.Pending || active is LocateTarget.Resolving) locateJob else null
        val hadAnchor = active?.messageAnchorId != null
        if (active != null) {
            markInitialTargetConsumed(active.version)
            mutableLocateTarget.value = null
        }
        locating?.cancel()
        // The jump is abandoned: nothing is waiting for its window any more.
        active?.let { releaseWindowTargetLock(it.version) }
        if (hadAnchor) resetReaderToLatestIfNothingRetained(locating)
    }

    /**
     * ↑/↓ on the match bar (web `navigateSearchMatch`): cycles
     * `(i ± 1) mod n` over the loaded matches — zero matches do nothing — and
     * re-opens the picked row as a locate target, so the existing
     * scroll/center/highlight pipeline runs for it. A single match still
     * re-centers: the re-opened target re-runs the location (web resets the
     * completed jump for exactly that).
     */
    @MainThread
    internal fun navigateInSessionMatch(direction: Int) {
        val state = mutableInSessionMatches.value
        val query = state.query ?: return
        val matches = state.matches
        if (matches.isEmpty()) return
        val current = state.currentIndex.takeIf { it >= 0 } ?: 0
        val next = (current + direction).mod(matches.size)
        val match = matches[next]
        mutableInSessionMatches.value = state.copy(currentIndex = next, currentMessageId = match.messageId)
        openLocateTarget(ChatOpenTarget(messageId = match.messageId, messageQuery = query))
    }

    /**
     * Serves the word from the shared 30 s TTL cache when it is warm,
     * otherwise asks the hub on the worker (web `useQuery` with `staleTime`
     * 30 s and `retry: false`). Runs inside [collectLatest]: a replaced or
     * cleared word cancels this, and whatever still comes back has to pass
     * the identity check in [landInSessionMatches] before it can land.
     */
    private suspend fun loadInSessionMatches(request: InSessionMatchRequest) {
        val cached = inSessionMatchCache.load(hubKey, sessionId, request.query, now())
        if (cached != null) {
            landInSessionMatches(request, cached, remember = false)
            return
        }
        val answer = try {
            Result.success(
                withContext(workerContext) {
                    api.searchSessionContentMatches(sessionId, request.query, IN_SESSION_MATCH_LIMIT)
                },
            )
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            Result.failure(error)
        }
        answer.onSuccess { response ->
            landInSessionMatches(request, response, remember = true)
        }
        // A failed word leaves the bar on its zero-match state (`retry:
        // false`); nothing is said of it, as on the web.
        answer.onFailure { failInSessionMatches(request) }
    }

    /**
     * Atomically lands an answer for [request]: one lock re-verifies the
     * request identity, optionally remembers the answer in the shared TTL
     * cache, and takes it into the model — so a reset, a dismissal, or a
     * newer word cannot interleave (an answer that comes back after the
     * navigation moved on is dropped here).
     */
    private fun landInSessionMatches(
        request: InSessionMatchRequest,
        response: SessionContentMatchesResponse,
        remember: Boolean,
    ) {
        synchronized(inSessionMatchLock) {
            if (inSessionMatchRequests.value != request) return
            if (remember) {
                inSessionMatchCache.store(hubKey, sessionId, request.query, response, now())
            }
            val state = mutableInSessionMatches.value
            val index = response.matches.indexOfFirst { it.messageId == state.currentMessageId }
            mutableInSessionMatches.value = state.copy(
                matches = response.matches,
                total = response.total,
                currentIndex = if (index >= 0) index else -1,
                loading = false,
            )
        }
    }

    /** A failed ask, landed the same atomically-guarded way as an answer. */
    private fun failInSessionMatches(request: InSessionMatchRequest) {
        synchronized(inSessionMatchLock) {
            if (inSessionMatchRequests.value != request) return
            mutableInSessionMatches.value = mutableInSessionMatches.value.copy(loading = false)
        }
    }

    @MainThread
    internal fun retryLocateTarget(version: Int) {
        val failure = locateTarget.value as? LocateTarget.Failed ?: return
        if (failure.version == version) openLocateTarget(failure.target)
    }

    private sealed interface MessageLocationResult {
        /** The row's block, with the jump's search word and its first hit when it carried one. */
        data class Found(val blockId: String, val search: SearchMatchTarget? = null) : MessageLocationResult
        data object Missing : MessageLocationResult
        data object RetryExhausted : MessageLocationResult
    }

    private fun resolvePendingLocation(store: MessageWindowStore) {
        val pending = locateTarget.value as? LocateTarget.Pending ?: return
        val previous = locateJob
        previous?.cancel()
        locateJob = uiScope.launch {
            previous?.join()
            if (locateTarget.value != pending) return@launch
            val version = pending.version
            val requestId = pending.target.pendingRequestId
            val directTarget = pending.target.messageId?.takeIf { requestId == null }
                ?.let { LocateTarget.Destination.Message(it, query = pending.target.messageQuery) }
            mutableLocateTarget.value = LocateTarget.Resolving(version, directTarget)
            if (requestId != null) openingDetailJob?.join()
            val request = requestId?.let { currentDetail()?.agentState?.requests?.get(it) }
            if (requestId != null && request != null && isAsyncRequestUserInput(request.tool, request.arguments)) {
                mutableLocateTarget.value = LocateTarget.Resolving(version, LocateTarget.Destination.AsyncQuestion(requestId), requestId)
                // If a link carried both targets, a live question wins and the
                // ordinary transcript still needs its deferred first tail.
                if (deferredInitialTailSync) resetReaderToLatest()
                awaitRequestConsumption(version, requestId)
                return@launch
            }
            val liveRequestId = requestId.takeIf { request != null }
            val messageId = liveRequestId?.let { "tool-call:${request?.toolCallId ?: it}" } ?: pending.target.messageId
            if (messageId == null) {
                finishMissingLocation(version, messageUnavailable = false)
                return@launch
            }
            // When opening from a permission, the initial tail can carry its tool card.
            // Let it settle before locking the history reader or asking for older context.
            openingTailJob?.join()
            jumpJob?.join()
            if (locateTarget.value?.version != version) return@launch
            if (!locationRequestIsLive(liveRequestId)) {
                finishMissingLocation(version, messageUnavailable = false)
                return@launch
            }

            // The row is named and the open's own tail has settled: the window
            // belongs to this jump from here (web `setMessageWindowTargetLock`),
            // so nothing reads it into the tail between this point and the
            // context load. A request-only target locks here too — earlier it
            // would fight the tail this path deliberately waits for, and the
            // web does not lock one of those either.
            lockWindowForTarget(messageId, version)
            val destination = LocateTarget.Destination.Message(messageId, query = pending.target.messageQuery)
            val resolving = LocateTarget.Resolving(version, destination, liveRequestId)
            mutableLocateTarget.value = resolving
            readerFollowsTail = false
            historyDemand = false
            cancelHistory()
            historyCancellation?.join()
            windowModeJob?.join()
            withContext(workerContext) { store.setViewMode(MessageViewMode.History) }
            val result = locateMessageWithRetries(store, resolving, messageId)
            if (locateTarget.value != resolving) return@launch
            if (!locationRequestIsLive(liveRequestId)) {
                finishMissingLocation(version, messageUnavailable = false)
                return@launch
            }
            when (result) {
                is MessageLocationResult.Found -> {
                    mutableLocateTarget.value = resolving.copy(
                        destination = destination.copy(blockId = result.blockId),
                        search = result.search,
                    )
                    if (liveRequestId != null) awaitRequestConsumption(version, liveRequestId)
                }
                MessageLocationResult.Missing -> finishMissingLocation(version, messageUnavailable = true)
                MessageLocationResult.RetryExhausted -> finishLocationWithoutAnchor(LocateTarget.Failed(version, pending.target))
            }
        }
    }

    private suspend fun locateMessageWithRetries(
        store: MessageWindowStore,
        resolving: LocateTarget.Resolving,
        messageId: String,
    ): MessageLocationResult {
        for (attempt in 0..CONTEXT_RETRY_DELAYS_MS.size) {
            if (locateTarget.value != resolving || !locationRequestIsLive(resolving.pendingRequestId)) {
                return MessageLocationResult.Missing
            }
            // A busy load or an SSE update may have supplied the row while we backed off.
            awaitLocationProjection(resolving.version, store.state.value)?.let { found ->
                return MessageLocationResult.Found(checkNotNull(found.blockId), found.search)
            }
            when (val outcome = withContext(workerContext) { store.loadMessageContext(messageId) }) {
                is MessageContextLoadResult.Loaded -> {
                    val applied = store.state.value
                    if (applied.historyVersion >= outcome.historyVersion) {
                        awaitLocationProjection(resolving.version, applied)?.let { found ->
                            return MessageLocationResult.Found(checkNotNull(found.blockId), found.search)
                        }
                        if (store.state.value.olderGeneration == applied.olderGeneration) return MessageLocationResult.Missing
                    }
                }
                MessageContextLoadResult.Unavailable -> return MessageLocationResult.Missing
                MessageContextLoadResult.Busy, MessageContextLoadResult.Stale, is MessageContextLoadResult.Failed -> Unit
            }
            if (!locationRequestIsLive(resolving.pendingRequestId)) return MessageLocationResult.Missing
            val backoff = CONTEXT_RETRY_DELAYS_MS.getOrNull(attempt) ?: break
            delay(backoff)
        }
        return MessageLocationResult.RetryExhausted
    }

    private fun locationRequestIsLive(requestId: String?): Boolean =
        requestId == null || currentDetail()?.agentState?.requests?.containsKey(requestId) == true

    private suspend fun awaitLocationProjection(version: Int, window: MessageWindowState): LocateProjection? =
        locateProjection.filterNotNull().first {
            it.version == version && (it.generation > window.olderGeneration ||
                (it.generation == window.olderGeneration && it.messagesVersion >= window.messagesVersion &&
                    it.historyVersion >= window.historyVersion))
        }.takeIf { it.blockId != null }

    /** A request can settle between the REST detail and the panel/card actually opening. */
    private suspend fun awaitRequestConsumption(version: Int, requestId: String) {
        val expired = combine(sessionStore.sessionDetail(sessionId), locateTarget) { detail, location ->
            when {
                location !is LocateTarget.Resolving || location.version != version -> false
                detail != null && detail.agentState?.requests?.containsKey(requestId) != true -> true
                else -> null
            }
        }.filterNotNull().first()
        if (expired) finishMissingLocation(version, messageUnavailable = false)
    }

    @MainThread
    internal fun consumeLocateTarget(version: Int) {
        val current = locateTarget.value?.takeIf { it.version == version } ?: return
        when (current) {
            is LocateTarget.Resolving -> {
                val blockId = when (val destination = current.destination) {
                    is LocateTarget.Destination.Message -> destination.blockId ?: return
                    is LocateTarget.Destination.AsyncQuestion -> null
                    null -> return
                }
                if (!locationRequestIsLive(current.pendingRequestId)) {
                    finishMissingLocation(version, messageUnavailable = false)
                    return
                }
                mutableLocateTarget.value = LocateTarget.Applied(version, blockId, current.search)
                markInitialTargetConsumed(version)
            }
            // The acknowledged-missing target ends the navigation with it.
            is LocateTarget.Missing -> {
                mutableLocateTarget.value = null
                clearInSessionMatches()
            }
            // Already applied (a second consume of the same jump): the
            // release below is the idempotent one it would have been.
            else -> Unit
        }
        // The reader is on the row (or the jump ended): background syncs may
        // have the window again (web `setMessageWindowTargetLock(…, false)` in
        // the effect's cleanup).
        releaseWindowTargetLock(version)
    }

    private fun finishMissingLocation(version: Int, messageUnavailable: Boolean) {
        // A target that proved missing ends the word's navigation too: the
        // jumped-to message is gone, so the bar has nothing to walk from.
        clearInSessionMatches()
        finishLocationWithoutAnchor(LocateTarget.Missing(version, messageUnavailable))
    }

    private fun finishLocationWithoutAnchor(outcome: LocateTarget) {
        val current = locateTarget.value as? LocateTarget.Resolving ?: return
        if (current.version != outcome.version) return
        mutableLocateTarget.value = outcome
        markInitialTargetConsumed(outcome.version)
        // Missing, unavailable or out of retries: the jump is over, so the
        // lock goes before the reader is sent back to the tail — a locked
        // window would refuse that sync.
        releaseWindowTargetLock(outcome.version)
        if (current.messageAnchorId == null) return
        resetReaderToLatestIfNothingRetained()
    }

    /**
     * Keep retained history available with its explicit latest-reset
     * affordance; an empty window has no transcript to jump from, so the
     * reader goes back to the latest instead of being stranded.
     */
    private fun resetReaderToLatestIfNothingRetained(waitForLocation: Job? = null) {
        val window = windowStore.value?.state?.value ?: return
        if (!window.requiresLatestReset || window.messages.none { !it.isQueuedForInvocation }) {
            resetReaderToLatest(waitForLocation)
        }
    }

    private fun markInitialTargetConsumed(version: Int) {
        if (version == initialLocationVersion) mutableInitialTargetConsumed.value = true
    }

    // ------------------------------------------------------------ lifecycle --

    /**
     * Session-visit telemetry (web `useSessionVisitTelemetry`): open on chat
     * start, close on stop, pause/resume on the process foreground edges —
     * with the hidden-timeout visit semantics carried by
     * [SessionVisitTracker].
     */
    private fun startVisitTelemetry(routeTarget: ChatOpenTarget?) {
        val sdk = telemetry ?: return
        if (visitTracker != null) return
        val tracker = SessionVisitTracker(
            sessionId = sessionId,
            emit = { event -> sdk.capture(visitKindOf(event), visitDataOf(event), sessionId = sessionId) },
            getSeenTail = { null },
        )
        visitTracker = tracker
        tracker.open(
            entry = if (routeTarget != null) "deep-link" else "list-click",
            navTargetMessageId = routeTarget?.messageId,
        )
        visitForegroundJob = scope.launch {
            lifecycleForeground.collect { foreground -> visitTracker?.onVisibleChange(foreground) }
        }
    }

    private fun stopVisitTelemetry() {
        visitForegroundJob?.cancel()
        visitForegroundJob = null
        visitTracker?.close(exit = "navigate-away")
        visitTracker = null
    }

    private var visitTracker: SessionVisitTracker? = null
    private var visitForegroundJob: Job? = null

    private fun visitKindOf(event: SessionVisitTracker.VisitEvent): String = when (event) {
        is SessionVisitTracker.VisitEvent.Open -> "session_open"
        is SessionVisitTracker.VisitEvent.Close -> "session_close"
        is SessionVisitTracker.VisitEvent.PauseResume -> "session_pause_resume"
    }

    private fun visitDataOf(event: SessionVisitTracker.VisitEvent): JsonObject = when (event) {
        is SessionVisitTracker.VisitEvent.Open -> buildJsonObject {
            put("entry", event.entry)
            put("openedAt", now())
            event.fromSessionId?.let { put("fromSessionId", it) }
            event.navTargetMessageId?.let { put("navTargetMessageId", it) }
        }
        is SessionVisitTracker.VisitEvent.Close -> buildJsonObject {
            put("wallDwellMs", event.wallDwellMs)
            put("visibleDwellMs", event.visibleDwellMs)
            put("exit", event.exit)
            event.seenTail?.let { put("seenTail", it) }
        }
        is SessionVisitTracker.VisitEvent.PauseResume -> buildJsonObject {
            put("kind", event.kind)
            put("dwellSoFarMs", event.dwellSoFarMs)
        }
    }

    /**
     * The hub answered 404 for this session's detail (web `isSessionNotFoundError`,
     * `useSession.ts`): there is no such session to open. The screen says so and
     * goes back to the list; nothing here retries on its own — a 404 is not a
     * line that may come back. Cleared by a later detail read that answers.
     */
    private val mutableSessionNotFound = MutableStateFlow(false)

    /** True while the hub says this session does not exist (web `notFound`). */
    val sessionNotFound: StateFlow<Boolean> = mutableSessionNotFound.asStateFlow()

    /** Idempotent; the conversation host starts this, the holder calls [stop] on exit. */
    @OptIn(ExperimentalCoroutinesApi::class)
    @MainThread
    fun start() {
        if (started) return
        val openStartedAt = openTraceNow()
        val preservingHistory = everStarted && (!readerFollowsTail || windowStore.value?.state?.value?.requiresLatestReset == true)
        val routeTarget = (locateTarget.value as? LocateTarget.Pending)?.target
        val skipInitialTailSync = !everStarted && routeTarget?.messageId != null
        deferredInitialTailSync = deferredInitialTailSync || skipInitialTailSync
        started = true
        openTraceTracker.beginOpen(sessionId, fromCache = false, initialRows = 0, startedAtMs = openStartedAt)
        everStarted = true
        frontReleased = false
        // Asked for again below; a word left from an earlier open does not decide this one.
        mutableSessionNotFound.value = false
        startAgentQuotas()
        startSupersessionObserver()
        startHistoryThinkingObserver()
        startVisitTelemetry(routeTarget)

        // What is said of this session's stopped sends — and what was said of them while this chat
        // was closed — is said here (web: the toast of the open page).
        stopSaying?.invoke()
        stopSaying = abortedSends?.ledger?.watch(sessionId) { saying ->
            val notice = saying.asChatNotice()
            // The screen starts listening a moment after this: said then, not into nothing.
            if (_events.subscriptionCount.value == 0) synchronized(unsaid) { unsaid.addLast(notice) } else _events.tryEmit(ChatEvent.Notice(notice))
        }

        initJob = uiScope.launch {
            val store = withContext(workerContext) {
                messageWindows.open(sessionId).also {
                    if (preservingHistory || skipInitialTailSync) it.setViewMode(MessageViewMode.History) else it.activate()
                }
            }
            val initialSnapshot = store.state.value
            openTraceTracker.markWindowOpened(initialSnapshot.messages.size)
            windowStore.value = store
            // Sends stopped on the wire are settled by what turns up in this window; the copies kept
            // for their edits come back, as the failed rows they became.
            abortedSends?.let { sends ->
                runCatching { sends.bringBackKeptCopies(sessionId, store) }
                sends.attach(sessionId, store)
            }
            // What a process before this one left unsent is not lost with it (web
            // `recoverSends`): failed ones come back as their failed rows, on-their-way ones
            // are sent again in their order — the hub asked first about those whose request
            // had already left a process.
            launch(workerContext) { recoverOutboxedSends(store) }
            historyObserver?.cancel()
            historyObserver = uiScope.launch {
                store.state.collect { window ->
                    openTraceTracker.markFirstRow(window.messages.size)
                    mutableHistoryPaging.value = mutableHistoryPaging.value.refreshAvailability(window.hasMore)
                    val epoch = window.epoch
                    if (epoch != null) {
                        if (lastHistoryEpoch != null && lastHistoryEpoch != epoch) {
                            cancelHistory()
                            if (locateTarget.value.messageAnchorId == null) mutableJumpToken.value += 1
                        }
                        lastHistoryEpoch = epoch
                    }
                    scheduleHistoryPump()
                }
            }
            coldRetryObserver?.cancel()
            coldRetryObserver = uiScope.launch {
                combine(store.state, detailLoadFailed, mutableSessionNotFound) { window, detailFailed, notFound ->
                    Triple(window, detailFailed, notFound)
                }
                    .collect { (window, detailFailed, notFound) ->
                        updateColdOpenAutoRetry(store, window, detailFailed, notFound)
                    }
            }
            // A tail sync that failed with rows on screen is tried again on its own, and only while the reader
            // is looking: the ladder is armed and disarmed as the window and the process' foreground change.
            tailRetryObserver?.cancel()
            tailRetryObserver = uiScope.launch {
                combine(store.state, lifecycleForeground) { window, foreground -> window to foreground }
                    .collect { (window, foreground) -> updateTailSyncAutoRetry(store, window, foreground) }
            }
            // The REST fallback for the tail while no stream of this chat (nor the global one) is up: the
            // table is the fork's to stop, so it is stopped with the chat and started only once the window
            // it reads exists.
            fallbackPollObserver?.cancel()
            fallbackPollObserver = uiScope.launch { fallbackPoll(store) }

            // Subscribe only after the window exists: every routed message
            // event / gap resync then finds a peekable window, and the
            // collector registers before `subscribe` because the engine's
            // SharedFlow has zero replay.
            sseJob = scope.launch {
                var hadHandshake = false
                sseEngine.events(subscriptionKey)
                    .onSubscription { sseEngine.subscribe(subscriptionKey) }
                    .collect { event ->
                        if (event is EngineEvent.Handshake && event.resume == EngineEvent.Resume.Gap &&
                            !hadHandshake && skipInitialTailSync && deferredInitialTailSync
                        ) {
                            // With no replay cursor the first handshake would fetch the
                            // tail ahead of the cold context. Later gaps still validate
                            // the epoch and queued sends; the History window keeps its anchor.
                            syncTargets.onHandshake(subscriptionKey, event.subscriptionId)
                        } else {
                            router.route(subscriptionKey, event)
                        }
                        if (event is EngineEvent.Handshake) hadHandshake = true
                    }
            }

            val tailSyncJob = launch(workerContext) {
                // reconcileQueuedState would eagerly sync the tail as well.
                if (preservingHistory || skipInitialTailSync) return@launch
                val syncStart = openTraceNow()
                val hadMessages = initialSnapshot.messages.isNotEmpty()
                val syncResult = runCatching { store.syncTail() }
                openTraceTracker.recordLeg(
                    kind = if (hadMessages) OpenTraceLegKind.CATCH_UP else OpenTraceLegKind.LATEST,
                    startTimestampMs = syncStart,
                    rows = store.state.value.messages.size,
                    failed = syncResult.isFailure,
                )
                // Now that sends exist, verify optimistic queued rows against
                // the hub on every chat open (web queued-state reconciliation).
                runCatching { store.reconcileQueuedState() }
            }
            launch(workerContext) {
                restoreDraft()
                mutableDraftsRestored.value = true
            }
            if (!featuresRequested) {
                featuresRequested = true
                launch(workerContext) { loadFeatures() }
            }
            // The hub-wide `sessionSummaryInChat` flag follows the shared
            // hub-settings flow (web: the 30s refetchInterval query flips it
            // live across open chats); the last success stays on failure.
            if (sharedHubSettings != null && hubSettingsJob == null) {
                hubSettingsJob = launch(workerContext) {
                    sharedHubSettings.collect { settings ->
                        mutableShowSessionSummaryInChat.value = settings?.sessionSummaryInChat == true
                    }
                }
            }
            val detailJob = launch(workerContext) {
                val detailStart = openTraceNow()
                val detailResult = runCatching { loadDetail() }
                openTraceTracker.recordLeg(
                    kind = OpenTraceLegKind.DETAIL,
                    startTimestampMs = detailStart,
                    failed = detailResult.isFailure,
                )
            }
            openingDetailJob = detailJob
            openingTailJob = tailSyncJob
            resolvePendingLocation(store)
            detailJob.join()
            tailSyncJob.join()
            openTraceTracker.finish(store.state.value.messages.size)
            launch(workerContext) { observeAttachmentDrafts() }
        }

        // Cursor reopen gate: (re)probe on every rising edge of applicability
        // (web mounts the query per chat open, staleTime 5s). Re-entering an
        // applicable session after stop() restarts this collector, so a fresh
        // open re-probes rather than trusting a stale onDisk verdict.
        cursorProbeJob = scope.launch {
            cursorProbeApplicability()
                .distinctUntilChanged()
                .collect { applicable -> if (applicable) runCursorChatStoreProbe() }
        }

        // Badge count + SSE-triggered refetches while this chat is on screen.
        scratchlist?.open(sessionId)

    }

    /**
     * Web `AgentQuotaStatus`'s query: the numbers of the machine and agent the session is
     * on, asked for again every two minutes for as long as the conversation is open. A first
     * answer that fails leaves nothing to show; one that fails later keeps the numbers —
     * they drift slowly, and the hub's answer may be a moment late (the machine's runner is
     * asked, which takes seconds). Asked again from the start when the session moves to
     * another machine or agent.
     */
    private fun startSupersessionObserver() {
        supersessionObserver?.cancel()
        supersessionObserver = scope.launch(workerContext) {
            sessionStore.sessionDetail(sessionId)
                .filterNotNull()
                .collect { detail ->
                    if (supersessionRedirectEmitted) return@collect
                    val mergedTarget = FollowSupersedingSession.getMergedSessionRedirectId(sessionId, detail.id)
                    if (mergedTarget != null) {
                        supersessionRedirectEmitted = true
                        carryComposerDraftsTo(mergedTarget)
                        _events.tryEmit(ChatEvent.SessionSuperseded(mergedTarget))
                        return@collect
                    }
                    val superseder = FollowSupersedingSession.getSupersedingSessionId(
                        sessionId,
                        detail.metadata?.supersededBySessionId,
                    )
                    val shouldFollow = FollowSupersedingSession.shouldFollowSupersedingSession(
                        lastObservedSupersession,
                        sessionId,
                        superseder,
                    )
                    lastObservedSupersession = ObservedSupersession(sessionId, superseder)
                    if (shouldFollow && superseder != null) {
                        supersessionRedirectEmitted = true
                        carryComposerDraftsTo(superseder)
                        _events.tryEmit(ChatEvent.SessionSuperseded(superseder))
                    }
                }
        }
    }

    private fun startAgentQuotas() {
        agentQuotaJob?.cancel()
        val fetch = agentQuotas ?: return
        agentQuotaJob = scope.launch(workerContext) {
            sessionStore.sessionDetail(sessionId)
                .map { session -> session?.metadata?.machineId to session?.metadata?.flavor }
                .filter { (machineId, flavor) -> machineId != null && flavor != null }
                .distinctUntilChanged()
                .collectLatest { (machineId, flavor) ->
                    var first = true
                    while (isActive) {
                        val answer = try {
                            Result.success(fetch(machineId!!))
                        } catch (cancellation: CancellationException) {
                            throw cancellation
                        } catch (error: Exception) {
                            Result.failure(error)
                        }
                        answer.onSuccess { mutableAgentQuota.value = composerQuotaBuckets(it, flavor) }
                        if (first) answer.onFailure { mutableAgentQuota.value = null }
                        first = false
                        delay(AGENT_QUOTA_REFRESH_MS)
                    }
                }
        }
    }

    /** Tears the session pipe down (engine keeps the resume cursor). */
    @MainThread
    fun stop() {
        started = false
        stopVisitTelemetry()
        agentQuotaJob?.cancel()
        agentQuotaJob = null
        supersessionObserver?.cancel()
        supersessionObserver = null
        historyThinkingObserver?.cancel()
        historyThinkingObserver = null
        lastObservedThinking = null
        historyObserver?.cancel()
        historyObserver = null
        coldRetryObserver?.cancel()
        coldRetryObserver = null
        coldRetryJob?.cancel()
        coldRetryJob = null
        coldRetryAttempt = 0
        tailRetryObserver?.cancel()
        tailRetryObserver = null
        clearTailSyncRetry()
        // The REST fallback ticker goes with the screen it was standing in for.
        fallbackPollObserver?.cancel()
        fallbackPollObserver = null
        // Its idle floor starts over with the next visit, as the open's own catch-up is not a poll.
        lastFallbackPollAtMs = now() - FALLBACK_IDLE_MIN_GAP_MS
        // The Copilot / Kimi effort polls go with the chat's pipe (web unmounts its queries with the page).
        reasoningOptionsJob?.cancel()
        reasoningOptionsJob = null
        reasoningOptionsFlavor = null
        sseJob?.cancel()
        sseJob = null
        initJob?.cancel()
        openingDetailJob = null
        openingTailJob = null
        locateJob?.cancel()
        locateJob = null
        // Leaving the session cancels the match bar's request too (web: the
        // page's query unmounts, aborting its fetch) — job and request both,
        // so no answer can land on the way out.
        synchronized(inSessionMatchLock) {
            inSessionMatchJob?.cancel()
            inSessionMatchJob = null
            inSessionMatchRequests.value = null
        }
        val location = locateTarget.value
        if (location is LocateTarget.Pending || location is LocateTarget.Resolving) {
            markInitialTargetConsumed(location.version)
            mutableLocateTarget.value = null
        }
        // Off the screen: no jump is waiting for this window any more, so the
        // lock goes with it rather than outliving the visit.
        releaseWindowTargetLock()
        cursorProbeJob?.cancel()
        cursorProbeJob = null
        // A new open re-probes (web staleTime 5s): never carry a settled
        // onDisk verdict across screen exits.
        cursorChatStoreProbe.value = CursorChatStoreProbe.Idle
        cancelHistory()
        jumpJob?.cancel()
        jumpJob = null
        mutableJumpingLatest.value = false
        // Exit snapshot first (text + tray refs, while the tray still holds
        // them — the holder's discard runs after [stop]), then the durable
        // flushes. A handed-off source stays retired (web tombstone).
        if (!supersededHandoff) {
            draftSnapshots?.set(
                sessionId,
                ComposerDraftSnapshot(composerDraft.value.text, attachments.draftRefs()),
            )
        }
        flushPendingDraft()
        flushAttachmentDraft()
        lastSeenStore.flush(sessionId)
        windowStore.value?.flushSnapshotsAsync()
        sseEngine.unsubscribe(subscriptionKey)
        sessionStore.releaseDetail(sessionId)
        scratchlist?.release(sessionId)
        // What was typed behind a send waits no longer for the agent to take the one before it:
        // nobody is here to see the order of it (web `releaseFront`). What is on its hands goes out.
        frontReleased = true
        frontTick.value += 1
        // The ledger of stopped sends goes on watching without this chat; its word is kept for it.
        stopSaying?.invoke()
        stopSaying = null
        windowStore.value?.let { abortedSends?.detach(sessionId, it) }
    }

    /** Ends taking what is said of this session's stopped sends; null while the chat is closed. */
    private var stopSaying: (() -> Unit)? = null

    /**
     * A debounced draft save cancelled by screen exit would lose the last
     * keystrokes; flush it on a detached scope — [scope] is torn down right
     * after [stop] returns (the web analogue is the beforeunload persist).
     * A handed-off source never re-persists: its draft belongs to the
     * superseding session now (resurrecting it is the web tombstone bug).
     */
    @OptIn(kotlinx.coroutines.DelicateCoroutinesApi::class)
    private fun flushPendingDraft() {
        val pending = draftJob?.isActive == true
        draftJob?.cancel()
        if (!pending) return
        if (supersededHandoff) return
        val store = drafts ?: return
        val text = composerDraft.value.text
        kotlinx.coroutines.GlobalScope.launch(Dispatchers.IO) {
            runCatching { store.save(sessionId, text) }
        }
    }

    /**
     * Tray references outlive the screen: persist the final state durably
     * on a detached scope. An empty tray persists only after this screen
     * observed a Ready chip (a restore skipped for an inactive session must
     * not erase the stored references — the web keeps its IDB row too).
     */
    @OptIn(kotlinx.coroutines.DelicateCoroutinesApi::class)
    private fun flushAttachmentDraft() {
        val store = attachmentDrafts ?: return
        if (supersededHandoff) return
        val refs = attachments.draftRefs()
        if (refs.isEmpty() && !traySawReadyChip) return
        kotlinx.coroutines.GlobalScope.launch(Dispatchers.IO) {
            runCatching { store.save(sessionId, refs) }
        }
    }

    /** Initial-load error state → try again immediately and reset automatic backoff (OPT-27). */
    fun retry() {
        coldRetryJob?.cancel()
        coldRetryJob = null
        coldRetryAttempt = 0
        // An explicit retry starts the failed-tail ladder over, whether or not its own attempt fails.
        clearTailSyncRetry()
        sseEngine.requestReconnect(subscriptionKey)
        scope.launch {
            loadDetail()
            windowStore.value?.let { store -> runCatching { store.syncTail(ensureAfterCurrent = true) } }
        }
    }

    /**
     * Exponential backoff auto-retry (`2s / 4s / 8s / 16s / 30s`) while a cold
     * open sits in the empty-and-failed state, gated on page active + process
     * foreground (OPT-27). A session the hub says is not there ([sessionNotFound])
     * is never armed: its rows will not come, so the loop would only repeat.
     */
    private fun updateColdOpenAutoRetry(
        store: MessageWindowStore,
        window: MessageWindowState,
        detailFailed: Boolean,
        sessionNotFound: Boolean = mutableSessionNotFound.value,
    ) {
        if (!started || coldOpenRetryDelaysMs.isEmpty() || locateTarget.value.messageAnchorId != null || sessionNotFound) {
            coldRetryJob?.cancel()
            coldRetryJob = null
            return
        }
        val syncSettled = window.syncGeneration > 0 && !window.isSyncingTail
        val isColdFailed = window.messages.isEmpty() && syncSettled && (window.warning != null || detailFailed)
        if (!isColdFailed) {
            if (!window.isSyncingTail) {
                // Settled without cold-open failure (or rows arrived): clear backoff.
                coldRetryJob?.cancel()
                coldRetryJob = null
                coldRetryAttempt = 0
            }
            return
        }
        if (coldRetryJob?.isActive == true) return
        val delayMs = coldOpenRetryDelaysMs[coldRetryAttempt.coerceAtMost(coldOpenRetryDelaysMs.lastIndex)]
        coldRetryJob = uiScope.launch {
            try {
                lifecycleForeground.first { it }
                delay(delayMs)
                lifecycleForeground.first { it }
                if (!started) return@launch
                coldRetryAttempt += 1
                withContext(workerContext) {
                    loadDetail()
                    runCatching { store.syncTail(ensureAfterCurrent = true) }
                }
            } finally {
                coldRetryJob = null
            }
            // If the retry settled back into cold-open failure, arm the next step.
            val current = store.state.value
            updateColdOpenAutoRetry(store, current, detailLoadFailed.value)
        }
    }

    private fun clearTailSyncRetry() {
        tailRetryJob?.cancel()
        tailRetryJob = null
        tailRetryAttempt = 0
    }

    /**
     * A tail sync that failed while the session was open is tried again on its own (web
     * `scheduleTailSyncRetry`, `message-window-store.ts:1791`): this long after, doubling with each failure in
     * a row, up to the maximum. There used to be nothing to do but tap Retry on the failure card, though the
     * reader had asked for nothing and the connection had usually come back on its own.
     *
     * Only a window with rows keeps the ladder: an empty one is the cold open's, whose ladder is
     * [updateColdOpenAutoRetry]'s. It runs only while the reader is looking — the process in the foreground,
     * no search target being located (that sync is the one that matters, and it holds its own anchor), and no
     * epoch reset pending (the window must fetch a fresh first page, not fail a cursor tail again).
     *
     * The count the ladder climbs outlives one timer: the attempt it starts may fail too, and that failure is
     * the next in a row. Success, leaving the screen and a reset clear it, so the next failure starts at 2 s.
     */
    private fun updateTailSyncAutoRetry(
        store: MessageWindowStore,
        window: MessageWindowState,
        foreground: Boolean,
    ) {
        if (!started || tailSyncRetryDelaysMs.isEmpty() || !window.loadFailed) {
            // Off the screen, or the load came back: nothing is waiting for it.
            clearTailSyncRetry()
            return
        }
        if (window.requiresLatestReset) {
            // The next sync must fetch a fresh page rather than catch the cursor up; the ladder starts over
            // with the failure that follows it.
            clearTailSyncRetry()
            return
        }
        if (store.isTargetLocked) {
            // Web `scheduleTailSyncRetry`'s lock guard: a window held for a searched row does not arm its own
            // retry — the sync the reader is waiting for is the locate's, and a background one would queue
            // behind it. The count is kept, like the other pauses below.
            tailRetryJob?.cancel()
            tailRetryJob = null
            return
        }
        if (!foreground || locateTarget.value.messageAnchorId != null || window.isSyncingTail || window.messages.isEmpty()) {
            // A retry is already out, or the reader is elsewhere: the timer stops where it is (the count is
            // kept), and a state that qualifies again arms the same step over.
            tailRetryJob?.cancel()
            tailRetryJob = null
            return
        }
        if (tailRetryJob?.isActive == true) return
        val delayMs = tailSyncRetryDelaysMs[tailRetryAttempt.coerceAtMost(tailSyncRetryDelaysMs.lastIndex)]
        tailRetryJob = uiScope.launch {
            lifecycleForeground.first { it }
            delay(delayMs)
            lifecycleForeground.first { it }
            if (!started) {
                tailRetryJob = null
                return@launch
            }
            // From here the job is the attempt itself, not a waiting timer: the `isSyncingTail` it sets must
            // not cancel the request it just made. `isSyncingTail` is what says an attempt is out.
            tailRetryJob = null
            tailRetryAttempt += 1
            withContext(workerContext) { runCatching { store.syncTail(ensureAfterCurrent = true) } }
            // A retry that settled back into failure arms the next step; one that worked cleared the ladder.
            updateTailSyncAutoRetry(store, store.state.value, lifecycleForeground.value)
        }
    }

    /**
     * The REST fallback that stands in for the streams while they are down (web `useSessionTailFallback`
     * `:105-135`): SSE is the conversation's live source, and with no pipe of this chat (nor the global one)
     * connected the tail is asked for over REST instead.
     *
     * Two gates decide whether the table runs at all — the process in the foreground and
     * [sseStreamsConnected] false — and the [combine] restarts (or ends) this block when either changes, so
     * a stream that comes back stops it at once. While it runs it ticks on [FALLBACK_POLL_TICK_MS], taking
     * every beat for a session that is thinking and at most one beat in [FALLBACK_IDLE_MIN_GAP_MS] for one
     * that is not — an idle `active: true` session is not worth ten seconds.
     *
     * Returning to the foreground with the streams still down catches up once, there and then — the web's
     * `visibilitychange` resync (`:85-103`). That catch-up does not stamp the idle clock: it is a catch-up,
     * not a poll, exactly as the web's resync leaves `lastIdleSyncAtRef` alone. Opening the chat is not that
     * edge (the open syncs the tail itself), and neither is a stream dropping — the beat picks those up.
     *
     * The table stands down for a sync already out (any tail sync, the open's or a ladder's —
     * [MessageWindowState.isSyncingTail]) and for a window whose own failure ladders are running
     * ([MessageWindowState.loadFailed]): one recovery at a time, no two timers asking for the same page.
     * It stands down while a message is being located, too: that sync is the one that matters and holds its
     * own anchor (the rule [updateTailSyncAutoRetry] already follows).
     */
    private suspend fun fallbackPoll(store: MessageWindowStore) {
        // Whether the last emission was the foreground: only a return to it is the edge that catches up
        // (web's `visibilitychange`, `useSessionTailFallback.ts:85-103`). Opening the chat is not one — its
        // own open already syncs the tail — and neither is a stream dropping.
        var wasForeground = lifecycleForeground.value
        combine(lifecycleForeground, sseStreamsConnected) { foreground, connected -> foreground to connected }
            .collectLatest { (foreground, connected) ->
                val resumed = foreground && !wasForeground
                wasForeground = foreground
                if (!foreground || connected) return@collectLatest
                if (resumed) pollSyncOnFallback(store, catchUp = true)
                while (true) {
                    delay(FALLBACK_POLL_TICK_MS)
                    pollSyncOnFallback(store, catchUp = false)
                }
            }
    }

    /**
     * One fallback ask, when it is due: [catchUp] is the entering one (no idle floor, no clock stamp), a
     * tick is the 10 s beat's (the 30 s floor applies to a session that is not thinking).
     */
    private suspend fun pollSyncOnFallback(store: MessageWindowStore, catchUp: Boolean) {
        if (!started || locateTarget.value.messageAnchorId != null) return
        val window = store.state.value
        if (window.isSyncingTail || window.loadFailed) return
        if (!catchUp) {
            val at = now()
            if (!currentSessionState().thinking && at - lastFallbackPollAtMs < FALLBACK_IDLE_MIN_GAP_MS) return
            lastFallbackPollAtMs = at
        }
        withContext(workerContext) { runCatching { store.syncTail(ensureAfterCurrent = true) } }
    }

    /** Explicit retry/continue. Ordinary paging is driven by viewport coverage. */
    @MainThread
    fun loadOlder() {
        // The notice belongs to the page this ask re-issues (web clears
        // `pageLoadError` when the load starts).
        clearPageLoadError(ChatPageLoadError.Kind.OLDER)
        mutableHistoryPaging.value = mutableHistoryPaging.value.resume()
        historyDemand = true
        scheduleHistoryPump()
    }

    /**
     * Web `handleRetryPageLoad`: the notice's Retry re-issues the page it is
     * about — a backward page through the history pump, a forward page through
     * the pager that owns it, the searched row through the jump's own retry —
     * instead of starting a whole tail sync.
     */
    @MainThread
    internal fun retryPageLoad(error: ChatPageLoadError) {
        when (error.kind) {
            ChatPageLoadError.Kind.OLDER -> loadOlder()
            ChatPageLoadError.Kind.NEWER -> {
                val loader = newerPageLoader ?: return
                clearPageLoadError(ChatPageLoadError.Kind.NEWER)
                loader()
            }
            // The jump's own way back: it re-opens the same target, which
            // retakes the window lock and runs the context load again.
            ChatPageLoadError.Kind.CONTEXT -> error.locateVersion?.let(::retryLocateTarget)
        }
    }

    /** Notes a failed page so the notice over the thread can offer that page's retry. */
    internal fun notePageLoadError(error: ChatPageLoadError) {
        mutablePageLoadError.value = error
    }

    /** Drops the notice for [kind] — the page landed, or the reader re-asked for it. */
    private fun clearPageLoadError(kind: ChatPageLoadError.Kind) {
        if (mutablePageLoadError.value?.kind == kind) mutablePageLoadError.value = null
    }

    /**
     * Walk one page of the gap between a search-jump context window and the
     * live head (web `loadNewer` / `HappyThread`'s `requestForwardPage`). The
     * transcript asks for it when the reader reaches the bottom of the loaded
     * window, or when that window renders shorter than the viewport and no
     * scroll could ever ask — the same two triggers the web has.
     *
     * [preserveMessageId] names the row the reader is anchored to (the
     * transcript's topmost visible row). It is handed to the store as a
     * resolver and read **at apply time**: a slow page must not trim away the
     * row the reader has scrolled back to meanwhile.
     *
     * A page that reaches the head means the window is a tail window again:
     * the store says [NewerLoadOutcome.CaughtUp], and the reader follows the
     * live bottom from there (one jump token, exactly like returning to the
     * latest messages by hand).
     */
    @MainThread
    fun loadNewer(preserveMessageId: String? = null) {
        if (!started || !transcriptVisible || mutableJumpingLatest.value) return
        val store = windowStore.value ?: return
        val window = store.state.value
        val location = locateTarget.value
        // A target still being located owns the viewport: filling the window
        // under it would move the row it is about to anchor on.
        if (location.messageAnchorId != null && location !is LocateTarget.Applied) return
        if (!window.hasMoreNewer || window.isSyncingTail || window.isLoadingMore || newerJob != null) return
        // The notice belongs to the page this ask re-issues (web clears
        // `pageLoadError` when the load starts).
        clearPageLoadError(ChatPageLoadError.Kind.NEWER)
        // The transcript hands over a block id (`<messageId>:<part>`, or a
        // `tool-call:`/`user-local:` form); resolve it against the live window
        // so the anchor is a row the store can actually find.
        val candidates = buildList {
            if (preserveMessageId == null) return@buildList
            add(preserveMessageId)
            if (':' in preserveMessageId) add(preserveMessageId.substringBeforeLast(':'))
            if (preserveMessageId.startsWith("tool-call:")) add(preserveMessageId.removePrefix("tool-call:"))
        }
        val resolvePreserveId = {
            val rows = store.state.value.messages
            candidates.firstOrNull { candidate -> rows.any { it.id == candidate || it.localId == candidate } }
        }
        newerJob = uiScope.launch {
            val outcome = withContext(workerContext) {
                store.fetchNewer(resolvePreserveMessageId = resolvePreserveId)
            }
            newerJob = null
            when (outcome) {
                is NewerLoadOutcome.Failed -> notePageLoadError(ChatPageLoadError(ChatPageLoadError.Kind.NEWER))
                is NewerLoadOutcome.Loaded, is NewerLoadOutcome.CaughtUp -> clearPageLoadError(ChatPageLoadError.Kind.NEWER)
                is NewerLoadOutcome.Stopped -> Unit
            }
            if (outcome is NewerLoadOutcome.CaughtUp && started) {
                // The window reaches the live head: the reader is at the tail
                // again, and the list is told to follow it.
                readerFollowsTail = true
                historyDemand = false
                mutableJumpToken.value += 1
            }
        }
    }

    @MainThread
    fun readingViewportChanged(followsTail: Boolean, needsOlder: Boolean) {
        if (!transcriptVisible) return
        val location = locateTarget.value
        if (location.messageAnchorId != null && (followsTail || location !is LocateTarget.Applied)) return
        val changed = readerFollowsTail != followsTail
        readerFollowsTail = followsTail
        historyDemand = needsOlder
        val store = windowStore.value
        if (changed && !mutableJumpingLatest.value && store != null) {
            if (followsTail && store.state.value.requiresLatestReset) { jumpToLatest(); return }
            val previous = windowModeJob
            windowModeJob = uiScope.launch {
                previous?.join()
                withContext(workerContext) {
                    store.setViewMode(if (followsTail) MessageViewMode.Tail else MessageViewMode.History)
                }
            }
        }
        if (!needsOlder && (olderJob != null || mutableHistoryPaging.value.phase == ChatHistoryPagingState.Phase.Retrying)) {
            cancelHistory()
        }
        scheduleHistoryPump()
    }

    @MainThread
    fun historyLaidOut(version: Long, madeProgress: Boolean) {
        val old = lastHistoryLayout
        lastHistoryLayout = version to (madeProgress || (old?.first == version && old.second))
        acknowledgeHistoryLayout()
    }

    private fun acknowledgeHistoryLayout() {
        val layout = lastHistoryLayout ?: return
        val old = mutableHistoryPaging.value
        val next = old.laidOut(layout.first, layout.second)
        mutableHistoryPaging.value = next
        if (next != old) scheduleHistoryPump()
    }

    private fun scheduleHistoryPump() {
        if (historyPumpScheduled) return
        historyPumpScheduled = true
        uiScope.launch {
            yield()
            historyPumpScheduled = false
            pumpHistory()
        }
    }

    private fun pumpHistory() {
        val store = windowStore.value ?: return
        val window = store.state.value
        val location = locateTarget.value
        if (location.messageAnchorId != null && location !is LocateTarget.Applied) return
        if (!started || !transcriptVisible || mutableJumpingLatest.value || !historyDemand || !window.hasMore ||
            window.isSyncingTail || window.isLoadingMore || olderJob != null ||
            mutableHistoryPaging.value.phase != ChatHistoryPagingState.Phase.Idle) return
        val request = mutableHistoryPaging.value.begin()
        mutableHistoryPaging.value = request
        val gate = AtomicBoolean(true)
        historyGate = gate
        val cancellation = historyCancellation
        val modeChange = windowModeJob
        olderJob = uiScope.launch {
            cancellation?.join()
            modeChange?.join()
            if (!gate.get()) return@launch
            val outcome = withContext(workerContext) { store.fetchOlder(onBeforeApply = { gate.get() }) }
            if (mutableHistoryPaging.value.generation != request.generation) return@launch
            olderJob = null
            historyGate = null
            mutableHistoryPaging.value = mutableHistoryPaging.value.received(outcome, request.generation)
            acknowledgeHistoryLayout()
            // Web `pageLoadError` kind `older`: once the paging ladder has spent
            // its automatic attempts, the failed page keeps a notice whose Retry
            // re-issues it; a page that lands retires the notice.
            when {
                mutableHistoryPaging.value.phase == ChatHistoryPagingState.Phase.Failed ->
                    notePageLoadError(ChatPageLoadError(ChatPageLoadError.Kind.OLDER))
                outcome is OlderLoadOutcome.Applied -> clearPageLoadError(ChatPageLoadError.Kind.OLDER)
            }
            // Tail sync may have completed while olderJob blocked observer
            // pumps. An invalidated page has no layout callback to wake us.
            if (outcome == OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.Invalidated) ||
                outcome == OlderLoadOutcome.Stopped(OlderLoadOutcome.StopReason.EpochReset)) {
                scheduleHistoryPump()
            }
            mutableHistoryPaging.value.retryDelayMillis?.let { milliseconds ->
                historyRetryJob = uiScope.launch {
                    delay(milliseconds)
                    mutableHistoryPaging.value = mutableHistoryPaging.value.retryElapsed(request.generation)
                    scheduleHistoryPump()
                }
            }
        }
    }

    private fun cancelHistory() {
        historyGate?.set(false)
        historyGate = null
        val hadOlderLoad = olderJob != null
        olderJob?.cancel()
        olderJob = null
        historyRetryJob?.cancel()
        historyRetryJob = null
        mutableHistoryPaging.value = mutableHistoryPaging.value.cancel()
        lastHistoryLayout = null
        // The backward read is over: a failed older page's notice goes with it
        // (a `context`/`newer` notice is not the paging state's to clear).
        clearPageLoadError(ChatPageLoadError.Kind.OLDER)
        // A context lookup shares the store's older-load slot but isn't a
        // viewport paging request. Covering the transcript must not cancel it.
        if (!hadOlderLoad) return
        windowStore.value?.let { store ->
            val previous = historyCancellation
            historyCancellation = uiScope.launch {
                previous?.join()
                withContext(workerContext) { store.cancelOlderLoad() }
            }
        }
    }

    @MainThread
    fun jumpToLatest() {
        // Going back to the tail ends the match navigation too: the bar must
        // not stay lit over the tail with arrows that pull the reader back to
        // old hits (web: navigating away replaces the search route).
        clearInSessionMatches()
        val active = locateTarget.value
        val locating = if (active is LocateTarget.Pending || active is LocateTarget.Resolving) locateJob else null
        if (active != null) {
            markInitialTargetConsumed(active.version)
            mutableLocateTarget.value = null
            releaseWindowTargetLock(active.version)
        }
        locating?.cancel()
        resetReaderToLatest(locating)
    }

    private fun resetReaderToLatest(waitForLocation: Job? = null) {
        if (!started || mutableJumpingLatest.value) return
        val store = windowStore.value ?: return
        // Going back to the tail is the other way out of a jump: without the
        // release the window would keep refusing the sync this is about to ask for.
        releaseWindowTargetLock()
        // A forward page walks the gap this jump is about to close; let it go
        // rather than let it land the gap's rows after the latest page.
        newerJob?.cancel()
        newerJob = null
        cancelHistory()
        historyDemand = false
        mutableJumpingLatest.value = true
        val cancellation = historyCancellation
        val modeChange = windowModeJob
        jumpJob = uiScope.launch {
            waitForLocation?.join()
            cancellation?.join()
            modeChange?.join()
            if (store.state.value.requiresLatestReset || deferredInitialTailSync) {
                withContext(workerContext) { store.syncTail(ensureAfterCurrent = true, allowingHistoryReset = true) }
                if (store.state.value.warning == null) deferredInitialTailSync = false
            }
            if (!started) return@launch
            if (store.state.value.requiresLatestReset) {
                mutableJumpingLatest.value = false
                jumpJob = null
                return@launch
            }
            withContext(workerContext) { store.setViewMode(MessageViewMode.Tail) }
            mutableJumpingLatest.value = false
            jumpJob = null
            readerFollowsTail = true
            mutableJumpToken.value += 1
        }
    }

    /**
     * The session's detail read with the notice's "checking" window around it:
     * [inactiveChecking] is true for as long as the answer is out, whichever
     * path asked (open, retry, resume, archive, config change) — the web's
     * single query has one `isFetching` for all of them.
     */
    private suspend fun recheckSessionDetail(): Session {
        detailChecksInFlight.update { it + 1 }
        try {
            return sessionStore.loadSessionDetail(sessionId)
        } finally {
            detailChecksInFlight.update { it - 1 }
        }
    }

    /**
     * The session's detail, read once (web `useSession`'s query). Any failure
     * but one is the load-failure state with its retry. A 404 is its own word
     * (web `isSessionNotFoundError`: `retry: false`): the hub has no such
     * session, so it is [sessionNotFound] — not "failed", which would ask the
     * automatic retry to keep a session that will never come.
     */
    private suspend fun loadDetail() {
        try {
            recheckSessionDetail()
            detailLoadFailed.value = false
            mutableSessionNotFound.value = false
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (error is ApiError && error.status == 404) {
                detailLoadFailed.value = false
                mutableSessionNotFound.value = true
            } else {
                detailLoadFailed.value = true
            }
        }
    }

    // ------------------------------------------------------------- composer --

    private fun composerQuery(value: ComposerInputValue, prefix: Char): String? {
        if (value.composing) return null
        val selection = value.edit.selection.clamp(value.mirror.length)
        val word = Mentions.findActiveWord(value.mirror, selection.start, selection.end)?.activeWord ?: return null
        if (!word.startsWith(prefix)) return null
        return when (prefix) {
            '/' -> SlashCommands.queryOf(word)
            '$' -> SkillSuggestions.queryOf(word)
            else -> Mentions.activeWordQuery(word)
        }
    }

    fun setComposerText(text: String) {
        // An external same-text write must not turn a literal typed Markdown link into a chip,
        // or move an existing selection. Only real restores/replacements reparse wire text.
        setComposerEdit { before -> if (text == before.text) before.edit else ComposerSegments.fromSerialized(text) }
    }

    /** A VM edit is adopted by the native field immediately on suggestion selection. */
    private fun setComposerEdit(suggestion: Boolean = false, transform: (ComposerInputValue) -> ComposerEdit): ComposerInputValue {
        while (true) {
            val before = composerDraft.value
            if (importingShare.value) return before
            val edit = transform(before)
            if (edit == before.edit) return before
            val next = before.copy(
                edit = edit,
                generation = before.generation + 1,
                historyGeneration = before.historyGeneration + if (suggestion) 0 else 1,
                composing = false,
            )
            if (!composerDraft.compareAndSet(before, next)) continue
            if (suggestion && edit.segments != before.edit.segments) composerTouches.incrementAndGet()
            afterComposerChange(before, next)
            return next
        }
    }

    /**
     * Native input reports the actual segment edit + mirror selection (and IME composing state).
     * A generation guards against a late input event from an Editable that the VM has replaced.
     */
    fun onComposerInputChange(value: ComposerInputValue) {
        if (importingShare.value) return
        val before = composerDraft.value
        if (value.generation != before.generation || value == before) return
        val next = before.copy(edit = value.edit, composing = value.composing)
        if (!composerDraft.compareAndSet(before, next)) return
        if (next.edit.segments != before.edit.segments) composerTouches.incrementAndGet()
        afterComposerChange(before, next)
    }

    /** Plain-input seam for callers without a rich field, including the JVM tests. */
    fun onComposerChange(text: String, selectionStart: Int, selectionEnd: Int) {
        val before = composerDraft.value
        val edit = ComposerEdit(listOf(ComposerSegments.plain(text)), ComposerSelection(selectionStart, selectionEnd).clamp(text.length))
        onComposerInputChange(before.copy(edit = edit, composing = false))
    }

    private fun afterComposerChange(before: ComposerInputValue, next: ComposerInputValue) {
        // Fetch once upon entering a prefix, including keyboard edits of `$` words.
        if (composerQuery(before, '/') == null && composerQuery(next, '/') != null) loadSlashCommands()
        if (composerQuery(before, '$') == null && composerQuery(next, '$') != null) loadSkills()
        if (before.edit.segments == next.edit.segments) return // caret/selection/composition only
        // Typing over the line a stop left is the reader answering it.
        if (before.text != next.text) mutableInterruptedPrompt.value = null
        val text = next.text
        draftJob?.cancel()
        draftSnapshots?.set(sessionId, ComposerDraftSnapshot(text, attachments.draftRefs()))
        val store = drafts ?: return
        draftJob = scope.launch {
            delay(draftSaveDebounceMs)
            runCatching { store.save(sessionId, text) }
        }
    }

    /** Raw replacement bypasses share guards and debounce (restore/send-clear). */
    private fun replaceComposerTextRaw(text: String) {
        val before = composerDraft.value
        if (text == before.text) return
        replaceComposerEditRaw(ComposerSegments.fromSerialized(text))
    }

    private fun replaceComposerEditRaw(edit: ComposerEdit) {
        val before = composerDraft.value
        if (edit == before.edit && !before.composing) return
        composerDraft.value = before.copy(edit = edit, generation = before.generation + 1,
            historyGeneration = before.historyGeneration + 1, composing = false)
    }

    /** Commit the latest keystrokes before a share picker can reopen this session under a new ID. */
    suspend fun persistComposerDraft() {
        draftReady.await()
        draftJob?.cancelAndJoin()
        drafts?.save(sessionId, composerDraft.value.text)
    }

    /** Caller is the chat entry's Main-thread effect; cancellation preserves the inbox batch. */
    suspend fun importShare(
        share: PendingShare,
        complete: suspend (ShareImportFailure?) -> Unit = {},
        prepare: suspend (SharedFile) -> PrepareResult,
    ): ShareImportFailure? = shareImportMutex.withLock {
        check(share.canImport)
        importingShare.value = true
        try {
            if (share.id in importedShares) {
                complete(null)
                return@withLock null
            }
            draftReady.await()
            draftJob?.cancelAndJoin()
            if (share.text.isNotBlank() && share.id !in importedShareTexts) {
                val current = composerDraft.value
                val expected = appendSharedText(current.text, share.text)
                val appended = drafts?.appendSharedText(sessionId, share.id, current.text, share.text) ?: expected
                if (appended != current.text) {
                    // Preserve existing atoms and literal typed Markdown when this is an append (not a restored receipt).
                    if (appended == expected) {
                        replaceComposerEditRaw(ComposerSegments.appendParagraph(current.edit, share.text, "\n"))
                    } else replaceComposerTextRaw(appended)
                }
                importedShareTexts += share.id
            }
            for (file in share.files) {
                if (file.id in importedSharedFiles) continue
                when (val result = prepare(file)) {
                    is PrepareResult.Ready -> {
                        attachments.add(result.attachment)
                        importedSharedFiles += file.id
                    }
                    is PrepareResult.TooLarge -> return@withLock ShareImportFailure(file.id, SharedFileStatus.TooLarge).also { complete(it) }
                    is PrepareResult.Unreadable -> return@withLock ShareImportFailure(file.id, SharedFileStatus.Unreadable).also { complete(it) }
                }
            }
            importedShares += share.id
            complete(null)
            composerFocusRequest.value += 1
            null
        } finally {
            importingShare.value = false
        }
    }

    /** Dictation transcript arrived: append with a space separator (web `appendTranscript`). */
    fun appendDictatedText(transcript: String) {
        setComposerEdit { current ->
            val edit = current.edit
            val mirror = edit.mirror
            val appended = appendTranscript(mirror, transcript)
            if (appended == mirror) edit else ComposerSegments.replace(
                edit.segments, ComposerSelection(mirror.length), listOf(ComposerSegments.plain(appended.substring(mirror.length))),
            )
        }
    }

    /**
     * Scratchlist "Send to composer" (B-M4d): insert [text] into the composer
     * — an empty composer takes it verbatim, an existing draft keeps its
     * words and the entry lands on a new line (the entry itself stays on the
     * scratchlist, like the web's promote-to-composer).
     */
    fun insertComposerText(text: String) {
        if (text.isBlank()) return
        setComposerEdit { current -> ComposerSegments.appendParagraph(current.edit, text, "\n") }
    }

    /**
     * Share-into-app seeding: append [text] as its own paragraph —
     * the web ShareSeedConsumer joins the existing draft and the seed with a
     * blank line, and an empty composer takes the seed verbatim. Blank seeds
     * are no-ops.
     */
    fun appendComposerParagraph(text: String) {
        if (text.isBlank()) return
        setComposerEdit { current -> ComposerSegments.appendParagraph(current.edit, text, "\n\n") }
    }

    /**
     * Scratchlist "Send to queue" promote (web `handlePromoteToQueue`):
     * stage every entry attachment through the chat upload pipeline (a hub
     * scratchlist path is not a valid send path), then deliver the entry
     * text as a durable-queue send. Returns true when the hub accepted —
     * the caller removes the entry; a false keeps it, retryable.
     */
    suspend fun sendScratchlistEntryToQueue(entry: ScratchlistEntry): Boolean {
        val text = entry.text.trim()
        if (text.isEmpty() && entry.attachments.isEmpty()) return false
        // A full outbox refuses this too (web `send.blocked.outboxFull`): the entry stays on
        // the scratchlist, retryable.
        if (sendOutbox?.isFull() == true) {
            notice(ChatNotice.SendOutboxFull(kept = false))
            return false
        }
        val fetcher = scratchlistBlobFetcher
        val staged = if (entry.attachments.isEmpty() || fetcher == null) {
            null
        } else {
            ScratchlistPromoter.stageForQueueSend(
                sessionId,
                entry.attachments,
                fetcher,
                queueStagingUploader,
                queueStagingDeleter,
            ) ?: return false  // the web says nothing of it either (`handlePromoteToQueue`)
        }
        // Through the queue like any send (web `handlePromoteToQueue`): its row goes up, and its
        // request goes out when the wire is free and nothing is waited on.
        val localId = localIdGenerator()
        val next = SendAttempt(
            localId = localId,
            request = SendMessageRequest(
                text = text,
                localId = localId,
                deliveryMode = "queue",
                attachments = staged,
            ),
            createdAt = now(),
            repeated = false,
        )
        dispatchSend(awaitWindowStore(), next)
        val accepted = next.settled.await()
        if (accepted) scratchlistMode.value = false
        return accepted
    }

    suspend fun sendVoiceMessage(text: String): Boolean {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return false
        // A full outbox refuses this too (web `send.blocked.outboxFull`): the transcript is
        // not the composer's to keep, and the caller keeps what it holds of it.
        if (sendOutbox?.isFull() == true) {
            notice(ChatNotice.SendOutboxFull(kept = false))
            return false
        }
        val localId = localIdGenerator()
        val next = SendAttempt(
            localId = localId,
            request = SendMessageRequest(text = trimmed, localId = localId),
            createdAt = now(),
            repeated = false,
        )
        dispatchSend(awaitWindowStore(), next)
        return next.settled.await()
    }

    /**
     * Scratchlist "Copy into composer" promote (web
     * `handlePromoteToComposer`): the entry text lands in the composer and
     * every attachment rehydrates as a fresh composer pick (hub blob fetch →
     * the tray re-uploads through the normal chat pipeline). Copy, not move
     * — the entry itself stays. Scratchlist composer mode is left first so
     * the next Send delivers the promoted draft instead of re-parking it
     * (web flushSync exit order).
     */
    fun promoteScratchlistEntryToComposer(entry: ScratchlistEntry) {
        scratchlistMode.value = false
        insertComposerText(entry.text)
        val fetcher = scratchlistBlobFetcher
        val preparer = scratchlistPickPreparer
        if (fetcher == null || preparer == null || entry.attachments.isEmpty()) return
        scope.launch {
            val picks = ScratchlistPromoter.rehydrateToComposer(sessionId, entry.attachments, fetcher, preparer)
            picks.forEach { attachments.add(it) }
        }
    }

    /**
     * Scratchlist "Park from composer" (B-M4d + attachment migration): the
     * current draft becomes a scratchlist entry and the composer clears only
     * after the hub accepts, so a failed park cannot lose the draft. Ready
     * attachment chips migrate into hub scratchlist storage first (their chat
     * upload paths are not valid entry attachments); any rejection frees the
     * migrated hub blobs so a retry can re-migrate from the intact chips.
     */
    fun parkComposerDraft() {
        val store = scratchlist ?: return
        if (!parkPending.compareAndSet(false, true)) return
        if (attachments.hasUnsettled()) {
            // The composer's own button is disabled until every chip is ready (web `attachmentsReady`).
            parkPending.set(false)
            return
        }
        val text = composerDraft.value.text
        val chips = attachments.parkableChips()
        if (text.isBlank() && chips.isEmpty()) {
            parkPending.set(false)
            return
        }
        scope.launch {
            try {
                // 1. Migrate Ready chips into hub scratchlist storage; the
                //    tray stays untouched until the entry write is accepted.
                val migrated = mutableListOf<ScratchlistAttachment>()
                var migrationFailed = false
                for (chip in chips) {
                    val uploaded = try {
                        store.uploadAttachment(sessionId, chip.filename, chip.bytes, chip.mimeType)
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Exception) {
                        null
                    }
                    val attachment = (uploaded as? ScratchlistUploadResult.Uploaded)?.attachment
                    if (attachment == null) migrationFailed = true else migrated += attachment
                }
                if (migrationFailed) {
                    freeMigratedBlobs(store, migrated)
                    // The draft stays in the composer, to be parked again; the web says nothing of it.
                    return@launch
                }
                // 2. Persist the entry (text + migrated attachments).
                when (store.createEntry(sessionId, text, migrated)) {
                    is ScratchlistCreateResult.Created -> {
                        // Clear only when the draft is still what we parked
                        // (the operator may have kept typing while the POSTs ran).
                        if (composerDraft.value.text == text) setComposerText("")
                        attachments.removeParked(chips.map { it.id }.toSet())
                    }
                    ScratchlistCreateResult.AtCap -> {
                        freeMigratedBlobs(store, migrated)
                    }
                    is ScratchlistCreateResult.Failed -> {
                        freeMigratedBlobs(store, migrated)
                    }
                }
            } finally {
                parkPending.set(false)
            }
        }
    }

    /** Rejected park: drop the migrated hub blobs so retry re-migrates from the chips. */
    private suspend fun freeMigratedBlobs(store: SessionScratchlist, migrated: List<ScratchlistAttachment>) {
        migrated.forEach { attachment ->
            try {
                store.deleteAttachment(sessionId, attachment.id)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Best-effort.
            }
        }
    }

    /** Dropdown tap: replace the active slash word with `/name `, without touching existing atoms. */
    fun selectSlashCommand(command: SlashCommand): ComposerInputValue =
        setComposerEdit(suggestion = true) { current -> ComposerSegments.applySuggestion(current.edit, ComposerSegments.plain("/${command.name}")) }

    /** Insert `$name ` as plain text and record the use for the recency ranking. */
    fun selectSkill(skill: SkillSummary): ComposerInputValue {
        val result = setComposerEdit(suggestion = true) { current -> ComposerSegments.applySuggestion(current.edit, ComposerSegments.plain("$${skill.name}")) }
        recentSkills?.let { store -> scope.launch { runCatching { store.markUsed(skill.name, now()) } } }
        return result
    }

    /** Session picks are one atom. File mentions still insert the flavor's literal text. */
    fun selectMentionSuggestion(suggestion: MentionSuggestion): ComposerInputValue {
        // The list's own action row never inserts: it folds or unfolds the
        // inactive half (web: the suggestion's `action.onSelect`), leaving the
        // draft exactly as it is.
        if (suggestion is MentionSuggestion.ActionRow) {
            toggleMentionInactiveCollapsed()
            return composerDraft.value
        }
        val segment = when (suggestion) {
            is MentionSuggestion.SessionMention -> ComposerSegments.session(suggestion.id, suggestion.title)
            is MentionSuggestion.FileMention -> ComposerSegments.plain(suggestion.insertText)
            is MentionSuggestion.ActionRow -> ComposerSegments.plain("") // handled above
        }
        return setComposerEdit(suggestion = true) { current -> ComposerSegments.applySuggestion(current.edit, segment) }
    }

    /**
     * Flips the mention list's inactive fold (web `setMentionInactiveCollapsed(!collapsed)`):
     * the dropdown re-emits with the other half showing, and the choice is
     * written for the next composer. Without a store (tests, previews) there
     * is nothing to flip.
     */
    fun toggleMentionInactiveCollapsed() {
        val prefs = mentionPrefs ?: return
        // The fold the last emission had it at, so two taps in a row flip twice
        // instead of both reading the same stale value (the web's hook holds
        // the state; a store read per tap would not).
        val next = !mentionFold.value
        mentionFold.value = next
        scope.launch { prefs.setInactiveCollapsed(next) }
    }

    /**
     * Schedule-picker selection / clock-button clear (B-M16b). Mirrors the
     * web SessionChat `updatePendingSchedule`: every call — including clears
     * — bumps [pendingScheduleRevision], and absolute picks also arm an
     * expiry auto-clear (a pick whose instant passes stops highlighting the
     * clock instead of silently scheduling into the past; a within-grace
     * past pick — still valid at validation time — clears immediately, the
     * web's exact `remaining <= 0` behavior). Presets are send-relative and
     * never expire on a timer.
     *
     * Mutual exclusion (wire: `scheduledAt` excludes attachments): arming a
     * pick while the tray holds any chip is REJECTED here. The clock button
     * disables with a non-empty tray, but the picker panel can stay open
     * across an attachment add and the share-import path can drop a file in
     * while a pick is armed — the ViewModel transition is the gate the UI
     * gates only mirror; [sendMessage] validates again before consuming.
     * Clearing is always allowed.
     */
    fun setPendingSchedule(pending: PendingSchedule?) {
        // Fast path: apply inline while uncontended so UI callbacks (and the
        // JVM tests driving them) stay synchronous. When the edit-restore
        // coroutine holds the lock, queue behind it on the holder scope.
        if (scheduleMutex.tryLock()) {
            try {
                applyPendingScheduleLocked(pending)
            } finally {
                scheduleMutex.unlock()
            }
        } else {
            scope.launch { scheduleMutex.withLock { applyPendingScheduleLocked(pending) } }
        }
    }

    /**
     * The transition itself — caller must hold [scheduleMutex]. Atomic by
     * construction: the value swap, the revision bump and the expiry-job
     * registration happen with no interleaving point between them.
     */
    private fun applyPendingScheduleLocked(pending: PendingSchedule?) {
        if (pending != null && attachments.items.value.isNotEmpty()) return
        pendingScheduleExpiryJob?.cancel()
        pendingScheduleExpiryJob = null
        mutablePendingSchedule.value = pending
        val armedRevision = pendingScheduleRevision.incrementAndGet()
        if (!ScheduleSend.shouldAutoClearPendingSchedule(pending)) return
        val ms = (pending as PendingSchedule.Absolute).ms
        val remaining = ms - now()
        if (remaining <= 0) {
            mutablePendingSchedule.value = null
            return
        }
        pendingScheduleExpiryJob = scope.launch {
            delay(remaining)
            // Revision guard: only the timer armed by the CURRENT pick may
            // clear it. A timer that lost a race (or an obsolete restore)
            // sees a newer revision and no-ops instead of clobbering.
            scheduleMutex.withLock {
                if (pendingScheduleRevision.get() != armedRevision) return@withLock
                mutablePendingSchedule.value = null
                pendingScheduleRevision.incrementAndGet()
            }
        }
    }

    /**
     * `GET /slash-commands` once per screen (near-static list; a failed fetch
     * retries on the next `/`). RPC failure is silent — the metadata names
     * still populate the menu, like the web's builtin fallback.
     */
    private fun loadSlashCommands() {
        if (slashFetch.value is SlashFetch.Loading || slashFetch.value is SlashFetch.Loaded) return
        slashFetch.value = SlashFetch.Loading
        scope.launch {
            slashFetch.value = try {
                val response = api.getSlashCommands(sessionId)
                val commands = response.commands
                if (response.success && commands != null) SlashFetch.Loaded(commands) else SlashFetch.Failed
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                SlashFetch.Failed
            }
        }
    }

    /**
     * `GET /skills` once per screen (near-static list; a failed fetch retries
     * on the next `$`) — mirrors [loadSlashCommands]. RPC failure is silent:
     * the menu stays empty, the `$` text still sends as-is.
     */
    private fun loadSkills() {
        if (skillFetch.value is SkillFetch.Loading || skillFetch.value is SkillFetch.Loaded) return
        skillFetch.value = SkillFetch.Loading
        scope.launch {
            skillFetch.value = try {
                val response = api.getSkills(sessionId)
                val skills = response.skills
                if (response.success && skills != null) SkillFetch.Loaded(skills) else SkillFetch.Failed
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                SkillFetch.Failed
            }
        }
    }

    /**
     * Submit the composer. Delivery defaults to durable queue; [steer] is the
     * explicit long-press intent that delivers into the active turn
     * (`deliveryMode: "steer"` — `messageDelivery.ts` semantics; attachments
     * may ride a steer, only `scheduledAt` excludes them).
     *
     * Ready attachments are consumed into `SendMessageRequest.attachments`;
     * an unsettled chip (uploading/failed) blocks the send with a notice.
     * Text may be empty when attachments exist (wire: text OR attachments).
     *
     * B-M16b: a pending schedule resolves here, at the send instant (web
     * `resolvePendingSchedule(pending, Date.now())`) — presets are relative to
     * the Send tap. A pending pick also downgrades a steer long-press to
     * queue: the wire forbids `scheduledAt` + steer and the web forces the
     * send intent to 'default' while a schedule is pending. The pick is
     * cleared with the draft once the send consumes it.
     */
    fun sendMessage(steer: Boolean = false) {
        if (composerLocked() || importingShare.value) return
        // A send answers the line a stop left over the composer: whatever it
        // said has been read, and the words are on their way again.
        mutableInterruptedPrompt.value = null
        if (attachments.hasUnsettled()) return
        // Web `shouldRouteToScratchlist` park interception: in scratchlist
        // mode Send parks the draft (both tap and steer long-press — the web
        // interceptor runs before any intent handling) — but a picked send
        // time keeps the real send contract: it is resolved below and must
        // not be swallowed by a park.
        if (scratchlistSendRouting(scratchlistMode.value, schedulePending = mutablePendingSchedule.value != null)) {
            parkComposerDraft()
            return
        }
        // This hub carries as many sends as it keeps (web `outboxIsFull`): one more could only
        // be carried by letting the oldest go, which may be a message the user has no other
        // copy of. Refused before anything is consumed — the text, the tray and a pending
        // schedule all stay exactly as they are (web `send.blocked.outboxFullKept`).
        if (sendOutbox?.isFull() == true) {
            notice(ChatNotice.SendOutboxFull(kept = true))
            return
        }
        val text = composerDraft.value.text.trim()
        val scheduledAt = ScheduleSend.resolvePendingSchedule(mutablePendingSchedule.value, now())
        // Mutual exclusion, checked BEFORE the draft clears or the tray
        // consumes: a scheduled send cannot carry attachments on the wire,
        // and the pre-consume order keeps both recoverable — the chips stay
        // in the tray and the draft survives. (Sending with an unsettled
        // upload would throw on its invariant before a recoverable row exists.)
        // (The clock is disabled while the tray has chips, as the web's is; this is the ViewModel's own guard.)
        if (scheduledAt != null && attachments.items.value.isNotEmpty()) return
        val attachmentMetadata = attachments.consume()
        if (text.isEmpty() && attachmentMetadata == null) return
        val deliveryMode = if (steer && scheduledAt == null) "steer" else "queue"
        replaceComposerTextRaw("")
        // 分歧 (same intent as the web, Android-native restore): the web
        // clears the pick in SessionChat only after the send is accepted and
        // restores it on failure; the Android failed row already carries wire
        // `scheduledAt` and `retryFailedMessage` re-fires with it — the retry
        // IS the restore — so clearing at dispatch loses nothing.
        setPendingSchedule(null)
        draftJob?.cancel()
        // A send leaves this device (web `dispatchSend`): its row goes up at once, and its POST as
        // soon as it may go — behind another send if one is on its hands. The composer is free meanwhile.
        val localId = localIdGenerator()
        val next = SendAttempt(
            localId = localId,
            request = SendMessageRequest(
                text = text,
                localId = localId,
                attachments = attachmentMetadata,
                scheduledAt = scheduledAt,
                deliveryMode = deliveryMode,
            ),
            createdAt = now(),
            repeated = false,
            live = currentSessionState().active,
            fromComposer = true,
            // After the send's own clear of the pick above: what moves them from here is the user's.
            composerTouch = composerTouches.get(),
            scheduleRevision = pendingScheduleRevision.get(),
        )
        leaving += 1
        scope.launch {
            try {
                // A scheduled /clear|/new goes out as a queued message like any
                // other scheduled text (web gates the shortcut the same way).
                if (attachmentMetadata == null && scheduledAt == null &&
                    (text == "/clear" || text == "/new") &&
                    sessionStore.sessionDetail(sessionId).first()?.metadata?.capabilities?.concurrentClients == true) {
                    shortcutOut = true
                    try {
                        val result = api.clearConversation(sessionId)
                        _events.tryEmit(ChatEvent.SessionSuperseded(result.sessionId))
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (error: Exception) {
                        replaceComposerTextRaw(text)
                        _events.tryEmit(ChatEvent.Notice(ChatNotice.ClearConversationFailed(error.message)))
                    } finally { shortcutOut = false }
                    return@launch
                }
                // A send leaves this device first — row up, and carried on disk — before the
                // draft stores let go of its text: a death between the composer clearing and
                // the write would otherwise leave the message in neither place (web
                // `rememberSend` answers synchronously, and the clears follow it).
                dispatchSend(awaitWindowStore(), next)
                // Sent content is not a draft (web `clearDraftsAfterSend` clears both stores).
                drafts?.let { runCatching { it.clear(sessionId) } }
                attachmentDrafts?.let { runCatching { it.clear(sessionId) } }
                draftSnapshots?.remove(sessionId)
            } finally {
                leaving -= 1
                queueTick.value += 1
            }
        }
    }

    /**
     * The screen is going away for good (holder `onCleared`, not a config
     * change). With drafts v2 wired the Ready uploads are referenced by the
     * persisted/carried draft and must survive; without it (tests/previews)
     * the v1 cleanup still discards them after a best-effort hub delete.
     */
    fun discardAttachments() {
        if (attachmentDrafts != null) attachments.discardAllKeepingUploads()
        else attachments.discardAllDetached()
    }

    /**
     * Bytes of one message attachment's inline preview, or null when the hub
     * has none (404), does not serve previews (an older hub), or the line
     * dropped the call: the bubble keeps its filename chip. Asked on demand
     * for the rows whose message page left the preview out (`hasPreview`, web
     * `fetchMessageAttachmentPreviewBlob`).
     */
    suspend fun attachmentPreviewBytes(messageId: String, attachmentId: String): ByteArray? = try {
        withContext(workerContext) {
            api.messageAttachmentPreview(sessionId, messageId, attachmentId).bytes
        }.takeIf { it.isNotEmpty() }
    } catch (cancellation: CancellationException) {
        throw cancellation
    } catch (_: Exception) {
        null
    }

    /**
     * Web `rehydrateAttachmentPreviews`: message pages leave large inline image
     * previews out (the hub marks those attachments `hasPreview`) so a pasted
     * screenshot is not re-downloaded with every page refetch. The CLI still
     * materialises the file on the runner from `previewUrl`, so anything that
     * re-sends a stored row — the failed row's retry — has to put the preview
     * back first, or the resent message would drop the image.
     *
     * Best effort, one fetch per stripped attachment: what cannot be fetched
     * back goes out as it is, as it would without a preview.
     */
    private suspend fun rehydrateAttachmentPreviews(
        messageId: String,
        attachments: List<AttachmentMetadata>?,
    ): List<AttachmentMetadata>? {
        if (attachments == null) return null
        val stripped = attachments.filter { it.hasPreview && it.previewUrl == null }
        if (stripped.isEmpty()) return attachments
        val previews = stripped.mapNotNull { attachment ->
            val bytes = attachmentPreviewBytes(messageId, attachment.id) ?: return@mapNotNull null
            attachment.id to AttachmentPolicy.dataUrl(attachment.mimeType, bytes)
        }.toMap()
        if (previews.isEmpty()) return attachments
        return attachments.map { attachment ->
            previews[attachment.id]?.let { attachment.copy(previewUrl = it) } ?: attachment
        }
    }

    /**
     * Tap-to-retry on a failed optimistic row: the send goes out again with
     * the same localId, behind what is on its hands (web `retryMessage`).
     */
    fun retryFailedMessage(localId: String) {
        // A send to a session that is not live is refused while one is on its hands; a live one queues.
        if (composerLocked()) return
        // A copy kept for an edit, with the original's fate still unknown from the hub: not yet —
        // a retry would send the same prompt twice (web `sendIsAwaitingCancel`).
        if (isAwaitingCancel(localId)) return
        forgetSendFailure(localId)
        retried += localId
        scope.launch {
            val store = awaitWindowStore()
            val row = store.state.value.messages
                .firstOrNull { it.localId == localId && it.status == MessageStatus.Failed }
                ?: return@launch
            val payload = sendPayloadOf(row) ?: return@launch
            // What the row's files lost on their way to this page is fetched
            // back before the retry leaves (web `hydrateRetry`) — before the
            // outbox entry is written, so a process that comes after the
            // restart still finds the whole request.
            val attachments = rehydrateAttachmentPreviews(row.id, payload.attachments)
            // Its entry takes its place at the end of the line, behind what was typed since
            // (web `putSendBehindTheLine`): that is where the wire posts it, and where a
            // process that comes after a restart finds it.
            sendOutbox?.putBehindTheLine(sessionId, localId)
            dispatchSend(
                store,
                SendAttempt(
                    localId = localId,
                    request = SendMessageRequest(
                        text = payload.text,
                        localId = localId,
                        // A retry cannot prove the original turn is still live —
                        // steer degrades to queue (web `getRetryDeliveryMode`).
                        deliveryMode = "queue",
                        attachments = attachments,
                        scheduledAt = row.wire.scheduledAt,
                    ),
                    createdAt = now(),
                    repeated = true,
                    live = currentSessionState().active,
                    composerTouch = composerTouches.get(),
                    scheduleRevision = pendingScheduleRevision.get(),
                ),
            )
        }
    }

    private val sendFailuresState = MutableStateFlow<Map<String, String>>(emptyMap())

    private val sendResumeFailuresState = MutableStateFlow<Map<String, ResumeFailure>>(emptyMap())
    private val composerSendErrorState = MutableStateFlow<ComposerSendError?>(null)

    /** Why each failed send failed, by local id (web `sendFailures`): what its row says after the word for it. */
    val sendFailures: StateFlow<Map<String, String>> = sendFailuresState.asStateFlow()

    /**
     * Of the sends that could not make their session come back, what kept it (web `resumeFailure`'s `code`),
     * by local id: the row then says the page's own sentence for it (`ResumeFailure.message`) after "Not sent".
     */
    val sendResumeFailures: StateFlow<Map<String, ResumeFailure>> = sendResumeFailuresState.asStateFlow()

    /**
     * The line over the composer about a send that went back to it (web
     * `ComposerSendError`, `data-testid="composer-send-error"`): null when no
     * send is back in the composer — the last one went, none was made, or the
     * failed one stays in the thread as a row, which says it itself. `words` is
     * what it says — the page's sentence of the send's [ResumeFailure], else
     * what the error said (web `classifySendError`) — and
     * [ComposerSendError.reopen] is offered while the hub refused the send
     * itself as `session_inactive` and the session can come back (web: the
     * line's action).
     */
    val composerSendError: StateFlow<ComposerSendError?> = composerSendErrorState.asStateFlow()

    /**
     * Marks the row failed, and keeps why for its row to say (web `keepSendFailure`):
     * what the hub said, in its own words, without the envelope (`apiErrorMessage`);
     * a line failure in the line's own words.
     */
    private suspend fun failSend(store: MessageWindowStore, localId: String, error: Exception?) {
        val reason = error?.let { apiErrorMessage(it, it.message.orEmpty()) }?.takeIf { it.isNotBlank() }
        sendFailuresState.value = if (reason != null) sendFailuresState.value + (localId to reason) else sendFailuresState.value - localId
        store.updateStatus(localId, MessageStatus.Failed)
    }

    private fun forgetSendFailure(localId: String) {
        sendFailuresState.value = sendFailuresState.value - localId
        sendResumeFailuresState.value = sendResumeFailuresState.value - localId
    }

    /**
     * A resume that was to precede a send did not happen (web `resolveSessionId`'s
     * catch): the toast says what kept it from happening, and the send's row, if it
     * stays one, says the page's sentence for it — not the line's message.
     */
    private fun sayResumeFailed(failure: ResumeFailure, localId: String) {
        notice(ChatNotice.ResumeFailed(failure))
        sendResumeFailuresState.value = sendResumeFailuresState.value + (localId to failure)
    }

    /**
     * Web `onError`'s composer-restore path (`useSendMessage.ts`; the restore in
     * `HappyComposer.tsx`). A send that left this composer for a session that was
     * not live, or that the hub just refused as `session_inactive`, and failed,
     * goes back to the composer when the composer is still the one it left: its row
     * leaves the thread, its text and its schedule are put back, and the line over
     * the composer says what kept the message ([words], with Reopen when [reopen]).
     * Nothing is asked of the hub for the row (as on the web).
     *
     * False, and the send stays where it is as a failed row with nothing over the
     * composer, where the web keeps one: a retry, which left no composer; one the
     * user stopped meanwhile, whose row is already gone; a send
     * the watchdog had given up on, whose row has said "Not sent" a while; one
     * with files, whose preview lives on the row; one to a session that was live
     * (the composer was free meanwhile and may hold the next message) — unless
     * the hub refused it as `session_inactive` and nothing was typed behind it;
     * a screen that is gone for good (there is no composer to hand it back to,
     * and no draft would be saved: on the web the outbox keeps it until a page
     * brings it back as its row); and one whose composer was touched since or
     * holds something: a draft, a file or a pick there is the user's (web
     * `keepFailedSend`, and its line goes: `onClearSendError`).
     */
    private suspend fun handBackToTheComposer(
        store: MessageWindowStore,
        next: SendAttempt,
        words: SendErrorWords,
        reopen: Boolean,
        refusedInactive: Boolean,
        leaving: Boolean = false,
    ): Boolean {
        if (leaving || !scope.isActive || next.stopped || next.repeated || next.gaveUp || !next.request.attachments.isNullOrEmpty()) return false
        if (next.live && !(refusedInactive && synchronized(typedBehind) { typedBehind.isEmpty() })) return false
        if (next.composerTouch != composerTouches.get() || next.scheduleRevision != pendingScheduleRevision.get() || !composerIsEmpty()) return false
        store.removeMessage(next.localId)
        forgetSendFailure(next.localId)
        setComposerText(next.request.text)
        next.request.scheduledAt?.let { setPendingSchedule(PendingSchedule.Absolute(it)) }
        // The composer has the text where a death can see it too: the draft store is written
        // now, not on its debounce — the outbox is let go of only after that, and a death
        // before the write brings the message back as its failed row instead of losing it
        // (web keeps the entry until the composer is seen to hold it, `restoredHandedSend`).
        runCatching { drafts?.save(sessionId, next.request.text) }
        draftJob?.cancel()
        composerSendErrorState.value = ComposerSendError(words = words, reopen = reopen)
        return true
    }

    /** What the line over the composer says of a failure that is no resume's (web `classifySendError`): what the error said, else the page's fallback. */
    private fun ownWords(error: Exception?): SendErrorWords = SendErrorWords.Own(error?.let { apiErrorMessage(it, "") })

    /**
     * The request failed. False once its row says so — "Not sent" with why.
     * True when that would be a lie: the hub echoed the row, or the agent
     * already took it, so the message is the hub's whatever became of the
     * answer. Marked failed, the row would offer a retry while the agent
     * answered (web `onError`). A row the watchdog had already given up on is
     * put back to what the hub has.
     */
    private suspend fun failedSend(store: MessageWindowStore, localId: String, error: Exception?): Boolean {
        val row = store.state.value.messages.firstOrNull { it.localId == localId }
        if (row != null && (row.invokedAtOrNull != null || row.id != localId)) {
            if (row.invokedAtOrNull == null) store.updateStatus(localId, acceptedStatus(localId))
            return true
        }
        failSend(store, localId, error)
        return false
    }

    /** ✕ on a failed send (web `dismiss` of a failed row): its row is nowhere but here, and goes. */
    fun dropFailedMessage(localId: String) {
        scope.launch {
            val store = awaitWindowStore()
            val row = store.state.value.messages
                .firstOrNull { it.localId == localId && it.status == MessageStatus.Failed }
                ?: return@launch
            if (queuedOpPending.value) return@launch
            removeFailedRow(store, row)
        }
    }

    /**
     * Web `removeFailedRow`. A failed row is the user's only copy of its message, and it is
     * this device's to remove. The request may have failed after all on the way, though, so
     * what the hub may still be holding is told of the cancel at once, by local id, and
     * remembered until the hub has answered for it. A copy kept for an edit of a stopped send
     * was never sent, and is simply let go of.
     */
    private suspend fun removeFailedRow(store: MessageWindowStore, row: WindowMessage) {
        val localId = row.localId ?: row.id
        // A retry of this message still on this device is stopped first, as ✕ does.
        val stopped = stopSend(localId)
        forgetSendFailure(localId)
        // Dropped by the user's hand: the outbox need not carry it any more (web `dropFailedRow`).
        sendOutbox?.forget(sessionId, localId)
        store.removeMessage(row.id)
        val ledger = abortedSends?.ledger ?: return
        if (ledger.keptOf(localId) != null) {
            ledger.letGoOfKept(sessionId, localId)
            return
        }
        if (row.localId != null && row.id == row.localId) {
            ledger.mark(sessionId, localId, again = localId in retried || stopped == Stopped.ABORTED_AGAIN || stopped == Stopped.DROPPED_AGAIN)
            tellTheHubOf(localId)
        }
    }

    /**
     * ✎ on a failed send (web `edit` of a failed row): its text goes back to
     * the composer — only into an empty one, a draft already there is the
     * user's — and the row goes.
     */
    fun editFailedMessage(localId: String) {
        scope.launch {
            val store = awaitWindowStore()
            val row = store.state.value.messages
                .firstOrNull { it.localId == localId && it.status == MessageStatus.Failed }
                ?: return@launch
            if (queuedOpPending.value) return@launch
            // The text only goes back into an empty composer: a draft, a file or a schedule
            // already there is the user's.
            if (!composerIsEmpty()) {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.QueuedEditKeptDraft))
                return@launch
            }
            // A copy kept for an edit, with the original's fate still unknown from the hub: not yet.
            if (isAwaitingCancel(localId)) return@launch
            val text = sendPayloadOf(row)?.text ?: return@launch
            val hasServerEcho = row.localId == null || row.id != row.localId
            if (!hasServerEcho) {
                removeFailedRow(store, row)
                setComposerText(text)
                return@launch
            }
            // The hub echoed this row, so the request was committed after all: it has to go there
            // first, or the edited message would be sent twice. A retry still on this device is
            // stopped first, as ✕ does; one that was on the wire is the reconciler's to settle, and
            // nothing is handed back here meanwhile (web `handleEdit` of a failed row).
            val stopped = stopSend(localId)
            if (stopped != null) return@launch
            when (cancelQueuedInternal(row, announce = false)) {
                "cancelled" -> {
                    abortedSends?.ledger?.letGoOfKept(sessionId, localId)
                    setComposerText(text)
                }
                "invoked" -> notice(ChatNotice.SendEditAlreadyInvoked)
                "busy" -> notice(ChatNotice.SendEditBusyNotRestored)
                else -> Unit
            }
        }
    }

    /** Failed rows sent again from this screen, by local id: a cancel of one is for a message that may be on its way twice. */
    private val retried: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /**
     * Local ids whose POST was cancelled by the 10 s send watchdog (web `stalledSends`):
     * if the hub had already accepted the bytes and echoes a stored row (`id != localId`)
     * over SSE afterwards, heal its inherited `Failed` badge back to `Sent`/`Queued`.
     */
    private val stalledLocalIds: MutableSet<String> = ConcurrentHashMap.newKeySet()

    private class SendPayload(val text: String, val attachments: List<AttachmentMetadata>?)

    /** Extract text + attachments from an optimistic user row's wire content. */
    private fun sendPayloadOf(row: WindowMessage): SendPayload? {
        val inner = row.wire.content.objOrNull?.get("content").objOrNull ?: return null
        val text = inner["text"].stringOrNull ?: return null
        val attachments = inner["attachments"].arrayOrNull?.let { array ->
            runCatching {
                HapiJson.decodeFromJsonElement(ListSerializer(AttachmentMetadata.serializer()), array)
            }.getOrNull()
        }?.takeIf { it.isNotEmpty() }
        return SendPayload(text, attachments)
    }

    /**
     * The sends of this conversation, posted one request at a time, in the
     * order typed (web `SendPipeline`, `pump`, and what follows a send in
     * `useSendMessage.ts`). Every row goes up the moment it is sent; the
     * message typed behind another waits here until the agent has taken the
     * one before it, or [SEND_ORDERING_GRACE_MS] has passed: the CLI hands
     * the agent every prompt waiting in its queue as one turn, so two posted
     * back to back can both be in that queue before the turn starts, and
     * reach the agent as a single prompt.
     *
     * The queue is [typedBehind], taken from its front — so a send found in
     * outbox recovery, which goes ahead of anything typed since (web
     * `sentAgain`), is posted first even when it was dispatched while another
     * was already waiting. [sendQueue] is only the wire's wakeup: every
     * dispatch sends one, and each drains the queue as far as it goes.
     */
    private suspend fun runTheWire() {
        try {
            while (true) {
                // The outbox's recovery holds the wire while it asks the hub about what a
                // process before left (web `pipeline.recovery`): nothing this chat sends is
                // posted until it has answered, and what that process sends again — already
                // waiting at the front — goes out ahead of what was typed since. Awaited
                // BEFORE the front is taken, or a send pulled while the hub was being asked
                // would post ahead of the recovery's own.
                outboxRecoveryGate?.await()
                val next = synchronized(typedBehind) { typedBehind.removeFirstOrNull() } ?: break
                queueTick.value += 1
                if (next.stopped) {
                    // Dropped while it waited here: whoever waits on its answer is told it did not go.
                    next.settled.complete(false)
                    continue
                }
                wire.value = next
                val store = awaitWindowStore()
                // A fresh attempt (first send or retry) retires the send-failure reopen card; a repeat
                // inactive failure re-raises it in [resumeAndRetry].
                sendReopenFailure.value = false
                var taken = false
                try {
                    taken = post(store, next)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Exception) {
                    // Nothing of a send is left to chance: what went wrong with it is its row's to say.
                    failSend(store, next.localId, error)
                    // And the outbox carries it as the failed one it now is.
                    sendOutbox?.markFailed(sessionId, next.localId, outboxFailureReason(error))
                } finally {
                    wire.value = null
                    queueTick.value += 1
                    next.settled.complete(taken)
                }
                // Web `SessionChat.tsx` `setForceScrollToken` in `handleSend`: the
                // composer's own send, once the hub has taken it, brings the reader
                // back to the tail — also from a stretch of history, where the row it
                // is about to show is not on screen. Nothing else moves the viewport
                // on a send: a message the agent (or anyone else) writes lands where
                // the reader is, and a retry or a replay left no composer.
                if (taken && next.fromComposer) jumpToLatest()
                // What follows a send that reached the hub: the next one waits for the agent to take it.
                // One that did not reach it, or was stopped here, holds nobody.
                if (taken && !next.stopped && next.request.scheduledAt == null) holdTheQueueFor(store, next)
            }
        } finally {
            // The screen is gone for good, its scope with it. A request out was never the screen's:
            // it goes on, and what was typed behind goes out too, each after the one before it
            // (web: the page's mutation outlives the page, and the outbox sends the rest).
            withContext(NonCancellable) { finishWhatIsLeft() }
        }
    }

    /**
     * While outbox recovery asks the hub about what a process before this one left: nothing
     * else is posted (web `pipeline.recovery`). Completed — and cleared — when recovery is
     * done; the screen going for good leaves the hold behind (web: the unmounting page
     * releases the wire, [finishWhatIsLeft] sends the rest).
     */
    @Volatile private var outboxRecoveryGate: CompletableDeferred<Unit>? = null

    /**
     * A send leaves this device (web `dispatchSend`): its row goes up here and now, before
     * anything is asked of the hub. [ahead]: one sent again by outbox recovery, which goes out
     * before anything typed since this chat opened (web `sentAgain`).
     */
    private suspend fun dispatchSend(store: MessageWindowStore, next: SendAttempt, ahead: Boolean = false) {
        // Wire constraint (SendMessageRequestSchema): scheduled sends exclude attachments (and steer).
        // No Android surface can produce the combo today — this trips loudly if a scheduled-send UI
        // ever forgets it.
        check(next.request.scheduledAt == null || next.request.attachments.isNullOrEmpty()) {
            "scheduled sends cannot carry attachments"
        }
        forgetSendFailure(next.localId)
        if (next.repeated) {
            // A retry keeps the row it already has, and takes its place at the end of the line — where
            // the thread shows it too (web `putSendBehindTheLine`): its time is the moment it is sent
            // again. One whose row is gone — the window lost it, or it was replayed from the outbox —
            // gets a fresh one, as any send does (web: `findMessageByLocalId === null` appends).
            val row = store.state.value.messages.firstOrNull { it.localId == next.localId }
            if (row == null) {
                store.appendOptimistic(
                    localId = next.localId,
                    text = next.request.text,
                    attachments = next.request.attachments,
                    scheduledAt = next.request.scheduledAt,
                    deliveryMode = next.request.deliveryMode ?: "queue",
                    createdAt = next.createdAt,
                )
            } else {
                store.appendOptimistic(row.copy(wire = row.wire.copy(createdAt = next.createdAt), status = MessageStatus.Sending))
            }
        } else {
            store.appendOptimistic(
                localId = next.localId,
                text = next.request.text,
                attachments = next.request.attachments,
                scheduledAt = next.request.scheduledAt,
                deliveryMode = next.request.deliveryMode ?: "queue",
                createdAt = next.createdAt,
            )
        }
        // Until the hub answers, this device is the only one holding the message: it is kept
        // here, and on disk when this returns, before its request may leave (web
        // `rememberSend`). Said again — a retry, or one found in the outbox — it stays where it
        // was in the line, and what its earlier attempt left here stays with it. Nothing is
        // dropped to make room for a new one: a full outbox refuses it instead, the composer's
        // own guard outrun by a breath (two sends racing the check).
        val carried = sendOutbox?.remember(
            OutboxSendInput(
                sessionId = sessionId,
                text = next.request.text,
                localId = next.localId,
                createdAt = next.createdAt,
                attachments = next.request.attachments,
                scheduledAt = next.request.scheduledAt,
                deliveryMode = next.request.deliveryMode ?: "queue",
                live = next.live,
            ),
        )
        if (sendOutbox != null && carried == false) {
            if (next.fromComposer && composerIsEmpty()) {
                // The composer was cleared a breath ago and holds nothing of the user's since:
                // the text goes back to it, and the row goes (web's kept variant).
                setComposerText(next.request.text)
                store.removeMessage(next.localId)
                notice(ChatNotice.SendOutboxFull(kept = true))
            } else {
                // Nothing can take the text back: the row stays as a failed one, to be retried
                // once room is made (web's not-sent variant).
                store.updateStatus(next.localId, MessageStatus.Failed)
                notice(ChatNotice.SendOutboxFull(kept = false))
            }
            next.settled.complete(false)
            return
        }
        synchronized(typedBehind) {
            if (next.repeated) {
                val iter = typedBehind.iterator()
                while (iter.hasNext()) {
                    val queued = iter.next()
                    if (queued.localId == next.localId && !queued.stopped) {
                        queued.stopped = true
                        iter.remove()
                    }
                }
            }
            if (ahead) {
                // Keep recovered sends in their own order while still ahead of anything typed since.
                if (typedBehind.firstOrNull()?.repeated == true) typedBehind.addLast(next) else typedBehind.addFirst(next)
            } else {
                typedBehind.addLast(next)
            }
        }
        queueTick.value += 1
        sendQueue.trySend(next)
        if (pipeline?.isActive != true) pipeline = scope.launch { runTheWire() }
    }

    /**
     * The send's request goes out. True once the hub has the message; false
     * when it was stopped here or never reached the hub — its row then says
     * "Not sent" with why, or is gone. With [leaving] there is no screen left
     * to resume a session that is no longer live: the row says that instead.
     */
    private suspend fun post(store: MessageWindowStore, next: SendAttempt, leaving: Boolean = false): Boolean = withContext(NonCancellable) {
        // Not this screen's to interrupt: once its request is out, what becomes of it is read and put on
        // its row — the screen that sent it may close meanwhile. (✎ and ✕ stop it by other means: they
        // abort the request itself.)
        val localId = next.localId
        try {
            val taken = putOnTheWire(store, sessionId, next.request, next)
            next.answer {
                when {
                    // Stopped while its request was out: its row is gone and the ledger of stopped sends has it.
                    next.stopped -> false
                    // The hub took nothing in: it had been told of a cancel for a message of this id before
                    // this request arrived. The row goes as it does for a cancel, and nothing is left to carry.
                    !taken -> {
                        sendOutbox?.forget(next.entrySession ?: sessionId, localId)
                        store.removeMessage(localId)
                        false
                    }
                    else -> {
                        store.updateStatus(localId, acceptedStatus(next))
                        // A send that went clears the composer's line about the last one (web `onSuccess`).
                        composerSendErrorState.value = null
                        // A copy kept for an edit, now sent under its own id: nothing is left to keep.
                        if (next.repeated && abortedSends?.ledger?.keptOf(localId) != null) {
                            abortedSends?.ledger?.letGoOfKept(sessionId, localId)
                        }
                        // The hub has the message now: it is no longer this device's to carry (web
                        // `forgetSend`).
                        sendOutbox?.forget(next.entrySession ?: sessionId, localId)
                        true
                    }
                }
            }
        } catch (cancellation: CancellationException) {
            // The request was aborted — either by the user (next.stopped) or by the
            // 10 s send watchdog (next.gaveUp); the pipeline itself is not cancelled in here.
            // If the hub already echoed the row via SSE before the watchdog cancelled the
            // stalled HTTP call, preserve the echoed row as sent/queued.
            next.answer {
                if (!next.stopped && next.gaveUp) {
                    val existing = store.state.value.messages.firstOrNull { it.localId == localId }
                    if (existing != null && existing.id != localId) {
                        sendOutbox?.forget(next.entrySession ?: sessionId, localId)
                        store.updateStatus(localId, acceptedStatus(next))
                        return@answer true
                    }
                }
                false
            }
        } catch (error: Exception) {
            if (next.stopped) next.answer { false }
            else if (error.isSessionInactive() && !leaving) resumeAndRetry(store, next)
            else next.answer {
                // True: the hub had it after all, and it is no failure. False: its row says "Not sent" with
                // why — and, to a session that was not live, the text goes back to the composer as the web's does.
                val hadItAfterAll = failedSend(store, localId, error)
                if (!hadItAfterAll) {
                    // The row is the user's only copy now: it is carried here, as a failed one, so that a
                    // process death meanwhile does not lose it (web `markSendFailed`).
                    sendOutbox?.markFailed(next.entrySession ?: sessionId, localId, outboxFailureReason(error))
                    if (handBackToTheComposer(store, next, words = ownWords(error), reopen = false, refusedInactive = false, leaving = leaving)) {
                        // The composer has the text now — and the draft store is written with it
                        // before the outbox lets go of it, or a death inside the debounce would
                        // leave it in neither place (web `restoredHandedSend`).
                        sendOutbox?.forget(next.entrySession ?: sessionId, localId)
                    }
                } else {
                    sendOutbox?.forget(next.entrySession ?: sessionId, localId)
                }
                hadItAfterAll
            }
        }
    }

    /** Why a failed send failed, for the outbox to carry with it (web `markSendFailed`'s reason). */
    private fun outboxFailureReason(error: Exception?): String =
        error?.let { apiErrorMessage(it, it.message.orEmpty()) }?.trim().orEmpty()

    /**
     * Web `SEND_WATCHDOG_MS`: a POST that never settles would leave its row
     * spinning and block every subsequent message in this session until the
     * 60 s socket read timeout. Ten seconds after its request went out with no
     * answer, the row is told it was not sent ([SendAttempt.sayItIsNotSent])
     * and the in-flight request is cancelled (`next.call?.cancel()`) so the
     * pipeline unblocks immediately for queued messages and manual retries.
     * Nothing when there is no screen left whose row it could turn: what waits
     * then goes out unseen ([finishWhatIsLeft]).
     */
    private fun watchForAStall(store: MessageWindowStore, next: SendAttempt, entrySession: String = sessionId): Job? {
        if (!scope.isActive) return null
        return scope.launch {
            delay(SEND_WATCHDOG_MS)
            if (next.sayItIsNotSent(store)) {
                stalledLocalIds += next.localId
                // The row says it was not sent; what became of the message is not known, so the
                // send is carried here as a failed one with no reason (web: the watchdog's own
                // branch of `onError`, `markSendFailed(…, '')`).
                sendOutbox?.markFailed(entrySession, next.localId, "")
                next.call?.cancel()
            }
        }
    }

    /**
     * One request, out for good once it has started (web `fetch(…, { keepalive: true })`):
     * it is this screen's no longer than it takes, and ✎ and ✕ abort it while it is this device's to stop.
     * Its row is watched while it is out ([watchForAStall]).
     */
    private suspend fun putOnTheWire(store: MessageWindowStore, target: String, request: SendMessageRequest, next: SendAttempt): Boolean {
        // The request-time timing is captured as the request actually leaves
        // (web `onMutate` fires when the mutation starts, not when a message
        // typed behind another was composed): a send enqueued while the
        // agent was idle, whose request only goes out after the one before it
        // started a turn, is "queued" by what was true at its leave — and
        // never by the busy word the answer races, since the hub reports a
        // session as thinking from the moment a message is queued on it.
        noteRequestTiming(next)
        // Its request is about to leave this device, and this must be on disk before it does:
        // a process dying between the two would leave the send looking like no request of it
        // had ever left, and the recovery after it would post the message again without asking
        // the hub first (web `markSendAttempted`, before `fetch`).
        sendOutbox?.markAttempted(target, next.localId)
        val call = wireScope.async { api.postMessage(target, request) }
        next.call = call
        // Stopped in the ticks between its request starting and its handle being noted.
        if (next.stopped) call.cancel()
        val watchdog = watchForAStall(store, next, target)
        return try {
            call.await()
        } finally {
            next.call = null
            // Answered, or over with: what becomes of it now is put on its row (web: the timer is
            // cleared first thing in `onSuccess` and `onError`).
            watchdog?.cancel()
        }
    }

    /**
     * A message has reached the hub: the next one typed behind it now waits
     * until the agent has taken this one (web `holdTheQueueFor`,
     * `frontIsSettled`). The window says when that happens, and the timer
     * says when to stop waiting; a chat that closes lets it go at once.
     */
    private suspend fun holdTheQueueFor(store: MessageWindowStore, next: SendAttempt) {
        withTimeoutOrNull(SEND_ORDERING_GRACE_MS) {
            combine(store.state, frontTick) { _, _ -> frontReleased || theAgentIsDoneWith(store, next) }.first { it }
        }
    }

    /** Nothing more waits on the message: the agent took it, it can never be given, or it went without a trace. */
    private fun theAgentIsDoneWith(store: MessageWindowStore, next: SendAttempt): Boolean {
        if (next.stopped) return true
        val row = store.state.value.messages.firstOrNull { it.localId == next.localId } ?: return true
        return row.invokedAtOrNull != null || row.status == MessageStatus.Failed
    }

    /**
     * The screen gone for good with sends still typed behind another: the request out is already
     * answered for ([post] is not interrupted), and what waits goes out too, one after the other
     * (web: what was typed behind is the outbox's to send with the page that comes after).
     */
    private suspend fun finishWhatIsLeft() {
        val store = windowStore.value ?: return
        // The wire may still be busy with the request out: it goes on in its own right, and is awaited.
        wire.value?.let { out -> runCatching { out.settled.await() } }
        while (true) {
            val next = synchronized(typedBehind) { typedBehind.removeFirstOrNull() } ?: break
            queueTick.value += 1
            if (next.stopped || next.settled.isCompleted) continue
            val taken = try {
                post(store, next, leaving = true)
            } catch (error: Exception) {
                failSend(store, next.localId, error)
                // Its row stays as the failed one: the outbox carries it that way too, so a
                // process that comes after finds its failed row, not a send to make again.
                sendOutbox?.markFailed(sessionId, next.localId, outboxFailureReason(error))
                false
            }
            next.settled.complete(taken)
        }
    }

    /** Queued while a turn was already running when the request went out, sent otherwise (web `onMutate` → `acceptedStatus`). */
    private fun acceptedStatus(attempt: SendAttempt): MessageStatus =
        if (attempt.agentBusyWhenRequested && attempt.agentIdleEpochAtRequest == agentIdleEpoch.get()) {
            MessageStatus.Queued
        } else {
            MessageStatus.Sent
        }

    /**
     * The same verdict for a row whose attempt is gone (a heal path: the
     * request's answer was lost and the echo arrived by SSE/outbox). The
     * timing it left behind answers; with none — a process restart — the row
     * is sent, the milder wrong: a `messages-consumed` still stamps it when
     * the agent takes it.
     */
    private fun acceptedStatus(localId: String): MessageStatus {
        val timing = sendTimingByLocalId[localId] ?: return MessageStatus.Sent
        return if (timing.busyWhenRequested && timing.idleEpochAtRequest == agentIdleEpoch.get()) {
            MessageStatus.Queued
        } else {
            MessageStatus.Sent
        }
    }

    /**
     * Web `agentIdleEpochRef`: moved whenever this session is seen with its
     * agent idle. A session is "thinking" from the moment a prompt is queued
     * on it, by the hub's own grace, so its looking busy says nothing about
     * whether a turn was already running before a message arrived; whether
     * the agent has been seen idle since a request went out does.
     */
    private val agentIdleEpoch = AtomicLong(0L)

    /** The last thinking word this screen saw for the session ([agentIdleEpoch]'s input). */
    @Volatile private var lastSeenThinking: Boolean? = null

    /** Request-time timing of a send, kept by localId for the paths that outlive the attempt (web `onMutate` context). */
    private data class SendTiming(val busyWhenRequested: Boolean, val idleEpochAtRequest: Long)

    /** [SendTiming] by localId; bounded — a send of the same localId replaces its entry. */
    private val sendTimingByLocalId = LinkedHashMap<String, SendTiming>()

    /**
     * Records the request-time timing on [next] (and for the paths that
     * outlive the attempt, in [sendTimingByLocalId]) — the moment its request
     * leaves this device. Call from the leave itself, never from the enqueue.
     */
    private fun noteRequestTiming(next: SendAttempt) {
        val busy = currentSessionState().thinking
        val epoch = agentIdleEpoch.get()
        next.agentBusyWhenRequested = busy
        next.agentIdleEpochAtRequest = epoch
        synchronized(sendTimingByLocalId) {
            sendTimingByLocalId.remove(next.localId)
            sendTimingByLocalId[next.localId] = SendTiming(busy, epoch)
            while (sendTimingByLocalId.size > 64) {
                sendTimingByLocalId.remove(sendTimingByLocalId.keys.first())
            }
        }
    }

    /** Bumps [agentIdleEpoch] as the session is seen going idle (web `wasThinkingRef` logic). */
    private fun noteSessionThinking(thinking: Boolean?) {
        val previous = lastSeenThinking
        lastSeenThinking = thinking
        if (previous == true && thinking == false) agentIdleEpoch.incrementAndGet()
    }

    // ---------------------------------------------------------- the outbox --

    /** Whether a send is already on this device's hands: on the wire, or waiting for it (web `spokenFor`). */
    private fun spokenFor(localId: String): Boolean =
        wire.value?.localId == localId || synchronized(typedBehind) { typedBehind.any { it.localId == localId && !it.stopped } }

    /**
     * The conversation is opened: what a process before this one left in the outbox is dealt
     * with (web `recoverSends`). What was on its way goes out again, in the order it was sent;
     * what had failed comes back as its failed row, with what it failed by. A send whose
     * request had left a process before is not simply sent again — the hub is asked first what
     * became of it ([askBeforeReplaying]) — and the ones behind it wait with it, so that they
     * reach the agent in the order the user sent them.
     */
    private suspend fun recoverOutboxedSends(store: MessageWindowStore) {
        val outbox = sendOutbox ?: return
        outbox.whenLoaded()
        val sends = outbox.list(sessionId)
        if (sends.isEmpty()) return
        // The wire is the recovery's while it runs (web `pipeline.recovery`): the hub is asked
        // about each send whose request had left a process before, and nothing this chat sends
        // is posted until it has answered — what that process sends again goes ahead of
        // anything typed since (see [runTheWire]).
        val gate = CompletableDeferred<Unit>()
        outboxRecoveryGate = gate
        try {
            for (send in sends) {
                // Dealt with below, in their order and one after another.
                val failedReason = send.failed
                if (failedReason == null) continue
                val input = send.input
                if (spokenFor(input.localId)) continue
                val row = store.state.value.messages.firstOrNull { it.localId == input.localId }
                if (row != null && row.id != input.localId) {
                    // The hub's row: the hub had it after all. Left failed, it said "not sent" and
                    // offered a retry that could do nothing — it is set right, and it is no longer
                    // this device's to carry (web `rightRow`).
                    if (row.status == MessageStatus.Failed) {
                        store.appendOptimistic(row.copy(status = MessageStatus.Sent))
                    }
                    outbox.forget(sessionId, input.localId)
                    continue
                }
                // Its failed row: brought back, or put back as failed if the window kept it as
                // something on its way (the window restores a row that was like that).
                if (row == null) {
                    store.appendOptimistic(
                        buildOptimisticMessage(
                            localId = input.localId,
                            text = input.text,
                            createdAt = input.createdAt,
                            attachments = input.attachments,
                            scheduledAt = input.scheduledAt,
                            deliveryMode = input.deliveryMode,
                            status = MessageStatus.Failed,
                        ),
                    )
                } else {
                    store.updateStatus(input.localId, MessageStatus.Failed)
                }
                if (failedReason.isNotBlank()) {
                    sendFailuresState.value = sendFailuresState.value + (input.localId to failedReason)
                }
            }
            for (send in sends) {
                if (send.failed != null) continue
                try {
                    askBeforeReplaying(store, send)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (ignored: Exception) {
                    // One recovery question failing leaves the send carried: the next open asks again.
                }
            }
        } finally {
            if (outboxRecoveryGate === gate) outboxRecoveryGate = null
            gate.complete(Unit)
        }
    }

    /**
     * A send whose request had left a process before this one: the hub is asked what became of
     * it before it is sent again (web `askBeforeReplaying`). Had by the hub or taken by the
     * agent, it is not sent again, and what the window holds of the message stays; nor is one
     * sent again when the hub remembers a cancel of it, or when the ledger of stopped sends
     * says it was cancelled in flight — there what the window holds of it goes, the hub having
     * no row of it. Had by no one, it goes out again while it is young enough for a cancel of
     * it to be remembered were there one; once it is not, it comes back as a failed row, to be
     * retried by hand. A hub that cannot be asked is taken as having nothing: it cannot take
     * the send either, and the send fails its own way if it stays unreachable.
     *
     * A send whose request never left a process is not asked of the hub: nobody else can have
     * it. The ledger is read for it all the same, before it goes — and for every send again
     * once the hub has answered: the ledger is shared by the chats of this hub, and a cancel
     * made in another one while the hub was being asked stands here too.
     */
    private suspend fun askBeforeReplaying(store: MessageWindowStore, send: OutboxedSend) {
        val outbox = sendOutbox ?: return
        val input = send.input
        val localId = input.localId
        if (abortedSends?.ledger?.isAborted(sessionId, localId) == true) {
            dropRecovered(store, input)
            return
        }
        if (send.attemptedAt == null) {
            replayOutboxedSend(store, send)
            return
        }
        var state: app.hapi.protocol.wire.QueuedStateResponse? = null
        try {
            state = api.getQueuedState(sessionId, listOf(localId))
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (ignored: Exception) {
            // Not answered: as the hub having nothing, see above.
        }
        // The chat is gone, or the send is being seen to from somewhere else meanwhile.
        if (!scope.isActive || spokenFor(localId)) return
        if (outbox.list(sessionId).none { it.input.localId == localId }) return
        // Cancelled while the hub was being asked, in another chat of this hub.
        if (abortedSends?.ledger?.isAborted(sessionId, localId) == true) {
            dropRecovered(store, input)
            return
        }
        val hubHasIt = state != null && (
            localId in state.queuedLocalIds ||
                localId in state.indeterminateLocalIds ||
                state.invokedLocalMessages.any { it.localId == localId }
            )
        if (hubHasIt) {
            // The hub has the message: not this device's to carry any more. What the window
            // holds of it stays, whatever it is.
            outbox.forget(sessionId, localId)
            return
        }
        if (state != null && localId in state.cancelledBeforeArrivalLocalIds) {
            dropRecovered(store, input)
            return
        }
        if (now() - (send.attemptedAt ?: 0L) > SEND_REPLAY_MAX_AGE_MS) {
            // Too long after its request left to be sure that no one cancelled it on the way.
            bringBackFailed(store, input)
            outbox.markFailed(sessionId, localId, "")
            return
        }
        replayOutboxedSend(store, send)
    }

    /**
     * Not this device's to carry any more, and nothing of it the hub's: its row goes, whatever
     * the window still shows of it — the message was cancelled, or the hub remembers a cancel
     * of it and took nothing in (web `dropRecovered`).
     */
    private suspend fun dropRecovered(store: MessageWindowStore, input: OutboxSendInput) {
        sendOutbox?.forget(sessionId, input.localId)
        store.removeMessage(input.localId)
    }

    /** A send comes back as its failed row: brought back, or put back as failed if the window kept it as something on its way. */
    private suspend fun bringBackFailed(store: MessageWindowStore, input: OutboxSendInput) {
        val row = store.state.value.messages.firstOrNull { it.localId == input.localId }
        if (row == null) {
            store.appendOptimistic(
                buildOptimisticMessage(
                    localId = input.localId,
                    text = input.text,
                    createdAt = input.createdAt,
                    attachments = input.attachments,
                    scheduledAt = input.scheduledAt,
                    deliveryMode = input.deliveryMode,
                    status = MessageStatus.Failed,
                ),
            )
        } else if (row.id == input.localId) {
            store.updateStatus(input.localId, MessageStatus.Failed)
        }
    }

    /**
     * A send on its way again, as it went the first time: its row is back until the hub's echo
     * replaces it (web `replaySend`). Its place in the line is where the outbox had it, and
     * what its earlier attempt left there stays with it, so a process that dies again asks the
     * hub about it once more before sending it.
     */
    private suspend fun replayOutboxedSend(store: MessageWindowStore, send: OutboxedSend) {
        val input = send.input
        // Ahead: it was sent before anything typed since this chat opened, and goes out first
        // (web `sentAgain`).
        dispatchSend(
            store,
            SendAttempt(
                localId = input.localId,
                request = SendMessageRequest(
                    text = input.text,
                    localId = input.localId,
                    attachments = input.attachments,
                    scheduledAt = input.scheduledAt,
                    deliveryMode = input.deliveryMode,
                ),
                createdAt = input.createdAt,
                repeated = true,
                live = input.live,
            ),
            ahead = true,
        )
    }

    /**
     * `session_inactive` recovery (web `resolveSessionId` semantics,
     * `router.tsx`): one `POST /resume`, then retry the send against the id
     * the hub returns. A different id supersedes this session — seed the new
     * window from this one, migrate the draft, retarget the optimistic row,
     * and tell the screen to renavigate. Returns the retry's outcome.
     */
    private suspend fun resumeAndRetry(
        store: MessageWindowStore,
        next: SendAttempt,
    ): Boolean {
        val request = next.request
        val localId = next.localId

        /** The user stopped this send meanwhile: its row is gone, and nothing of it is kept as a failed one. */
        fun stoppedNow() = next.stopped

        // Web `resolveSessionId` refuses the resume before the POST when the
        // session can't come back (cursor store gone — #1084). Same surface
        // as a failed resume: row Failed + notice, no request sent.
        val detail = currentDetail()
        if (!inactiveSessionCanResume(
                active = false,
                metadata = detail?.metadata,
                userMessageCount = store.state.value.messages.count { !it.isQueuedForInvocation },
                cursorChatOnDisk = (cursorChatStoreProbe.value as? CursorChatStoreProbe.Loaded)?.onDisk,
            )
        ) {
            if (!stoppedNow()) next.answer {
                failSend(store, localId, null)
                // Kept as a failed one, with no reason of its own, until the composer is seen to
                // hold its text — or left as that failed row (web `markSendFailed`).
                sendOutbox?.markFailed(sessionId, localId, "")
            }
            // Web `resolveSessionId` throws its own `session_inactive` here, before any request: the composer
            // says so — the text comes back with the page's sentence and no Reopen (the session cannot come
            // back, as this check just said) — and nothing is asked of the hub, so there is no toast (web:
            // `useSendMessage`'s catch reports it to the composer only).
            sendResumeFailuresState.value = sendResumeFailuresState.value + (localId to ResumeFailure.SessionInactive)
            if (handBackToTheComposer(
                    store, next,
                    words = SendErrorWords.Resume(ResumeFailure.SessionInactive),
                    reopen = false,
                    refusedInactive = true,
                )
            ) {
                // The composer has the text now: the outbox lets go of it.
                sendOutbox?.forget(sessionId, localId)
            }
            return false
        }

        val targetSessionId = try {
            api.resumeSession(sessionId, currentDetail()?.permissionMode).sessionId
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (!stoppedNow()) next.answer {
                failSend(store, localId, error)
                // Kept as a failed one, with what the error said, until the composer is seen
                // to hold its text — or left as that failed row (web `markSendFailed`).
                sendOutbox?.markFailed(sessionId, localId, outboxFailureReason(error))
            }
            // The persistent reopen card (web: the inline error's action; the toast says the rest).
            sendReopenFailure.value = true
            val failure = resumeFailure(error)
            sayResumeFailed(failure, localId)
            // The web's two cases, by whether the session was live when the send left the composer: it was
            // not, and this resume is what did not happen — the line says so, with no action; it was, and
            // the hub refused the send itself as `session_inactive` — the line says that, with Reopen while
            // the session can come back (web `chat.sendError.sessionInactive` + `canOfferInactiveReopen`).
            val wasLive = next.live
            if (handBackToTheComposer(
                    store, next,
                    words = SendErrorWords.Resume(if (wasLive) ResumeFailure.SessionInactive else failure),
                    reopen = wasLive,
                    refusedInactive = true,
                )
            ) {
                // The composer has the text now: the outbox lets go of it.
                sendOutbox?.forget(sessionId, localId)
            }
            return false
        }

        val optimisticRow = store.state.value.messages.firstOrNull { it.localId == localId }
        var targetStore = store
        var entrySession = sessionId
        if (targetSessionId != sessionId) {
            messageWindows.seed(sessionId, targetSessionId)
            targetStore = messageWindows.open(targetSessionId)
            if (optimisticRow != null) {
                // Seeding copies rows across, but make the hand-off explicit:
                // the pending row must live in the target window only.
                targetStore.appendOptimistic(optimisticRow)
                store.removeMessage(localId)
            }
            carryComposerDraftsTo(targetSessionId)
            // A send belongs to the session it goes to (web: `input.sessionId` is the resumed
            // one): what is carried of it moves with it, as one move that keeps everything the
            // entry already carries — its attempt, its failure, its kept-from — so that
            // session's chat is the one a process death leaves it to.
            sendOutbox?.rekey(
                fromSessionId = sessionId,
                toSessionId = targetSessionId,
                localId = localId,
                input = OutboxSendInput(
                    sessionId = targetSessionId,
                    text = request.text,
                    localId = localId,
                    createdAt = next.createdAt,
                    attachments = request.attachments,
                    scheduledAt = request.scheduledAt,
                    deliveryMode = request.deliveryMode ?: "queue",
                    live = next.live,
                ),
            )
            entrySession = targetSessionId
        }

        // Resume succeeded: reflect activity locally, refresh the list row.
        sessionStore.updateDetailLocal(sessionId) { it.copy(active = true) }
        sessionStore.scheduleRefresh()

        var taken = false
        var hubTookNothing = false
        try {
            // Stopped by the user while the session was coming back: it does not go out. The session
            // it was to go to is the hub's to say of, whatever became of the message.
            if (!stoppedNow()) {
                taken = putOnTheWire(targetStore, targetSessionId, request, next)
                hubTookNothing = !taken
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (!stoppedNow()) taken = next.answer {
                val hadItAfterAll = failedSend(targetStore, localId, error)
                if (hadItAfterAll) sendOutbox?.forget(entrySession, localId)
                else sendOutbox?.markFailed(entrySession, localId, outboxFailureReason(error))
                hadItAfterAll
            }
        }
        if (hubTookNothing && !next.stopped) {
            next.answer {
                // The hub took nothing in: it had been told of a cancel for a message of this
                // id before the request arrived. The row goes as it does for a cancel, and
                // nothing of the message is carried (web `onSuccess`'s cancelledBeforeArrival).
                sendOutbox?.forget(entrySession, localId)
                targetStore.removeMessage(localId)
                false
            }
        }
        var accepted = false
        if (taken && !next.stopped) {
            next.answer {
                targetStore.updateStatus(localId, acceptedStatus(next))
                // The hub has the message now: it is no longer this device's to carry.
                sendOutbox?.forget(entrySession, localId)
                accepted = true
            }
        }
        if (targetSessionId != sessionId) {
            _events.tryEmit(ChatEvent.SessionSuperseded(targetSessionId))
        }
        return accepted
    }

    /**
     * The branch dialog's models (web `BranchConversationDialog`'s options): for Codex the machine's
     * list; for Claude the machine's list as the new-session form and the conversation's picker read
     * it — every row, each under its gateway, the ones this machine cannot use marked with the hub's
     * code of why, which the dialog puts in words. The list's own `default` row is left out: the
     * dialog has its own first row for the default, and the hub knows no model called `default` (a
     * branch never asks for one).
     */
    suspend fun loadBranchModels(agent: String): Result<List<BranchModelOption>> {
        val machineId = uiState.value.header.machineId ?: return Result.success(emptyList())
        return runCatching {
            withContext(workerContext) {
                if (agent == "codex") {
                    val res = api.getMachineCodexModels(machineId)
                    if (!res.success) error(res.error ?: "Failed to load models")
                    res.models.orEmpty().map { BranchModelOption(id = it.id, label = it.displayName) }
                } else {
                    val res = api.getMachineClaudeModels(machineId)
                    if (!res.success) error(res.error ?: "Failed to load models")
                    res.availableModels.orEmpty()
                        .filter { app.hapi.protocol.wire.branchRequestModel(it.value) != null }
                        .map { row ->
                            val disabled = row.available == false
                            BranchModelOption(
                                id = row.value,
                                label = row.displayName?.takeIf { d -> d.isNotBlank() } ?: row.value,
                                disabled = disabled,
                                group = row.sourceName,
                                disabledReason = if (disabled) row.unavailableReason else null,
                            )
                        }
                }
            }
        }
    }

    suspend fun branchConversation(request: app.hapi.protocol.wire.BranchConversationRequest) {
        val response = withContext(workerContext) {
            api.branchConversation(sessionId, request)
        }
        sessionStore.scheduleRefresh()
        _events.tryEmit(ChatEvent.SessionSuperseded(response.sessionId))
    }

    /**
     * The Stop button (web `handleAbort` → `stop.stop()`): the stop is its
     * own to run ([StopFlow]) — the notice is up at once, and what follows
     * the stop is not the button's to await. Does nothing while a stop is
     * under way.
     */
    fun abortSession() = stopFlow.stop()

    /**
     * The hub's side of a stop (P6s, web `AbortRestoreConsumer`): the
     * launcher's `abort-restore` event carries the words of the turn that was
     * interrupted, and those words go back into the composer the reader left
     * empty. The event is a composer side-effect, never a chat row, so this
     * runs where the normalized messages still hold it — the pipeline — and
     * hops to the composer's own thread to put the words there.
     *
     * An event the reader already answered (a user message after it) never
     * comes back; neither does one this view model already applied, and one
     * whose words would double a draft the reader is holding is left alone.
     */
    private fun reconcileAbortRestore(messages: List<NormalizedMessage>) {
        val event = abortRestorePrompt(messages) ?: return
        if (event.eventId in handledAbortRestores.value) return
        when (val verdict = abortRestoreVerdict(messages, handledAbortRestores.value, composerDraft.value.text)) {
            is AbortRestoreVerdict.Nothing -> {
                handledAbortRestores.value = handledAbortRestores.value + event.eventId
            }
            is AbortRestoreVerdict.KeptOut -> {
                // The reader's own draft stays; the line says the interrupted
                // prompt was not put back over it.
                handledAbortRestores.value = handledAbortRestores.value + verdict.prompt.eventId
                mutableInterruptedPrompt.value = InterruptedPromptNotice(restored = false)
            }
            is AbortRestoreVerdict.Restore -> uiScope.launch {
                // Read again on this thread: the composer may have been filled
                // between the pipeline's look and this hop.
                if (composerDraft.value.text.isNotBlank()) {
                    mutableInterruptedPrompt.value = InterruptedPromptNotice(restored = false)
                    return@launch
                }
                handledAbortRestores.value = handledAbortRestores.value + verdict.prompt.eventId
                replaceComposerTextRaw(verdict.prompt.text)
                persistComposerRestore(verdict.prompt.text)
                mutableInterruptedPrompt.value = InterruptedPromptNotice(restored = true)
            }
        }
    }

    /** The restored words are a draft like any other: the store and this session's snapshot both hold them. */
    private fun persistComposerRestore(text: String) {
        draftJob?.cancel()
        draftSnapshots?.set(sessionId, ComposerDraftSnapshot(text, attachments.draftRefs()))
        val store = drafts ?: return
        draftJob = scope.launch { runCatching { store.save(sessionId, text) } }
    }

    fun syncCodexFromDesktop() {
        val syncCall = onSyncCodex ?: return
        scope.launch {
            val detail = sessionStore.sessionDetail(sessionId).first() ?: return@launch
            val codexId = detail.metadata?.codexSessionId?.takeIf { it.isNotBlank() } ?: return@launch
            if (detail.active) return@launch
            try {
                val response = syncCall(
                    app.hapi.protocol.wire.CodexDesktopSyncRequest(
                        sessionIds = listOf(codexId),
                        cwd = detail.metadata?.path,
                        machineId = detail.metadata?.machineId,
                    ),
                )
                if (!response.success) {
                    notice(ChatNotice.SyncFailed(response.error))
                    return@launch
                }
                withContext(workerContext) {
                    runCatching { loadDetail() }
                    runCatching { windowStore.value?.syncTail() }
                }
                sessionStore.scheduleRefresh()
                notice(ChatNotice.CodexSynced((response.syncedCount ?: 1).toLong()))
            } catch (c: CancellationException) {
                throw c
            } catch (error: Exception) {
                notice(ChatNotice.SyncFailed(error.message))
            }
        }
    }

    fun syncPiFromLocal() {
        val syncCall = onSyncPi ?: return
        scope.launch {
            val detail = sessionStore.sessionDetail(sessionId).first() ?: return@launch
            val piId = detail.metadata?.piSessionId?.takeIf { it.isNotBlank() } ?: return@launch
            if (detail.active) return@launch
            try {
                val response = syncCall(
                    app.hapi.protocol.wire.PiImportSessionsRequest(
                        sessionIds = listOf(piId),
                        cwd = detail.metadata?.path,
                        machineId = detail.metadata?.machineId,
                    ),
                )
                val imported = response.results.firstOrNull { it.piSessionId == piId }
                val err = imported?.error
                if (err != null) {
                    when (err.code) {
                        "transcript_diverged" -> notice(ChatNotice.SyncPiDiverged)
                        "session_active" -> notice(ChatNotice.SyncPiActive)
                        else -> notice(ChatNotice.SyncFailed(err.message))
                    }
                    return@launch
                }
                if (imported == null) {
                    notice(ChatNotice.SyncFailed(response.error))
                    return@launch
                }
                withContext(workerContext) {
                    runCatching { loadDetail() }
                    runCatching { windowStore.value?.syncTail() }
                }
                sessionStore.scheduleRefresh()
                notice(ChatNotice.PiSynced(imported.appended ?: 0L))
            } catch (c: CancellationException) {
                throw c
            } catch (error: Exception) {
                notice(ChatNotice.SyncFailed(error.message))
            }
        }
    }

    /** The notice's "Force stop" — and its "Retry" once the hub could not: the hub is asked to end the session's process now. */
    fun forceStopSession() = stopFlow.force()

    /** A touch on the notice, or its time up: it is closed. The stop itself goes on. */
    fun dismissStopNotice() = stopFlow.dismiss()

    /** The notice's "Send": sends what is parked, and closes the notice. */
    fun sendParked() {
        stopFlow.dismiss()
        // The sender says why itself if it could not (a resume is the session's, and it has its own notice).
        scope.launch { sendParkedRows() }
    }

    // ---------------------------------------------------------- session ops --

    /**
     * `PATCH /sessions/:id` rename — optimistic name in the store, rolled
     * forward on failure. Suspending: the rename dialog waits for the hub's
     * answer and says a refusal itself (web `RenameSessionDialog`). The
     * request runs on the ViewModel's scope, so it outlives the dialog. A
     * blank name is no request; `null` is the dialog's cleared field on a
     * custom-named session: the name goes, the hub unlocks, and the
     * conversation's own auto title shows again (web `onRename(null, false)`).
     */
    suspend fun renameSession(name: String?, titleLocked: Boolean? = null) {
        val trimmed = name?.trim()
        // A blank name is no request (the dialog never hands one); `null` is the cleared field.
        if (trimmed != null && trimmed.isEmpty()) return
        runOnScope(scope) { sessionStore.renameSession(sessionId, trimmed, titleLocked) }
    }

    /**
     * `PATCH /sessions/:id {titleLocked}` — the rename dialog's padlock while
     * the name was left alone (web `onRename(undefined, titleLocked)`), with
     * the optimistic `metadata.titleLocked` the header reads the padlock off.
     */
    suspend fun setSessionTitleLock(titleLocked: Boolean) {
        runOnScope(scope) { sessionStore.setSessionTitleLock(sessionId, titleLocked) }
    }

    /** `POST /sessions/:id/title-suggestion` for the rename dialog's "Generate"; a failure is the dialog's to say. */
    suspend fun suggestSessionTitle(): String = sessionStore.suggestSessionTitle(sessionId)

    /**
     * `PATCH /sessions/:id/summary` — the rename dialog's save of a title it
     * generated (web `onUpdateSummary`), with the padlock's state when the
     * dialog sent it. Suspending, like [renameSession].
     */
    suspend fun updateSessionSummary(text: String, titleLocked: Boolean? = null) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        runOnScope(scope) { sessionStore.updateSessionSummary(sessionId, trimmed, titleLocked) }
    }

    /** `POST /sessions/:id/external-refs/upsert` — links or updates the primary GitHub PR. */
    suspend fun upsertExternalRef(ref: GithubPrExternalRef) {
        runOnScope(scope) { sessionStore.upsertExternalRef(sessionId, ref) }
    }

    /** `POST /sessions/:id/external-refs/remove-primary` — unlinks the primary GitHub PR. */
    suspend fun removePrimaryExternalRef() {
        runOnScope(scope) { sessionStore.removePrimaryExternalRef(sessionId) }
    }

    /** Explicit hub-owned `metadata.translateInput` wins; absent ⇒ the hub default (web parity). */
    private fun effectiveTranslateInput(explicit: Boolean?, hubDefault: Boolean): Boolean = explicit ?: hubDefault

    /** Best-effort feature discovery; a failure (or an older hub) leaves the toggle hidden. */
    private suspend fun loadFeatures() {
        try {
            val loaded = (refreshFeatures ?: api::getFeatures)()
            localFeatures.value = loaded
            val available = loaded.inputTranslationAvailable
            mutableInputTranslationAvailable.value = available
            mutableDeveloperMode.value = loaded.telemetryLevel > 0
            // Sessions without an explicit choice follow the hub default
            // (web parity). Independent fault tolerance: a failed
            // translate-default read must not skip what follows it.
            if (available) {
                translateInputByDefault.value = runCatching {
                    api.getPublicHubSettings().translateInputByDefault
                }.getOrDefault(false)
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // Hidden unless the session already has translation on.
        }
        if (sharedHubSettings == null) {
            // Without the shared flow (tests), the holder keeps its own
            // one-shot read; failures keep the toggle hidden.
            mutableShowSessionSummaryInChat.value = runCatching {
                api.getHubSettings()?.sessionSummaryInChat
            }.getOrNull() == true
        }
        // Separate from `/api/features`: an older hub without that route can still report `titleSuggestion` in `/health`.
        mutableTitleSuggestionAvailable.value = sessionStore.titleSuggestionAvailable()
    }

    /**
     * Flips hub-owned `metadata.translateInput` (`PATCH /sessions/:id`). On
     * success the cached detail is updated locally, then refetched (web
     * invalidates the session query); the session-updated SSE carries the
     * same truth. Failures (e.g. 400 without a provider) surface as
     * [ChatNotice.TranslateInputFailed].
     */
    fun toggleTranslateInput() {
        if (!translateTogglePending.compareAndSet(false, true)) return
        translateTogglePendingState.value = true
        val enabled = !effectiveTranslateInput(currentDetail()?.metadata?.translateInput, translateInputByDefault.value)
        scope.launch {
            try {
                api.setSessionTranslateInput(sessionId, enabled)
                sessionStore.updateDetailLocal(sessionId) { detail ->
                    detail.metadata?.let { detail.copy(metadata = it.copy(translateInput = enabled)) } ?: detail
                }
                try {
                    recheckSessionDetail()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    // The local update stands until SSE/next load brings server truth.
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.TranslateInputFailed(error.message)))
            } finally {
                translateTogglePending.set(false)
                translateTogglePendingState.value = false
            }
        }
    }

    /**
     * `DELETE /sessions/:id` — [ChatEvent.SessionDeleted] on success. A 409
     * (the session still active, or a job of its still running) and any other
     * refusal are the delete dialog's to say: it waits for the answer (web
     * `DeleteSessionDialog`). The request runs on the ViewModel's scope, so
     * it outlives the dialog, and a deleted session is left however early the
     * dialog was closed.
     *
     * A bot that lives in this conversation is archived with it, best-effort:
     * the conversation first, and only once it is gone — and only then does
     * the screen leave (web: `onSessionDeleted` runs after
     * `archiveBotAfterRemoval`), so a refusal of the bot's is still said
     * here, as a toast that never fails the delete that already succeeded.
     */
    suspend fun deleteSession() {
        deleteSession(botHomeChat.owningBot(sessionId))
    }

    /**
     * As [deleteSession], with the bot the confirmation actually named —
     * captured when it opened (web's hook closure holds it), `homeBot` read
     * by the dialog. Null means the confirmation said nobody lives in this
     * conversation, and then nothing is cascaded, even if the bot list lands
     * a linked bot in between: what the operator did not see named does not go.
     */
    suspend fun deleteSession(linkedBot: BotSummary?) {
        deleteSession(linkedBot, clearAttachedJobs = false)
    }

    /**
     * As [deleteSession], with the job-record clearing the row asked for
     * (tiann/hapi#1404): `clearAttachedJobs` is true when the row still holds
     * a `running` attached job. The store erases only the records that stopped
     * reporting (a live meter is the hub's to refuse, 2026-12-11 audit); false
     * — the web's "just delete" — lists nothing and lets the 409 flow say so.
     */
    suspend fun deleteSession(linkedBot: BotSummary?, clearAttachedJobs: Boolean) {
        runOnScope(scope) {
            if (!sessionOpPending.compareAndSet(expect = false, update = true)) return@runOnScope
            try {
                sessionStore.deleteSession(sessionId, clearAttachedJobs)
                archiveBotAfterSessionRemoval(linkedBot)
                _events.tryEmit(ChatEvent.SessionDeleted)
            } finally {
                sessionOpPending.value = false
            }
        }
    }

    /**
     * `POST /sessions/:id/archive` from the conversation's own header (web
     * `SessionHeader` Archive): suspending so its dialog waits for the hub's
     * answer, and running on [scope] so the store settles even if the dialog
     * leaves composition mid-flight — the same contract as [deleteSession].
     * The page stays on the session: the detail reload (and SSE truth
     * behind it) shows it archived, and the bot ledger that lived here goes
     * with the conversation, best-effort. A refusal of the archive is the
     * app's failure dialog's to say ([ChatNotice.ArchiveRefused]); a refusal
     * of the bot's, only a toast ([ChatNotice.BotArchiveFailed]).
     */
    suspend fun archiveSession() {
        archiveSession(botHomeChat.owningBot(sessionId))
    }

    /**
     * As [archiveSession], with the bot the confirmation actually named —
     * captured when it opened. Null means the confirmation said nobody lives
     * in this conversation, and then nothing is cascaded.
     */
    suspend fun archiveSession(linkedBot: BotSummary?) {
        runOnScope(scope) {
            if (!sessionOpPending.compareAndSet(expect = false, update = true)) return@runOnScope
            // The delete prompt of this session waits on the archive it can see.
            archivingSessions.update { it + sessionId }
            try {
                try {
                    sessionStore.archiveSession(sessionId)
                    archiveBotAfterSessionRemoval(linkedBot)
                    // Roll the open page forward to the archived state (web
                    // invalidates and refetches the session after archiving):
                    // best-effort — a failure here leaves SSE to bring truth.
                    try {
                        recheckSessionDetail()
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Exception) {
                    }
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Exception) {
                    notice(ChatNotice.ArchiveRefused(formatArchiveError(error), hubNeverAnswered(error)))
                    // The hub may have archived the session even though its
                    // answer never came back (web `useSessionActions` invalidates
                    // the session and the sessions list on error): reconcile the
                    // open page and the sidebar with server truth, best-effort —
                    // a refetch that fails says nothing new; the failure
                    // dialog already spoke.
                    try {
                        recheckSessionDetail()
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Exception) {
                    }
                    sessionStore.scheduleRefresh()
                }
            } finally {
                archivingSessions.update { it - sessionId }
                sessionOpPending.value = false
            }
        }
    }

    /**
     * Best-effort archive of the bot that lived in this conversation once it
     * was archived or deleted (web `archiveBotAfterRemoval`): a refusal is
     * only said — [ChatNotice.BotArchiveFailed], a toast naming the bot —
     * and never turns the removal that already succeeded into a failure.
     */
    private suspend fun archiveBotAfterSessionRemoval(bot: BotSummary?) {
        when (val outcome = botHomeChat.archiveAfterRemoval(bot)) {
            is BotArchiveAfterRemoval.Refused -> notice(ChatNotice.BotArchiveFailed(outcome.bot.name))
            BotArchiveAfterRemoval.NotLinked, BotArchiveAfterRemoval.Archived -> Unit
        }
    }

    /**
     * `POST /reopen` for an inactive session. A superseding id gets the same
     * treatment as the send-resume path: window seed + draft move +
     * [ChatEvent.SessionSuperseded]. 422 (metadata incomplete) surfaces via
     * [formatReopenError].
     */
    fun reopenSession(fromSendFailure: Boolean = false) {
        if (!sessionOpPending.compareAndSet(expect = false, update = true)) return
        reopenPendingState.value = true
        scope.launch {
            try {
                val response = sessionStore.reopenSession(sessionId)
                // Belt-and-braces: the detail flip to active hides the card via
                // derive() anyway; an explicit clear keeps stale flags from
                // resurfacing the card if the session later goes inactive again.
                sendReopenFailure.value = false
                // The composer's line went with its Reopen (web: the send error is cleared once the reopen lands).
                composerSendErrorState.value = null
                if (response.sessionId != sessionId) {
                    messageWindows.seed(sessionId, response.sessionId)
                    carryComposerDraftsTo(response.sessionId)
                    _events.tryEmit(ChatEvent.SessionSuperseded(response.sessionId))
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                if (fromSendFailure) {
                    // The card over a send that could not resume the session (web `reopenFromErrorAffordance`).
                    notice(ChatNotice.ResumeFailed(resumeFailure(error)))
                } else {
                    notice(ChatNotice.ReopenRefused(formatReopenError(error), hubNeverAnswered(error)))
                }
            } finally {
                sessionOpPending.value = false
                reopenPendingState.value = false
            }
        }
    }

    // ------------------------------------------------- restart this session --

    /** Opens the question the ⋮ menu's "Restart session" row asks (web `restart.ask`). */
    fun askRestart() {
        restartMachine?.ask(sessionId)
    }

    /**
     * The ⋮ menu was opened: ask the hub whether a run of every session is going
     * here, so the row can say why it is not offered (the web asks when its
     * confirm opens; a native menu is a long-press away, so it is asked there).
     */
    fun probeRestartRun() {
        restartMachine?.probeRun()
    }

    /** Closes the dialog; the hub's own work (if any) is its own. */
    fun dismissRestart() {
        restartMachine?.dismiss()
    }

    /**
     * Sends the ask, and asks again for the session's row and the list when the
     * session was restarted: the process under this conversation is a different
     * one now, and the page should not wait for the next poll to notice (web
     * `queryClient.invalidateQueries` on both keys).
     *
     * A refusal — 403/404/409/429 — is said by the dialog that asked, in the
     * operator's language and by the code the hub gave, and never as a toast:
     * `429 restart_too_soon` is a sentence about waiting.
     */
    fun startRestart() {
        val machine = restartMachine ?: return
        scope.launch {
            val answer = machine.start() ?: return@launch
            if (answer.outcome != SessionRestartOutcomes.RESTARTED) return@launch
            try {
                sessionStore.loadSessionDetail(sessionId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // The row is the hub's; a read that failed changes nothing of what the restart came to.
            }
            try {
                sessionStore.refresh()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // As above: the list is refreshed by the next event if this one did not land.
            }
        }
    }

    // ------------------------------------------------- history fork/rewind --

    /**
     * Re-answers an open fork/rewind preview when the source starts or stops
     * running (web `useForkFlow` thinking-edge refresh), so the shown boundary
     * never outlives the state it was computed from.
     */
    private fun startHistoryThinkingObserver() {
        historyThinkingObserver?.cancel()
        lastObservedThinking = currentDetail()?.thinking
        historyThinkingObserver = scope.launch {
            sessionStore.sessionDetail(sessionId)
                .map { it?.thinking }
                .distinctUntilChanged()
                .collect { thinking ->
                    val prev = lastObservedThinking
                    lastObservedThinking = thinking
                    if (prev == null || thinking == null || prev == thinking) return@collect
                    if (historyActionPending.value) return@collect
                    val current = historyPreview.value
                    val pending = pendingPreviewRequest
                    val legacy = historyDialog.value
                    if (current == null && pending == null && !historyPreviewLoading.value) return@collect
                    val intent = current?.intent?.let(HistoryIntent::ofWire) ?: pending?.first ?: when (legacy) {
                        is PendingHistoryAction.ForkCurrent -> HistoryIntent.CURRENT
                        is PendingHistoryAction.ForkAtMessage -> HistoryIntent.MESSAGE
                        is PendingHistoryAction.Rewind -> HistoryIntent.REWIND
                        null -> null
                    } ?: return@collect
                    val msgId = current?.messageLocalId ?: pending?.second ?: when (legacy) {
                        is PendingHistoryAction.ForkAtMessage -> legacy.messageLocalId
                        is PendingHistoryAction.Rewind -> legacy.messageLocalId
                        else -> null
                    }
                    fetchForkPreview(intent, msgId)
                }
        }
    }

    /**
     * Opens the fork-current preview (or legacy confirm dialog on older hubs).
     * Guarded the way the menu is: no dialog while a history action is in
     * flight, the agent is thinking, or the session is inactive / terminal-controlled.
     */
    @MainThread
    fun requestForkCurrent() {
        if (!historyRequestsAllowed(HistoryIntent.CURRENT)) return
        historyPreviewStale.value = false
        fallbackForkTarget.value = null
        fetchForkPreview(HistoryIntent.CURRENT, null)
    }

    /** Opens the fork-at-message preview (or legacy confirm dialog) for [messageLocalId]. */
    @MainThread
    fun requestForkAtMessage(messageLocalId: String) {
        if (!historyRequestsAllowed(HistoryIntent.MESSAGE)) return
        historyPreviewStale.value = false
        fallbackForkTarget.value = null
        fetchForkPreview(HistoryIntent.MESSAGE, messageLocalId)
    }

    /** Opens the rewind preview (or legacy confirm dialog) for [messageLocalId]. */
    @MainThread
    fun requestRewind(messageLocalId: String) {
        if (!historyRequestsAllowed(HistoryIntent.REWIND)) return
        historyPreviewStale.value = false
        fallbackForkTarget.value = null
        fetchForkPreview(HistoryIntent.REWIND, messageLocalId)
    }

    private fun fetchForkPreview(intent: HistoryIntent, messageLocalId: String?) {
        val seq = historyPreviewSeq.incrementAndGet()
        pendingPreviewRequest = intent to messageLocalId
        historyPreviewLoading.value = true
        historyPreviewError.value = null
        historyRefusal.value = null
        scope.launch {
            try {
                val response = withContext(workerContext) {
                    api.forkPreview(sessionId, intent.wire, messageLocalId)
                }
                if (seq != historyPreviewSeq.get()) return@launch
                pendingPreviewRequest = null
                lastFailedPreviewRequest = null
                historyDialog.value = null
                historyPreview.value = ForkPreviewUiState(
                    intent = intent.wire,
                    messageLocalId = messageLocalId,
                    response = response,
                    view = buildForkPreviewView(response),
                )
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                if (seq != historyPreviewSeq.get()) return@launch
                pendingPreviewRequest = null
                if (error is ApiError && currentDetail()?.metadata?.flavor == "dsh"
                    && (error.status == 404 || isDshHistoricalForkUnavailable(error))) {
                    // DSH historical fork has no token-less legacy confirm and
                    // no old-hub fallback: a 404 (no route / session gone) or
                    // the exact 409 refusals an older hub without the DSH
                    // branch answers close the flow and hide the entry for
                    // this session visit. Any other 409 stays visible.
                    historyPreview.value = null
                    historyDialog.value = null
                    dshHistoricalForkSuppressed.value = true
                } else if (error is ApiError && error.status == 404) {
                    // Older hub without `/fork-preview`: fall back to the legacy confirm dialog.
                    historyPreview.value = null
                    historyDialog.value = when (intent) {
                        HistoryIntent.CURRENT -> PendingHistoryAction.ForkCurrent
                        HistoryIntent.MESSAGE -> PendingHistoryAction.ForkAtMessage(messageLocalId.orEmpty())
                        HistoryIntent.REWIND -> PendingHistoryAction.Rewind(messageLocalId.orEmpty())
                    }
                } else {
                    historyPreview.value = null
                    historyDialog.value = null
                    lastFailedPreviewRequest = intent to messageLocalId
                    historyPreviewError.value = ForkPreviewErrorUi(
                        intent = intent.wire,
                        refusal = dialogRefusal(error),
                        canRetry = error !is ApiError,
                    )
                }
            } finally {
                if (seq == historyPreviewSeq.get()) {
                    pendingPreviewRequest = null
                    historyPreviewLoading.value = false
                }
            }
        }
    }

    /** Re-runs the preview request that produced [ConversationHistoryUi.previewError]. */
    @MainThread
    fun retryForkPreview() {
        if (historyPreviewLoading.value || historyActionPending.value) return
        val req = lastFailedPreviewRequest ?: return
        fetchForkPreview(req.first, req.second)
    }

    /** Dialog dismiss (back gesture / tap-outside); refused mid-flight, as the web's refuses it while confirming. */
    @MainThread
    fun dismissHistoryDialog() {
        if (historyActionPending.value) return
        historyPreviewSeq.incrementAndGet()
        pendingPreviewRequest = null
        lastFailedPreviewRequest = null
        historyPreview.value = null
        historyPreviewLoading.value = false
        historyPreviewStale.value = false
        historyPreviewError.value = null
        historyDialog.value = null
        fallbackForkTarget.value = null
        historyRefusal.value = null
    }

    private fun clearAllHistoryDialogs() {
        historyPreviewSeq.incrementAndGet()
        pendingPreviewRequest = null
        lastFailedPreviewRequest = null
        historyPreview.value = null
        historyPreviewLoading.value = false
        historyPreviewStale.value = false
        historyPreviewError.value = null
        historyDialog.value = null
        rewindFallbackLocalId.value = null
        fallbackForkTarget.value = null
        historyRefusal.value = null
    }

    /**
     * Confirms the open preview or legacy confirm dialog: `POST /fork`
     * (navigate to the child session via [ChatEvent.SessionSuperseded]) or
     * `POST /rewind` (authoritative tail resync + jump to latest). On 409
     * `boundary_moved`, refreshes the preview in place and asks again.
     */
    fun confirmHistoryAction() {
        val preview = historyPreview.value
        if (preview != null) {
            if (!historyActionPending.compareAndSet(expect = false, update = true)) return
            historyRefusal.value = null
            scope.launch {
                if (preview.intent == HistoryIntent.REWIND.wire) {
                    runHistoryRewind(
                        messageLocalId = preview.messageLocalId.orEmpty(),
                        boundary = preview.response.boundary,
                        fromPreview = preview,
                    )
                } else {
                    val messageLocalId = if (preview.intent == HistoryIntent.MESSAGE.wire) preview.messageLocalId else null
                    val latestCompleted = if (preview.response.mode == "latestCompleted") true else null
                    runHistoryFork(
                        messageLocalId = messageLocalId,
                        latestCompleted = latestCompleted,
                        boundary = preview.response.boundary,
                        // A preview the rewind's "fork here" opened is the fallback's confirm.
                        fromFallback = fallbackForkTarget.value != null,
                        fromPreview = preview,
                    )
                }
            }
            return
        }
        val action = historyDialog.value ?: return
        if (!historyActionPending.compareAndSet(expect = false, update = true)) return
        historyRefusal.value = null
        scope.launch {
            when (action) {
                is PendingHistoryAction.ForkCurrent -> {
                    val detail = currentDetail()
                    val supportsCompleted = detail?.metadata?.capabilities?.conversationHistory?.forkLatestCompleted == true
                    val latestCompleted = if (detail?.thinking == true && supportsCompleted) true else null
                    runHistoryFork(messageLocalId = null, latestCompleted = latestCompleted, boundary = null, fromFallback = false)
                }
                is PendingHistoryAction.ForkAtMessage -> runHistoryFork(
                    action.messageLocalId,
                    latestCompleted = null,
                    boundary = null,
                    // The legacy confirm an older hub's 404 stands in for, on the fallback's path.
                    fromFallback = action.messageLocalId == fallbackForkTarget.value,
                )
                is PendingHistoryAction.Rewind -> runHistoryRewind(action.messageLocalId, boundary = null)
            }
        }
    }

    /** Closes the rewind fallback ("fork here") dialog without acting (the web's lets it go while confirming, too). */
    @MainThread
    fun dismissRewindFallback() {
        rewindFallbackLocalId.value = null
        fallbackForkTarget.value = null
        historyRefusal.value = null
    }

    /**
     * Confirms the rewind fallback: fork at the boundary the hub reported as
     * fork-safe (`ambiguous_native_boundary_fork_safe`) instead of rewinding.
     *
     * The web re-enters the ordinary fork-at-message flow from here
     * (`SessionChat.onRewindForkFallback` → `openFork`), so this asks the hub
     * for that boundary's preview and its token first and forks with it on the
     * confirmation. An older hub without `/fork-preview` answers 404 and the
     * legacy confirm dialog stands in, exactly as it does for any other
     * boundary; a hub that refuses that fork with the same 409 is forked once
     * more without a token (see [runHistoryFork]).
     */
    fun confirmRewindFallback() {
        val messageLocalId = rewindFallbackLocalId.value ?: return
        if (historyActionPending.value || historyPreviewLoading.value) return
        rewindFallbackLocalId.value = null
        historyRefusal.value = null
        historyPreviewStale.value = false
        fallbackForkTarget.value = messageLocalId
        fetchForkPreview(HistoryIntent.MESSAGE, messageLocalId)
    }

    /**
     * Whether [intent] may be asked for right now — the ViewModel's half of
     * the role × intent lock ([ChatHistoryGate.permits] is the row's half).
     *
     * A running turn refuses the current fork and rewind but not the codex
     * message-level fork (web `allowForkWhileRunning`). An inactive session is
     * left with the two archived views the web keeps: the DSH derived one
     * while its source runner is online, and the codex inactive fork off the
     * native id + machine binding (web `allowInactiveFork`) — neither offers
     * a rewind, so that intent stops here.
     */
    private fun historyRequestsAllowed(intent: HistoryIntent): Boolean {
        if (historyActionPending.value || historyPreviewLoading.value) return false
        val detail = currentDetail() ?: return false
        if (terminalControlled(detail)) return false
        val codex = currentFlavor() == "codex"
        if (detail.thinking) return codex && intent == HistoryIntent.MESSAGE
        if (detail.active) return true
        if (intent == HistoryIntent.REWIND) return false
        if (isInactiveCodexForkable(detail, currentSummary())) return true
        // The DSH historical view stays actionable on an archived session
        // while its source runner is online (web `dshHistoricalFork` bypass).
        return !dshHistoricalForkSuppressed.value && isDshHistoricalForkMachine(detail, machineStore.machines.value)
    }

    /**
     * `POST /fork` — on success the child session opens via
     * [ChatEvent.SessionSuperseded] (no window seed: the child loads its own
     * authoritative transcript; drafts stay with the parent, which still
     * exists). A refusal is said in the dialog that asked, which stays open.
     *
     * [fromFallback] marks the rewind's "fork here" flow. A hub that has no
     * boundary tokens refuses that fork with the very 409 the fallback exists
     * for; it is then forked once more the way the older client did — no
     * token, no fresh preview — instead of reopening the fallback dialog,
     * which would only lead back here.
     */
    private suspend fun runHistoryFork(
        messageLocalId: String?,
        latestCompleted: Boolean?,
        boundary: ForkBoundary?,
        fromFallback: Boolean,
        fromPreview: ForkPreviewUiState? = null,
    ) {
        try {
            val response = withContext(workerContext) {
                api.forkConversation(sessionId, messageLocalId, latestCompleted, boundary)
            }
            clearAllHistoryDialogs()
            _events.tryEmit(ChatEvent.SessionSuperseded(response.sessionId))
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (fromPreview != null && error is ApiError && error.code == BOUNDARY_MOVED_CODE) {
                historyPreviewStale.value = true
                historyActionPending.value = false
                HistoryIntent.ofWire(fromPreview.intent)
                    ?.let { fetchForkPreview(it, fromPreview.messageLocalId) }
                return
            }
            if (fromPreview != null && error is ApiError && currentDetail()?.metadata?.flavor == "dsh"
                && (error.status == 404 || isDshHistoricalForkUnavailable(error))) {
                // The preview answered but the fork route is gone (hub changed
                // underneath, or the session was removed), or this hub never
                // had the DSH branch (the exact old-hub 409 refusals): same
                // rule as the preview 404 — close the flow and hide the entry.
                clearAllHistoryDialogs()
                dshHistoricalForkSuppressed.value = true
                return
            }
            if (fromFallback && boundary != null && error is ApiError && error.code == REWIND_FALLBACK_CODE) {
                // The fallback was offered because this boundary cannot be
                // rewound but can be forked; a hub that refuses the fork the
                // same way knows no boundary token, so fork once more exactly
                // as the token-less client did. What it says stays in the
                // dialog that asked (fromFallback = false, so no fallback
                // dialog is opened again).
                runHistoryFork(messageLocalId, latestCompleted, boundary = null, fromFallback = false)
                return
            }
            historyRefused(error, fromFallback)
        } finally {
            historyActionPending.value = false
        }
    }

    /**
     * `POST /rewind` — on success force an authoritative tail resync (the
     * hub truncates server-side and also emits `messages-invalidated` over
     * SSE; the forced resync covers a racing/dropped event — web `onRefresh`)
     * and jump to the tail. 409 `ambiguous_native_boundary_fork_safe` opens
     * the "fork here" fallback dialog; 409 `boundary_moved` refreshes the
     * preview in place.
     */
    private suspend fun runHistoryRewind(
        messageLocalId: String,
        boundary: ForkBoundary?,
        fromPreview: ForkPreviewUiState? = null,
    ) {
        try {
            withContext(workerContext) { api.rewindConversation(sessionId, messageLocalId, boundary) }
            clearAllHistoryDialogs()
            val store = windowStore.value
            if (store != null) {
                withContext(workerContext) {
                    runCatching { store.syncTail(ensureAfterCurrent = true, allowingHistoryReset = true) }
                }
            }
            if (started) uiScope.launch { jumpToLatest() }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            when {
                fromPreview != null && error is ApiError && error.code == BOUNDARY_MOVED_CODE -> {
                    historyPreviewStale.value = true
                    historyActionPending.value = false
                    HistoryIntent.ofWire(fromPreview.intent)
                        ?.let { fetchForkPreview(it, fromPreview.messageLocalId) }
                    return
                }
                error is ApiError && error.code == REWIND_FALLBACK_CODE -> {
                    clearAllHistoryDialogs()
                    rewindFallbackLocalId.value = messageLocalId
                }
                else -> historyRefused(error, fromFallback = false)
            }
        } finally {
            historyActionPending.value = false
        }
    }

    /** The hub refused: said in the dialog that asked, which stays; the fallback's when the fallback asked. */
    private fun historyRefused(error: Exception, fromFallback: Boolean) {
        val dialogUp = if (fromFallback) {
            rewindFallbackLocalId.value != null || fallbackForkTarget.value != null
        } else {
            historyPreview.value != null || historyDialog.value != null
        }
        historyRefusal.value = if (dialogUp) dialogRefusal(error) else null
    }

    // ----------------------------------------------------------- queued bar --

    /**
     * ✕ on a message the agent does not have yet (web `cancelRow`). One queued
     * operation per session; optimistic removal, `DELETE`; an `invoked` answer
     * means the agent consumed it first — the authoritative row is ingested as
     * sent (web `useCancelQueuedMessage`). Errors restore the row.
     *
     * A send still on this device's wire is stopped first, whatever the hub
     * holds of it: before the hub has echoed a row there is none to cancel
     * here, so the request is aborted and the hub told at once, by local id —
     * what becomes of it is the ledger of stopped sends' to settle and say.
     */
    fun cancelQueuedMessage(messageId: String) {
        scope.launch { cancelRow(messageId) }
    }

    private suspend fun cancelRow(messageId: String) {
        val store = awaitWindowStore()
        val row = store.state.value.messages.firstOrNull { it.id == messageId } ?: return
        val localId = row.localId ?: row.id
        val hasServerEcho = row.localId == null || row.id != row.localId
        // An attempt of this message still on this device is stopped first, whatever the hub holds of it.
        val stopped = stopSend(localId)
        if (!hasServerEcho && stopped != null) {
            when (stopped) {
                // The hub has not echoed a row yet, so there is no row of it to cancel here. Its request
                // was on this device — or is, for a message sent before: an earlier request of it may be
                // on its way. The hub is told at once, and not waited for; whether it heard is the
                // reconciler's to settle, and to say.
                Stopped.ABORTED, Stopped.ABORTED_AGAIN, Stopped.DROPPED_AGAIN -> tellTheHubOf(localId)
                // Typed behind another send and never posted: that is the whole of it, and nothing is
                // asked of the hub.
                Stopped.DROPPED -> notice(ChatNotice.SendCancelled)
            }
            return
        }
        // The hub holds a row of this message, an earlier attempt's or this one's — or is about to:
        // the request settled in the breath between the tap and here. It knows a row by its local id too.
        val status = cancelQueuedInternal(row, announce = true)
        if (status != null) answeredFor(stopped, localId, status)
    }

    /**
     * Tells the hub at once of a send stopped on the wire whose row it has not
     * echoed, by local id, and does not wait for the answer (web `tellTheHubOf`).
     * Left to the reconciler's first question, the request could be stored
     * first, and taken by a free agent before anything asked.
     */
    private fun tellTheHubOf(localId: String) {
        scope.launch {
            runCatching { api.cancelMessageOfThePage(sessionId, localId) }
                .onFailure { if (it is CancellationException) throw it }
        }
    }

    /**
     * Stop the send of this local id on this device (web `stopSend`). Its row
     * goes at once, and the cancel is remembered before the request is
     * aborted: from then the ledger of stopped sends is what watches for a row
     * the hub may still hold. Null when there was no such send to stop.
     */
    private suspend fun stopSend(localId: String): Stopped? {
        // Typed behind another send and not posted yet (web `pipeline.queued`): nothing of it ever left
        // this device, and there is nothing for the hub to say of it. The wire skips it when it comes to it.
        val waitingHere = synchronized(typedBehind) {
            typedBehind.firstOrNull { it.localId == localId && !it.stopped }?.also {
                it.stopped = true
                typedBehind.remove(it)
            }
        }
        if (waitingHere != null) {
            queueTick.value += 1
            forgetSendFailure(localId)
            // Its fate is no longer this device's to carry: it is not to go out (web
            // `dropStopped`'s `forgetSend`). A send a resume moved to another session id is
            // carried there — its row too — so that is where both are let go of.
            val entrySession = waitingHere.entrySession
            sendOutbox?.forget(entrySession ?: sessionId, localId)
            if (entrySession != null) {
                messageWindows.open(entrySession).removeMessage(localId)
            } else {
                awaitWindowStore().removeMessage(localId)
            }
            // Sent before — a retry: an earlier request of the message may be on its way to the hub, or
            // already there and not yet a row. The cancel is remembered, and is the reconciler's to settle.
            if (waitingHere.repeated) abortedSends?.ledger?.mark(sessionId, localId, again = true)
            return if (waitingHere.repeated) Stopped.DROPPED_AGAIN else Stopped.DROPPED
        }
        val current = wire.value?.takeIf { it.localId == localId && !it.stopped } ?: return null
        current.stopped = true
        forgetSendFailure(localId)
        // The row goes now. Aborting the request stops the wait here only; whether the hub was
        // already holding it is settled afterwards, and its echo cancelled if it turns up.
        val entrySession = current.entrySession
        if (entrySession != null) {
            messageWindows.open(entrySession).removeMessage(localId)
        } else {
            awaitWindowStore().removeMessage(localId)
        }
        // From here the ledger of stopped sends is what watches for a row the hub may still
        // hold: the outbox lets go of it — under the session its entry is carried by (web
        // `stopSend`'s `forgetSend`).
        sendOutbox?.forget(entrySession ?: sessionId, localId)
        abortedSends?.ledger?.mark(sessionId, localId, again = current.repeated)
        // Its request, if it is out; one that is about to be finds the send stopped, and does not go.
        current.call?.cancel()
        return if (current.repeated) Stopped.ABORTED_AGAIN else Stopped.ABORTED
    }

    /**
     * The hub has answered for the row of a send stopped on this device (web
     * `answeredFor`). A request sent once is over with that. One sent again —
     * a retry — is not: another request of the message may land as a new row
     * once this one is gone, so its entry stays for the reconciler to go on
     * cancelling what turns up.
     */
    private fun answeredFor(stopped: Stopped?, localId: String, status: String) {
        val ledger = abortedSends?.ledger ?: return
        when (stopped) {
            Stopped.ABORTED -> ledger.forget(sessionId, localId)
            Stopped.ABORTED_AGAIN, Stopped.DROPPED_AGAIN -> when (status) {
                "cancelled" -> ledger.noteWord(sessionId, localId, AbortedSendWord.CANCELLED)
                "invoked" -> ledger.noteWord(sessionId, localId, AbortedSendWord.TAKEN)
            }
            // Never left this device, and sent once: nothing was asked of the hub, and nothing is remembered.
            Stopped.DROPPED, null -> Unit
        }
    }

    /**
     * Cancel one row at the hub: optimistic removal, `DELETE`; an `invoked`
     * answer means the agent already consumed it — ingest the authoritative
     * row as sent (web `useCancelQueuedMessage`). Errors restore the row.
     *
     * @return the hub's verdict, or null on guard/error. With [announce], how
     * a cancel of the user's own went is said out loud, as the web's does.
     * [automatic] is the page's own request (web `automatic: true`): a `busy`
     * answer then leaves an already unknown row for the reader to decide on,
     * instead of taking it off the selector.
     */
    private suspend fun cancelQueuedInternal(
        row: WindowMessage,
        announce: Boolean,
        automatic: Boolean = false,
    ): String? {
        if (queuedOpPending.value) return null
        if (!queuedOpPending.compareAndSet(expect = false, update = true)) return null
        val store = awaitWindowStore()
        val localId = row.localId ?: row.id
        store.removeMessage(localId)
        return try {
            val response = api.cancelMessage(sessionId, row.id)
            val invokedMessage = response.message
            if (response.status == "invoked" && invokedMessage != null) {
                store.appendOptimistic(invokedMessage.asWindowMessage(MessageStatus.Sent))
            } else if (response.status == "busy") {
                // Web #1839: a row the reader could not settle either — it was
                // already an unknown delivery when this cancel was asked — is
                // taken off the selector (its second cancel clears the bar)
                // before the read-back below, while the conversation keeps it.
                if (!automatic && row.deliveryUnconfirmed) store.dismissQueuedRow(localId)
                holdBusyCancel(store, row)
            }
            // The outcome is said out loud, except a `cancelled` that is only the first half of an edit.
            if (announce) {
                when (response.status) {
                    "invoked" -> notice(ChatNotice.SendCancelTooLate)
                    "cancelled" -> notice(
                        if (response.isUnconfirmedCancel) ChatNotice.SendCancelledUnconfirmed
                        else ChatNotice.SendCancelled,
                    )
                    "busy" -> notice(ChatNotice.SendCancelBusy)
                }
            }
            response.status
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            store.appendOptimistic(row)
            _events.tryEmit(ChatEvent.Notice(ChatNotice.CancelQueuedFailed(error.message)))
            null
        } finally {
            queuedOpPending.value = false
        }
    }

    /** Web `holdRowAsIndeterminate`: a busy answer holds the row until taken, SSE, or the next resync. */
    private suspend fun holdBusyCancel(store: MessageWindowStore, row: WindowMessage) {
        val held = store.holdAfterBusyCancel(row)
        val localId = row.localId ?: return
        try {
            val state = api.getQueuedState(sessionId, listOf(localId))
            val taken = state.invokedLocalMessages.firstOrNull { it.localId == localId }
            if (taken != null) {
                store.markConsumed(listOf(localId), taken.invokedAt)
            } else if (row.deliveryUnconfirmed && held != null && localId in state.queuedLocalIds) {
                // The user acted on an already-unconfirmed row; actual
                // requeue can restore its normal actions, but only if this
                // round trip still owns the hold that was written.
                store.markRequeued(listOf(localId), onlyIf = mapOf(localId to held))
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // SSE or reconnect settles an unavailable read-back.
        }
    }

    fun retryIndeterminateMessage(messageId: String) {
        if (!queuedOpPending.compareAndSet(expect = false, update = true)) return
        scope.launch {
            try {
                val response = api.retryIndeterminateMessage(sessionId, messageId)
                val message = response.message
                if (response.status == "invoked" && message != null) {
                    val localId = message.localId
                    val invokedAt = message.invokedAtOrNull
                    if (localId != null && invokedAt != null) {
                        awaitWindowStore().markConsumed(listOf(localId), invokedAt)
                    }
                }
                if (response.status == "retried" || response.status == "already-queued") {
                    response.localId?.let { awaitWindowStore().markRequeued(listOf(it)) }
                } else if (response.status == "not-found") {
                    // The hub has nothing of this row: it goes, and the toast says
                    // why there was nothing to retry — in the page's words.
                    awaitWindowStore().removeMessage(messageId)
                    _events.tryEmit(
                        ChatEvent.Notice(ChatNotice.RetryQueuedFailed(reason = ChatNotice.RetryQueuedFailed.Reason.MISSING)),
                    )
                } else if (response.status == "retry-unavailable") {
                    _events.tryEmit(
                        ChatEvent.Notice(ChatNotice.RetryQueuedFailed(reason = ChatNotice.RetryQueuedFailed.Reason.UNAVAILABLE)),
                    )
                }
            } catch (error: Exception) {
                // Neither a cancel nor a delivery of this device's own: the retry's
                // toast, with whatever the hub or the network said.
                _events.tryEmit(ChatEvent.Notice(ChatNotice.RetryQueuedFailed(detail = error.message)))
            } finally {
                queuedOpPending.value = false
            }
        }
    }

    /**
     * Edit = cancel + prefill composer (kept when the operator typed
     * meanwhile). B-M16b: a future `scheduledAt` re-arms the pending schedule
     * as an absolute pick so a re-send keeps (or adjusts) the fire time;
     * past/null clears it so the re-send goes out immediately (web
     * `computeEditPendingSchedule`). The restore is guarded by the schedule
     * revision, like the web's `pendingScheduleRevisionAtEdit` check in
     * `onEdit`: every schedule interaction bumps the revision, so a pick —
     * or a pick and an explicit clear of it — re-made while the cancel
     * round-trip is in flight wins over the restore even when the slot's
     * value lands back where it started (value equality cannot see that).
     * The restore is also skipped (with a notice) when the attachment tray
     * is non-empty — a schedule cannot carry attachments on the wire and
     * the clock button is disabled while the tray is non-empty, so
     * re-arming would arm a state the operator can neither see nor clear,
     * and the send would crash on the scheduledAt+attachments invariant.
     */
    fun editQueuedMessage(messageId: String) {
        // Snapshot on the calling thread: a single atomic read — any
        // schedule interaction after the tap (pick, clear, expiry) bumps the
        // revision and must win over the restore below.
        val revisionAtEdit = pendingScheduleRevision.get()
        scope.launch {
            val store = awaitWindowStore()
            val row = store.state.value.messages.firstOrNull { it.id == messageId } ?: return@launch
            // A prompt a task inserted is the task's row (web `canEdit`'s
            // `!fromTask`): its text is not the user's to take back — the
            // task tracks it, and its run record would read as an edit.
            if (isSessionTaskMessageLocalId(row.localId)) return@launch
            // Before the hub echoes a row a DELETE would find nothing while the request could still
            // land, so a send still on this device's wire is stopped here (web `canStopSend`).
            if (canStopSend(row)) {
                editSendOnItsWire(store, row, revisionAtEdit)
                return@launch
            }
            // A retry of this message may be waiting on this device behind another send: it is stopped
            // first, as ✕ does — left waiting, it would go out once the hub's row is gone, and send the
            // original again beside the text handed back here (web `handleEdit`).
            val localId = row.localId ?: row.id
            val stopped = stopSend(localId)
            val preview = queuedPreview(row)
            val editText = preview.text.ifEmpty { preview.attachmentNames.joinToString(", ") }
            val restoredSchedule = ScheduleSend.computeEditPendingSchedule(row.wire.scheduledAt, now())
            val composerAtEdit = composerDraft.value.text
            val status = cancelQueuedInternal(row, announce = false)
            if (status != null) answeredFor(stopped, localId, status)
            when (status) {
                "cancelled" -> {
                    abortedSends?.ledger?.letGoOfKept(sessionId, localId)
                    if (composerDraft.value.text == composerAtEdit) {
                        setComposerText(editText)
                    } else {
                        _events.tryEmit(ChatEvent.Notice(ChatNotice.QueuedEditKeptDraft))
                    }
                    restoreEditSchedule(restoredSchedule, revisionAtEdit)
                }
                "invoked" -> _events.tryEmit(ChatEvent.Notice(ChatNotice.QueuedAlreadyDelivered))
                "busy" -> notice(ChatNotice.SendEditBusyNotRestored)
                else -> Unit
            }
        }
    }

    /**
     * Put a schedule back for a message whose edit is done (web `onEdit`'s
     * `pendingSchedule`): checked and restored as one critical section,
     * serialized against picker picks and expiry timers by the same mutex the
     * transitions hold. A pick re-made while the cancel was on its wire wins.
     */
    private suspend fun restoreEditSchedule(restoredSchedule: PendingSchedule?, revisionAtEdit: Long) {
        scheduleMutex.withLock {
            if (pendingScheduleRevision.get() != revisionAtEdit) return@withLock
            // A schedule the tray's chips now rule out is not put back, and nothing is said (web `computeEditPendingSchedule`).
            if (!(restoredSchedule != null && attachments.items.value.isNotEmpty())) {
                applyPendingScheduleLocked(restoredSchedule)
            }
        }
    }

    /** Web `canStopSend`: its request is still this device's to stop — out, or waiting behind another — and the hub has echoed no row of it. */
    private fun canStopSend(row: WindowMessage): Boolean =
        abortedSends != null && row.status == MessageStatus.Sending && !queuedOpPending.value &&
            row.localId != null && row.id == row.localId && stoppable(row.localId)

    /**
     * ✎ on a send still on its wire (web `handleEdit` where `canStopSend`).
     *
     * The request is stopped here, and its row is gone. What the hub may still
     * hold of it is asked of the hub now, by local id, and the text is handed
     * back on its word: stored there before the cancel arrived, and taken by
     * the agent before anything asked, the message is on its way to the agent,
     * and its text handed back now would send it a second time.
     *
     * Until the composer has the text, the message needs a home: it is kept as
     * one that has not gone (the ledger's copy, web `keepStoppedSend`), and
     * let go of when the composer takes it, or kept as its failed row when
     * nobody can — the composer holds a draft typed meanwhile, or the chat was
     * left — or when the hub has not said the cancel stands.
     */
    private suspend fun editSendOnItsWire(store: MessageWindowStore, row: WindowMessage, revisionAtEdit: Long) {
        val ledger = abortedSends?.ledger ?: return
        val localId = row.localId ?: row.id
        // The text goes back only into an empty composer: the composer is free while a send is on
        // its way, so by now it may hold the next message, and a draft there is the user's.
        if (!composerIsEmpty()) {
            notice(ChatNotice.SendEditDraftKept)
            return
        }
        val stopped = stopSend(localId) ?: return
        val preview = queuedPreview(row)
        if (stopped == Stopped.DROPPED) {
            // Typed behind another send and never posted: there is nothing to ask of the hub — the text
            // goes back now (web `handBack`).
            if (preview.text.isNotEmpty()) setComposerText(preview.text)
            restoreEditSchedule(ScheduleSend.computeEditPendingSchedule(row.wire.scheduledAt, now()), revisionAtEdit)
            return
        }
        val copy = KeptSend(
            id = localIdGenerator(),
            text = preview.text,
            createdAt = row.createdAt,
            attachments = sendPayloadOf(row)?.attachments,
            scheduledAt = row.wire.scheduledAt,
        ).takeIf { it.text.isNotEmpty() }
        if (copy != null) ledger.keepCopy(sessionId, localId, copy)
        val restoredSchedule = ScheduleSend.computeEditPendingSchedule(row.wire.scheduledAt, now())
        var settled = false
        var holdsTheQueue = false

        /** The copy becomes the message's failed row, and the word for it is said. */
        suspend fun keepIt(word: ChatNotice) {
            copy?.let { keepKeptAsFailed(it) }
            notice(word)
        }
        try {
            if (!queuedOpPending.compareAndSet(expect = false, update = true)) {
                // One queued operation per session at a time (web `beginQueuedOperation`).
                settled = true
                keepIt(ChatNotice.SendEditKeptAsUnsent)
                return
            }
            holdsTheQueue = true
            val answer: CancelMessageResponse? = withTimeoutOrNull(EDIT_CONFIRM_WAIT_MS) {
                runCatching { api.cancelMessageOfThePage(sessionId, localId) }.getOrNull()
            }
            settled = true
            when {
                answer?.status == "invoked" -> {
                    // The agent took it before the cancel could matter: a sent message. Its row says so
                    // in the thread — the notice of its being taken may have come while the row was gone.
                    copy?.let { ledger.letGoOfKept(sessionId, it.id) }
                    answer.message?.let { store.applyCancelInvoked(localId, it.asWindowMessage()) }
                    notice(ChatNotice.SendEditAlreadyInvoked)
                }
                answer?.status == "busy" -> {
                    // The hub holds a row of it whose delivery it cannot make out: the row is put back
                    // as it stands, one whose outcome is unknown and the user's to resolve.
                    copy?.let { ledger.letGoOfKept(sessionId, it.id) }
                    holdBusyCancel(store, row)
                    notice(ChatNotice.SendEditBusyNotRestored)
                }
                answer?.status != "cancelled" -> {
                    // Not answered: the original request may still reach the agent.
                    keepIt(ChatNotice.SendEditNotReachedKept)
                }
                !started || !composerIsEmpty() -> {
                    // The hub says the cancel stands, but the chat was left or a draft typed
                    // meanwhile is the user's.
                    ledger.noteWord(sessionId, localId, AbortedSendWord.ACCEPTED)
                    keepIt(ChatNotice.SendEditKeptAsUnsent)
                }
                else -> {
                    copy?.takeIf { it.text.isNotEmpty() }?.let { setComposerText(it.text) }
                    restoreEditSchedule(restoredSchedule, revisionAtEdit)
                    copy?.let { ledger.letGoOfKept(sessionId, it.id) }
                }
            }
        } finally {
            if (holdsTheQueue) queuedOpPending.value = false
            // The chat was left while the hub was asked: nobody is left to hand the text to.
            if (!settled) withContext(NonCancellable) { keepIt(ChatNotice.SendEditKeptAsUnsent) }
        }
    }

    /** The composer holds nothing of a follow-up: no text, no file, no schedule (web `composerIsEmpty`). */
    private fun composerIsEmpty(): Boolean =
        composerDraft.value.text.isEmpty() && attachments.items.value.isEmpty() && mutablePendingSchedule.value == null

    /** A copy kept for an edit becomes the message's failed row, if the thread does not show it already. */
    private suspend fun keepKeptAsFailed(copy: KeptSend) {
        abortedSends?.ledger?.keepCopyAsFailed(sessionId, copy.id)
        val store = awaitWindowStore()
        if (store.state.value.messages.none { it.id == copy.id || it.localId == copy.id }) {
            store.appendOptimistic(buildOptimisticMessage(
                localId = copy.id, text = copy.text, createdAt = copy.createdAt, attachments = copy.attachments,
                scheduledAt = copy.scheduledAt, deliveryMode = copy.deliveryMode, status = MessageStatus.Failed,
            ))
        }
    }

    /** Web `sendIsAwaitingCancel`: a copy kept for an edit whose original the hub has not answered for yet. */
    private fun isAwaitingCancel(keptId: String): Boolean {
        val ledger = abortedSends?.ledger ?: return false
        val original = ledger.keptOf(keptId)?.first ?: return false
        return ledger.isUnsettled(sessionId, original.localId)
    }

    private fun notice(notice: ChatNotice) {
        _events.tryEmit(ChatEvent.Notice(notice))
    }

    /**
     * Steer one queued message into the active turn. Non-optimistic: the
     * `messages-consumed` event settles the row (web `useSteerQueuedMessage`);
     * an `invoked` answer reconciles a missed consume.
     *
     * A `steered` receipt is **not** a consumption: the row is held as
     * "delivery pending" (web `markMessagesDispatching`) — never released as
     * queued again, and never shown as unknown — and the queued operation
     * lock stays held while one single `queued-state` read-back asks the hub
     * what became of that row. The read-back settles it by terminal priority
     * (invoked > dispatching > indeterminate > queued > gone), but only when
     * the row has not been settled by anything else in the meantime (web's
     * `current() === pending` reference check). An unavailable read-back
     * keeps the hold — the SSE or the reconnect reconciliation finishes it.
     */
    fun steerQueuedMessage(messageId: String) {
        scope.launch {
            val store = awaitWindowStore()
            val row = store.state.value.messages.firstOrNull { it.id == messageId } ?: return@launch
            if (!canActOnQueuedRow(row) || row.wire.scheduledAt != null) return@launch
            // A prompt a task inserted is never steered (web `canSteerRow`'s `!fromTask`).
            if (isSessionTaskMessageLocalId(row.localId)) return@launch
            if (!queuedOpPending.compareAndSet(expect = false, update = true)) return@launch
            steerRequestKey.value = row.localId ?: row.id
            try {
                val response = api.steerMessage(sessionId, messageId)
                when (response.status) {
                    "failed" -> _events.tryEmit(
                        ChatEvent.Notice(ChatNotice.SteerFailed(response.error)),
                    )
                    "invoked" -> {
                        val message = response.message
                        val invokedLocalId = message?.localId
                        val invokedAt = message?.invokedAtOrNull
                        if (invokedLocalId != null && invokedAt != null) {
                            store.markConsumed(listOf(invokedLocalId), invokedAt)
                        }
                    }
                    "steered" -> settleSteeredRow(store, response.localId)
                    else -> Unit
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.SteerFailed(error.message)))
            } finally {
                steerRequestKey.value = null
                queuedOpPending.value = false
            }
        }
    }

    /**
     * The read-back half of a `steered` answer (web `useSteerQueuedMessage`
     * `onSuccess`): hold the row as dispatching, ask the hub for this one
     * row, and settle it by what the answer says — a pending SSE may beat
     * the read-back to a terminal word, in which case the hold is left to it.
     */
    private suspend fun settleSteeredRow(store: MessageWindowStore, localId: String?) {
        if (localId == null) return
        // Hold only if the store's current row still permits it. Take its
        // identity from the write, not a re-read after persistence.
        val held = store.holdSteeredDelivery(localId)
        steerRequestKey.value = null
        if (held == null) return
        try {
            val state = api.getQueuedState(sessionId, listOf(localId))
            val invoked = state.invokedLocalMessages.firstOrNull { it.localId == localId }
            if (invoked != null) {
                // Terminal: outranks every unsettled word, whoever said it.
                store.markConsumed(listOf(localId), invoked.invokedAt)
                return
            }
            // Web `current() === pending`: only a row this read-back still
            // owns is settled by it — anything that replaced the instance
            // (an SSE word of its own, a local op) is the newer truth. The
            // check alone is not enough here: the marks below are suspend
            // writes, and an SSE word can land between the check and one of
            // them — so the row instance the hold left is carried into every
            // write, and a mark applies only while the row is still that one.
            val onlyHeld = mapOf(localId to held)
            when {
                localId in state.dispatchingLocalIds -> store.markDispatching(listOf(localId), onlyIf = onlyHeld)
                localId in state.indeterminateLocalIds -> store.markIndeterminate(listOf(localId), onlyIf = onlyHeld)
                localId in state.queuedLocalIds -> store.markRequeued(listOf(localId), onlyIf = onlyHeld)
                else -> store.reconcileQueuedLocalIds(listOf(localId), emptyList(), onlyIf = onlyHeld)
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // An unavailable read-back is not evidence of rejection or
            // delivery: the hold stands until SSE or the reconnect
            // reconciliation settles the row (web catch {}).
        }
    }

    /**
     * Send one waiting message now, past the queue (web
     * `useDeliverQueuedMessageNow`): the way out for a row an abort left
     * behind, since nothing is dispatching it. Non-optimistic like
     * [steerQueuedMessage]; an `invoked` answer reconciles a missed consume,
     * and a runner that cannot take it is said out loud.
     */
    fun deliverQueuedMessageNow(messageId: String) {
        // A parked row of a session that is offline goes out by the session coming
        // back: the hub replays its queue to it once it is (web `resumeToSend`).
        val drawn = listOfNotNull(waiting.value.inThread?.row) + waiting.value.inPanel
        if (drawn.any { it.id == messageId && it.resumeToSend }) {
            reopenSession()
            return
        }
        scope.launch {
            val store = awaitWindowStore()
            val row = store.state.value.messages.firstOrNull { it.id == messageId } ?: return@launch
            if (!canActOnQueuedRow(row)) return@launch
            // A prompt a task inserted is the task's to send (web `canDeliverNowRow`'s
            // `!fromTask`): a manual delivery would land beside the task's own.
            if (isSessionTaskMessageLocalId(row.localId)) return@launch
            // A send still ahead of its time goes out by itself (hub: "scheduled").
            if (isStillAheadOfItsTime(row)) return@launch
            if (!queuedOpPending.compareAndSet(expect = false, update = true)) return@launch
            try {
                deliverQueuedRow(store, row)
            } finally {
                queuedOpPending.value = false
            }
        }
    }

    /**
     * "Send now" for each parked row, one after the other in the order they
     * are drawn (web `deliverRows`): what the stop's notice offers for what a
     * stop left in the queue. A session that is offline is resumed instead:
     * the hub replays its queue to the agent once it is back. A task's rows
     * are never parked, so they are never here (web `canBeParked`); the
     * filter is kept all the same — a stop must not resend what a task owns.
     */
    private suspend fun sendParkedRows() {
        val rows = (listOfNotNull(waiting.value.inThread?.row) + waiting.value.inPanel)
            .filter { it.parked && !it.fromTask }
        if (rows.isEmpty()) return
        if (!currentSessionState().active) {
            reopenSession()
            return
        }
        if (!queuedOpPending.compareAndSet(expect = false, update = true)) return
        try {
            val store = awaitWindowStore()
            // One that could not be sent ends it, as on the web: the rows stay as they are.
            for (parked in rows) {
                val row = store.state.value.messages.firstOrNull { it.id == parked.id } ?: continue
                if (!deliverQueuedRow(store, row)) break
            }
        } finally {
            queuedOpPending.value = false
        }
    }

    /** A send still ahead of its time goes out by itself (hub: "scheduled"). */
    private fun isStillAheadOfItsTime(row: WindowMessage): Boolean {
        val fireAt = row.wire.scheduledAt
        return fireAt != null && fireAt > now()
    }

    /**
     * One "send now", the queue's operation already held ([queuedOpPending]).
     * Says why itself if it could not, and then answers false.
     */
    private suspend fun deliverQueuedRow(store: MessageWindowStore, row: WindowMessage): Boolean {
        return try {
            val response = api.deliverQueuedMessageNow(sessionId, row.id)
            when (response.status) {
                "unavailable" -> _events.tryEmit(ChatEvent.Notice(ChatNotice.DeliverNowUnavailable))
                "invoked" -> {
                    val message = response.message
                    val invokedLocalId = message?.localId
                    val invokedAt = message?.invokedAtOrNull
                    if (invokedLocalId != null && invokedAt != null) {
                        store.markConsumed(listOf(invokedLocalId), invokedAt)
                    }
                }
                else -> Unit // "delivered": messages-consumed removes the row.
            }
            true
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.DeliverNowFailed(error.message)))
            false
        }
    }

    private fun canActOnQueuedRow(row: WindowMessage): Boolean {
        val hasServerEcho = row.localId == null || row.id != row.localId
        // Web `canSteerRow` / `canDeliverNowRow` both refuse a row whose
        // `deliveryState` is indeterminate — a dispatch being confirmed, a
        // compaction hold, or an outcome to resolve is not one a manual
        // delivery may race (edit and cancel are elsewhere, and unaffected).
        if (row.deliveryUnconfirmed) return false
        return hasServerEcho && !queuedOpPending.value
    }

    private class QueuedPreview(val text: String, val attachmentNames: List<String>)

    private fun queuedPreview(row: WindowMessage): QueuedPreview {
        val normalized = normalizeDecryptedMessage(row.wire) as? NormalizedMessage.User
            ?: return QueuedPreview("", emptyList())
        return QueuedPreview(
            text = normalized.text.trim(),
            attachmentNames = normalized.attachments?.map { it.filename } ?: emptyList(),
        )
    }

    /**
     * Every message the agent does not have yet, ordered like the web
     * (`sortQueuedMessages`: immediate first in submission order, then
     * scheduled by fire time). With [parked] the rows say whether they are
     * parked; the judging itself reads them without, so that it never reads
     * what it is about to change.
     */
    /**
     * Where a row still without a sequence number stands in the line this device posts from
     * (web `placeInLine`): answered by the hub but not echoed yet first (no entry, web
     * `ANSWERED`), then on their way by their place in the outbox, and a failed one last
     * (`NOT_ON_ITS_WAY`) — where its retry is posted from, behind everything. Asked without
     * an outbox, nothing knows of the line: one place for all, and creation time decides.
     */
    private fun outboxPlaceOf(row: WindowMessage): Int {
        val line = sendOutbox?.line(sessionId) ?: return 0
        val localId = row.localId ?: return Int.MAX_VALUE
        if (localId in line.failed) return Int.MAX_VALUE
        val rank = line.onTheirWay.indexOf(localId)
        return if (rank >= 0) rank + 1 else 0
    }

    private fun buildQueuedRows(
        window: MessageWindowState,
        opPending: Boolean,
        session: SessionLiveState,
        parked: ParkedTracker? = this.parked,
        steerKey: String? = null,
    ): List<QueuedRowUi> {
        // While a send stopped on the wire is remembered, its rows are left out (web `isSendAborted`).
        val ledger = abortedSends?.ledger
        val queued = window.messages.filter { it.isQueuedForInvocation && !(ledger?.isAborted(sessionId, it.localId) == true) }
        val sorted = queued.sortedWith(
            compareBy<WindowMessage> { it.wire.scheduledAt != null }
                .thenBy { it.wire.scheduledAt ?: 0L }
                .thenBy { it.seq == null }
                .thenBy { it.seq ?: 0L }
                .thenBy { outboxPlaceOf(it) }
                .thenBy { it.createdAt },
        )
        return sorted.map { row ->
            val preview = queuedPreview(row)
            val hasServerEcho = row.localId == null || row.id != row.localId
            val failed = row.status == MessageStatus.Failed
            val unsettled = row.deliveryUnconfirmed
            // A prompt a task inserted is the task's to manage (web `fromTask`):
            // Steer and "send now" are refused — a manual delivery would land
            // beside the task's own and scramble its run records — while its
            // cancel is the task's Skip, which reads like any other cancel here.
            val fromTask = isSessionTaskMessageLocalId(row.localId)
            val key = row.localId ?: row.id
            // The three ways an unsettled row is not "outcome unknown"
            // (web `queuedMessageActions.row`): the CLI's live compaction
            // holds it, or a dispatch is under way and unconfirmed, or
            // neither — only then is the row's outcome the user's to resolve.
            val waitingForCompaction = unsettled && !failed &&
                session.compactionPendingMessageIds?.contains(key) == true
            val deliveryPending = unsettled && !failed && !waitingForCompaction &&
                row.deliveryPending && session.deliveryActive
            // Web `operationPending`: a queued operation of this session, or a
            // dispatch still being confirmed for this row. While either is so,
            // the row's own buttons wait (`computeCanCancel`'s isPending) — a
            // confirmation in flight is an operation, whoever started it. A
            // compaction hold is NOT one: the web keeps edit and cancel
            // offered there, so it is deliberately left out.
            val operationPending = opPending || deliveryPending
            val canAct = hasServerEcho && !operationPending
            // Its request is still this device's to stop, and the hub has echoed nothing of it (web `canStopSend`).
            val canStopSend = !hasServerEcho && row.status == MessageStatus.Sending && !operationPending && stoppable(row.localId)
            val needsResolution = unsettled && !failed && !waitingForCompaction && !deliveryPending
            val canSteer = canAct && session.canSteer && row.wire.scheduledAt == null && !unsettled && !fromTask
            // Web `canBeParked` (`parked-messages.ts`): a task's row is never
            // parked — the task sends it in its own time, so it is never in a
            // stop's batch resend and never says "send parked".
            val canBeParked = hasServerEcho && !unsettled && !failed && !fromTask
            // With the agent working nothing is parked (web `judgeParked` keeps no waiting rows then).
            val isParked = parked?.isParked(key, canBeParked) == true && !session.thinking
            // A parked row of an offline session is sent by resuming the session, which is the session's to do.
            val resumeToSend = isParked && !session.active
            QueuedRowUi(
                id = row.id,
                localId = row.localId,
                text = preview.text,
                attachmentNames = preview.attachmentNames,
                scheduledAt = row.wire.scheduledAt,
                canAct = canAct,
                canStopSend = canStopSend,
                canSteer = canSteer,
                // Web `canDeliverNowRow`: only where ⚡ cannot run, in a
                // session nobody else is driving (`sharedNative`) — and never
                // for a task's row, which the task sends in its own time.
                canDeliverNow = !fromTask && (resumeToSend ||
                    (canAct && !canSteer && !session.deliveryActive && !session.sharedNative && !unsettled)),
                indeterminate = needsResolution,
                waitingForCompaction = waitingForCompaction,
                deliveryPending = deliveryPending,
                fromTask = fromTask,
                parked = isParked,
                resumeToSend = resumeToSend,
                sending = row.status == MessageStatus.Sending,
                queued = row.status == MessageStatus.Queued,
                canBeParked = canBeParked,
                steerPending = key == steerKey,
            )
        }
    }

    /**
     * Where the messages waiting for the agent are drawn (web
     * `useWaitingPlacement`): the sends not scheduled ahead are placed — one
     * in the thread at most — and the rest go to the panel, after which come
     * the scheduled.
     */
    private fun buildWaiting(
        window: MessageWindowState,
        opPending: Boolean,
        session: SessionLiveState,
        steerKey: String?,
    ): WaitingModel {
        val rows = buildQueuedRows(window, opPending, session, steerKey = steerKey)
        // A row the reader took off the selector by cancelling an already
        // unknown delivery (web `queueDismissed`, #1839) no longer *waits* for
        // that list — `isWaitingForAgent` leaves it out — but the conversation
        // keeps it, drawn where a delivered prompt is, its line saying the
        // outcome is unknown, and the panel's own list keeps its ↻.
        val store = windowStore.value
        val dismissed = rows.filter { store?.isQueuedRowDismissed(it.localId) == true }
        val waiting = rows.filter { it !in dismissed }.filterNot { it.isScheduledLater(now()) }
        // Only a taken or failed row moves to the transcript. A pending row
        // hidden by an explicit cancel, or moved to a future time, has no
        // replacement to wait for.
        val settled = window.messages.asSequence().filterNot { it.isQueuedForInvocation }
            .mapTo(HashSet()) { it.localId ?: it.id }
        val placed = waitingPlacement.place(waiting, session.thinking, settled, window.messagesVersion)
        // The dismissed row holds the thread's one place: it is the row the
        // reader just acted on, and it must not leave the conversation with
        // the selector entry.
        val pinned = dismissed.firstOrNull { !it.isScheduledLater(now()) }
        val chosen = pinned?.let { it to false } ?: placed
        val head = chosen?.first
        val threadRow = chosen?.let { (row, arrived) ->
            window.messages.firstOrNull { it.localId == row.localId && it.id == row.id }
                ?.let { message ->
                    // The send phase gives delivery facts precedence over the
                    // row's local Steer request, just as UserSendState does.
                    threadBlock(message)?.let {
                        ThreadWaitingRow(
                            row,
                            it,
                            sendPhaseOf(
                                row,
                                session.thinking,
                                steerPending = row.steerPending,
                                deliveryPending = row.deliveryPending,
                                waitingForCompaction = row.waitingForCompaction,
                            ),
                            arrived,
                        )
                    }
                }
        }
        return WaitingModel(
            inThread = threadRow,
            inPanel = rows.filter { it !== head && it !in dismissed },
            threadSettlements = waitingPlacement.threadSettlements,
        )
    }

    /** The row as the thread draws a prompt (web `PendingUserMessage` reads the same content); null for one that is not a user's text. */
    private var threadBlockCache: Pair<WindowMessage, UserTextBlock?>? = null

    private fun threadBlock(message: WindowMessage): UserTextBlock? {
        threadBlockCache?.let { (source, block) -> if (source === message) return block }
        val normalized = normalizeDecryptedMessage(message.wire) as? NormalizedMessage.User
        val block = normalized?.let { user ->
            // As the thread's own rows carry it: the window row's status and steered marker onto the normalized one.
            val status = message.status
            val steered = message.steered
            val full = if (status != null || steered) user.copy(status = status?.wire, steered = steered) else user
            UserTextBlock(
                id = full.id,
                localId = full.localId,
                createdAt = full.createdAt,
                invokedAt = full.invokedAt,
                text = full.text,
                attachments = full.attachments,
                status = full.status,
                originalText = full.originalText,
                meta = full.meta,
                steered = full.steered,
            )
        }
        threadBlockCache = message to block
        return block
    }

    // ---------------------------------------------------------- permissions --

    /**
     * Apply one permission decision. Wire bodies match the web
     * `PermissionFooter`/`AskUserQuestionFooter`/`RequestUserInputFooter`
     * exactly. An answer the hub did not take is said inside the card, never
     * as a toast (web `permissionReplyFailed`): the request gone — a 404, or
     * a 409 that is not `session_inactive` — is the benign
     * [PermissionRowOverride.AlreadyHandled]; anything else is
     * [PermissionRowOverride.Failed], and the card asks again.
     */
    fun resolvePermission(requestId: String, action: PermissionAction) {
        // One answer on its wire at a time; a card whose answer the hub did not take, or whose
        // request is gone, asks again (web: the buttons are enabled again once the error is set).
        val current = permissionOverrides.value[requestId]
        if (current is PermissionRowOverride.Resolving) return
        permissionOverrides.update { it + (requestId to PermissionRowOverride.Resolving(action)) }
        scope.launch {
            try {
                when (action) {
                    PermissionAction.Deny -> api.denyPermission(sessionId, requestId)
                    PermissionAction.Abort -> api.denyPermission(sessionId, requestId, decision = "abort")
                    else -> api.approvePermission(sessionId, requestId, approveBody(requestId, action))
                }
                // Success: stay `Resolving`; the agentState patch clears the
                // pending request and the pipeline prunes the override.
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                permissionOverrides.update {
                    it + (requestId to if (permissionRequestIsGone(error)) PermissionRowOverride.AlreadyHandled else PermissionRowOverride.Failed(dialogRefusal(error)))
                }
                // The card the thread still shows may be out of date — the answer may have reached the agent all
                // the same, or the request is gone: the conversation is asked for again (web `recoverWindowAfterGapResume`).
                if (permissionCardMayBeStale(error)) askForTheConversationAgain()
            }
        }
    }

    /**
     * Asks the hub for the conversation again: both the message window and the
     * session detail (`agentState.requests`) are refreshed so a permission card
     * the agent no longer waits for leaves the thread even when SSE is down
     * (web `recoverWindowAfterGapResume` + session detail refresh). Best-effort
     * — a readback that fails changes nothing.
     */
    private fun askForTheConversationAgain() {
        val store = windowStore.value
        scope.launch(workerContext) {
            if (store != null) {
                launch { runCatching { store.syncTail(ensureAfterCurrent = true, allowingHistoryReset = true) } }
            }
            launch { runCatching { recheckSessionDetail() } }
        }
    }

    private fun approveBody(requestId: String, action: PermissionAction): ApprovePermissionRequest {
        val flavor = currentFlavor()
        val request = currentDetail()?.agentState?.requests?.get(requestId)
        val toolName = request?.tool
        val codexUx = isCodexPermissionUx(flavor, toolName)
        return when (action) {
            PermissionAction.Allow ->
                if (codexUx) ApprovePermissionRequest(decision = "approved")
                else ApprovePermissionRequest()

            PermissionAction.AllowForSession ->
                if (flavor == "claude") {
                    val command = if (toolName == "Bash") {
                        getInputStringAny(request?.arguments, listOf("command", "cmd"))
                    } else {
                        null
                    }
                    val toolIdentifier = if (toolName == "Bash" && command != null) {
                        "Bash($command)"
                    } else {
                        toolName ?: ""
                    }
                    ApprovePermissionRequest(allowTools = listOf(toolIdentifier))
                } else {
                    ApprovePermissionRequest(decision = "approved_for_session")
                }

            PermissionAction.AllowAllEdits -> ApprovePermissionRequest(mode = "acceptEdits")

            is PermissionAction.FlatAnswers -> ApprovePermissionRequest(
                answers = buildJsonObject {
                    action.answers.forEach { (key, values) ->
                        put(key, JsonArray(values.map(::JsonPrimitive)))
                    }
                },
            )

            is PermissionAction.NestedAnswers -> ApprovePermissionRequest(
                answers = buildJsonObject {
                    action.answers.forEach { (key, values) ->
                        put(
                            key,
                            buildJsonObject {
                                put("answers", buildJsonArray { values.forEach { add(JsonPrimitive(it)) } })
                            },
                        )
                    }
                },
            )

            PermissionAction.Deny, PermissionAction.Abort ->
                error("deny actions do not build approve bodies")
        }
    }

    // ---------------------------------------------------- Codex plan actions --

    private fun buildCodexPlanActions(
        detail: Session?, operations: CodexPlanOperations, busy: Boolean,
    ): CodexPlanActions = CodexPlanActions(
        proposalId = detail?.agentState?.codexPlanProposalId?.takeIf {
            detail.active && detail.metadata?.flavor == "codex"
                && detail.metadata?.capabilities?.concurrentClients == true
                && it !in operations.implementedPlanIds
                && it !in operations.continuedPlanIds
        },
        pendingPlanId = operations.pendingPlanId,
        disabled = busy || detail?.thinking == true,
        errors = operations.errors,
    )

    // Re-read live inputs for callbacks; a combined StateFlow can lag a UI tap.
    private fun currentCodexPlanActions() = buildCodexPlanActions(
        sessionStore.currentDetail(sessionId), codexPlanOperations.value,
        wire.value != null || configOpPending.value,
    )

    fun implementCodexPlan(planId: String) {
        val previous = codexPlanOperations.value
        if (!currentCodexPlanActions().forPlan(planId).canAct) return
        if (!codexPlanOperations.compareAndSet(previous, previous.copy(
                pendingPlanId = planId, errors = previous.errors - planId,
            ))) return
        scope.launch {
            try {
                try {
                    api.implementCodexPlan(sessionId, planId)
                    // Acceptance wins over a failed or temporarily stale refresh.
                    codexPlanOperations.update { it.copy(implementedPlanIds = it.implementedPlanIds + planId) }
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Exception) {
                    val serverMessage = (error as? ApiError)?.body?.let {
                        runCatching { HapiJson.parseToJsonElement(it).objOrNull?.get("error").stringOrNull }.getOrNull()
                    }
                    codexPlanOperations.update {
                        it.copy(errors = it.errors + (planId to CodexPlanFailure(serverMessage ?: error.message)))
                    }
                }
                // Another client may have consumed/withdrawn the proposal, even
                // after a failure. Refresh without resubmitting an uncertain POST.
                try {
                    recheckSessionDetail()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    // Keep the last state; SSE/reconnection will refresh later.
                }
            } finally {
                codexPlanOperations.update { it.copy(pendingPlanId = null) }
            }
        }
    }

    fun continueCodexPlan(planId: String) {
        if (!currentCodexPlanActions().forPlan(planId).canAct) return
        codexPlanOperations.update {
            it.copy(continuedPlanIds = it.continuedPlanIds + planId, errors = it.errors - planId)
        }
        composerFocusRequest.update { it + 1 }
    }

    // ------------------------------------------------------------ model error --

    /**
     * What the banner shows of the hub's record of the last model error (web
     * `components/ModelErrorBanner.tsx` over `metadata.lastModelError`):
     * [error] once there is one to show at all — not acknowledged — with its
     * state; whether the "Bridge & retry" word is offered (a Cursor session
     * that is active, web `onBridge`); and how the last bridge stands.
     */
    data class ModelErrorBannerUi(
        val error: LastModelError? = null,
        /** Web `onBridge`: passed only for a Cursor session that is active — the hub bridges no other flavor. */
        val canBridge: Boolean = false,
        /** The request is out, or its outcome is not on record yet (web `isBridging`). */
        val bridging: Boolean = false,
        /** Web `bridgeErrorReason`: the last bridge failed for the error on record — said in the banner's fixed sentence. */
        val bridgeFailed: Boolean = false,
    )

    /** Web `pendingBridgeEventId`: the CLI took the bridge for this error; dropped once it stops settling ([bridgeLatchWatch]). */
    private val mutableBridgePendingEventId = MutableStateFlow<String?>(null)

    /** Web `isBridgingModelError`: the bridge request is on its way. */
    private val bridgeInFlight = MutableStateFlow(false)

    /** Web `bridgeFailure`: what the hub or the line said of the bridge that did not go. */
    private val mutableBridgeFailure = MutableStateFlow<ModelErrorBridgeFailure?>(null)

    /**
     * Web's effect over `shouldKeepPendingBridge`: the latch is let go the
     * moment the bridge stops settling — recovered, failed, superseded,
     * acknowledged, or another error on record — or the session stops.
     */
    private val bridgeLatchWatch: Job = scope.launch {
        combine(sessionStore.sessionDetail(sessionId), mutableBridgePendingEventId) { detail, pending -> detail to pending }
            .mapNotNull { (detail, pending) ->
                pending?.takeIf { !shouldKeepPendingBridge(detail?.active == true, detail?.metadata.isModelErrorBridgeSettling(it)) }
            }
            .distinctUntilChanged()
            .collect { stale -> mutableBridgePendingEventId.compareAndSet(stale, null) }
    }

    /** The banner's model, as the web builds it in `SessionChat.tsx`. */
    val modelErrorBanner: StateFlow<ModelErrorBannerUi> = combine(
        sessionStore.sessionDetail(sessionId),
        mutableBridgePendingEventId,
        bridgeInFlight,
        mutableBridgeFailure,
    ) { detail, pending, inFlight, failure ->
        val metadata = detail?.metadata
        ModelErrorBannerUi(
            error = metadata.modelErrorShown(),
            canBridge = metadata?.flavor == "cursor" && detail?.active == true,
            bridging = inFlight || metadata.isModelErrorBridgeSettling(pending),
            bridgeFailed = visibleBridgeFailureReason(failure, metadata?.lastModelError?.eventId) != null,
        )
    }.stateIn(scope, SharingStarted.Eagerly, ModelErrorBannerUi())

    /**
     * Web `handleAcknowledgeModelError`: the banner's Dismiss. The hub marks
     * the record acknowledged; a record without an id is only asked for
     * again. A refusal of the ask is not spoken (web: `.catch(() => {})`) —
     * the record is then what the hub still says.
     */
    fun acknowledgeModelError() {
        val eventId = currentDetail()?.metadata?.lastModelError?.eventId?.takeIf { it.isNotEmpty() }
        scope.launch {
            if (eventId != null) {
                runCatching { api.acknowledgeModelError(sessionId, eventId) }
                    .onFailure { if (it is CancellationException) throw it }
            }
            reloadDetailBestEffort()
        }
    }

    /**
     * Web `handleBridgeModelError`: ask the CLI to bridge over the transient
     * error and re-send the last message. One at a time, and none while a
     * bridge's outcome is still awaited. The hub's `ok` latches the event as
     * pending (the metadata says how it went); its `reason` for not taking
     * it, or the line's own failure, is kept for the error it was asked of.
     * The session is asked for again either way, as on the web.
     */
    fun bridgeModelError() {
        val detail = currentDetail() ?: return
        val metadata = detail.metadata ?: return
        if (metadata.flavor != "cursor" || !detail.active) return
        if (bridgeInFlight.value || modelErrorBanner.value.bridging) return
        val eventId = metadata.lastModelError?.eventId?.takeIf { it.isNotEmpty() }
        scope.launch {
            if (eventId == null) {
                reloadDetailBestEffort()
                return@launch
            }
            bridgeInFlight.value = true
            mutableBridgeFailure.value = null
            try {
                val answer = api.bridgeModelError(sessionId, eventId)
                if (answer.ok) {
                    mutableBridgePendingEventId.value = eventId
                } else {
                    mutableBridgeFailure.value = ModelErrorBridgeFailure(eventId, answer.reason ?: "not_bridgeable")
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                mutableBridgeFailure.value = ModelErrorBridgeFailure(eventId, error.message ?: "bridge_failed")
            } finally {
                bridgeInFlight.value = false
            }
            reloadDetailBestEffort()
        }
    }

    // ---------------------------------------------------------------- config --

    /**
     * Web's terminal-control flag (SessionChat.tsx:996):
     * `controlledByUser && !concurrentClients` — shared-clients sessions
     * report the flag but keep remote config switching.
     */
    private fun terminalControlled(detail: Session?): Boolean =
        detail?.agentState?.controlledByUser == true && detail?.metadata?.capabilities?.concurrentClients != true

    /**
     * `POST /permission-mode` with an optimistic detail flip; server truth on
     * error. Inactive sessions stay switchable (web parity — the send path
     * auto-resumes); only copilot sessions under local terminal control lose
     * the switcher (web withholds the callback, SessionChat.tsx:2159-2163).
     */
    fun setPermissionMode(mode: PermissionMode) {
        if (currentFlavor() == "copilot" && terminalControlled(currentDetail())) return
        runConfigChange(
            optimistic = { it.copy(permissionMode = mode.wireId) },
            call = { api.setPermissionMode(sessionId, mode.wireId) },
        )
    }

    /**
     * `POST /model` — null clears back to the agent default.
     *
     * Agy sends its pick with the effort in force when the picked model
     * offers it, else none (web `effortChange` of `applyModelChange`: the
     * session never runs a model with an effort it does not offer). A
     * Copilot session under local terminal control makes no request — its
     * CLI owns the pick (web withholds `onModelChange`, the rows greyed).
     */
    fun setModel(model: String?) {
        val flavor = currentFlavor()
        if (flavor == "copilot" && terminalControlled(currentDetail())) return
        if (flavor == "agy") {
            val detail = currentDetail()
            val choices = agyChoices(catalogs.value)
            val effort = agyEffortForModelChange(choices, model, agySelection(detail, choices).currentEffort)
            runConfigChange(
                optimistic = { it.copy(model = model, effort = effort) },
                call = { api.setModelAndEffort(sessionId, model, effort) },
            )
            return
        }
        runConfigChange(
            optimistic = { it.copy(model = model) },
            call = { api.setModel(sessionId, model) },
            // Web invalidates the DSH list after a switch: its rows may have moved.
            onConfirmed = if (flavor == "dsh") ({ catalogs.update { it.copy(loadedFlavor = null) } }) else null,
        )
    }

    /**
     * Pi's pick, `POST /model {model: {provider, modelId}}` (web
     * `handleModelChange({provider, modelId})`): the two travel together —
     * the runner cannot resolve a bare model id, and two providers may offer
     * the same one. A Copilot-shaped terminal lock does not apply (pi has no
     * rows then), so the ordinary shared rollback stands: a switch the hub
     * does not confirm is said as unconfirmed with a way to ask again.
     */
    fun setPiModel(provider: String, modelId: String) {
        runConfigChange(
            optimistic = { it.copy(model = modelId) },
            call = { api.setPiModel(sessionId, provider, modelId) },
        )
    }

    /**
     * Web `codexCollaborationModeSupported && session.active && !controlledByUser`:
     * a codex session that is running and not driven from a local terminal is
     * the only one the sheet offers its rows to, and the only one that posts.
     */
    private fun configModesWritable(flavor: String): Boolean {
        val detail = currentDetail() ?: return false
        return currentFlavor() == flavor && detail.active && !terminalControlled(detail)
    }

    /**
     * `POST /collaboration-mode` (codex): `default` or `plan`, optimistically
     * flipped; the shared rollback says an unconfirmed change and offers the
     * same tap again (web `handleCollaborationModeChange`).
     */
    fun setCollaborationMode(mode: CodexCollaborationMode) {
        if (!configModesWritable("codex")) return
        runConfigChange(
            optimistic = { it.copy(collaborationMode = mode.wireId) },
            call = { api.setCollaborationMode(sessionId, mode.wireId) },
        )
    }

    /**
     * `POST /copilot-agent-mode` (copilot): `interactive`, `plan` or
     * `autopilot`, same gate and the same shared rollback as
     * [setCollaborationMode].
     */
    fun setCopilotAgentMode(mode: CopilotAgentMode) {
        if (!configModesWritable("copilot")) return
        runConfigChange(
            optimistic = { it.copy(copilotAgentMode = mode.wireId) },
            call = { api.setCopilotAgentMode(sessionId, mode.wireId) },
        )
    }

    /**
     * Effort switch, flavor-routed: claude/grok/copilot/kimi → `POST /effort`;
     * codex/opencode/dsh/hermes → `POST /model-reasoning-effort` (the hub
     * accepts dsh and hermes since the v29.x web rail); agy has no effort
     * endpoint — its level is part of the model pick, so the current model
     * is sent again with the new effort (web `handleEffortChange`). Null
     * clears. Pi's rows toggle off by posting null when the clicked row is
     * already selected (web parity). Changes apply on the next turn, like
     * every flavor.
     */
    fun setEffort(effort: String?) {
        val flavor = currentFlavor()
        if (flavor == "agy") {
            val choices = agyChoices(catalogs.value)
            val model = agySelection(currentDetail(), choices).currentModel
            runConfigChange(
                optimistic = { it.copy(effort = effort) },
                call = { api.setModelAndEffort(sessionId, model, effort) },
            )
            return
        }
        val usesReasoningEffort = flavor == "codex" || flavor == "opencode" || flavor == "dsh" || flavor == "hermes"
        runConfigChange(
            optimistic = {
                if (usesReasoningEffort) it.copy(modelReasoningEffort = effort) else it.copy(effort = effort)
            },
            call = {
                if (usesReasoningEffort) {
                    api.setModelReasoningEffort(sessionId, effort)
                } else {
                    api.setEffort(sessionId, effort)
                }
            },
        )
    }

    /**
     * `POST /service-tier` (codex Fast mode) — `'fast' | 'standard'`; an
     * explicit `'standard'` persists Fast-off distinctly from an untouched
     * session. Optimistic flip with the shared rollback.
     */
    fun setServiceTier(serviceTier: String) {
        runConfigChange(
            optimistic = { it.copy(serviceTier = serviceTier) },
            call = { api.setServiceTier(sessionId, serviceTier) },
        )
    }

    /**
     * How long the hand-over's landing is waited for after its request was
     * acked (the hub's control RPC answers within 10 s; the CLI's loop then
     * publishes the new owner). Past it one more detail ask is made, and a
     * word that still says the terminal owns the session settles the attempt
     * as unconfirmed — never as a silent success or a re-armable failure.
     */
    private val switchRemoteLandBudgetMs = 60_000L

    /**
     * `POST /api/sessions/:id/switch` — hand a terminal-controlled session to
     * remote control (web `handleSwitchToRemote` → `useSessionActions`'
     * `switchSession`). No optimistic flip: the hub's word is what takes the
     * terminal's control away, and its 200 only acks the CLI's local exit —
     * the session record keeps the old owner until the loop publishes the new
     * one. So the busy latch holds until the detail is observed no longer
     * terminal-controlled (web `isSwitching`, cleared only on the observed
     * flag or an error; the SSE patch or a reload brings it). If the word
     * does not come within the budget, one more ask is made and, still local,
     * the hand-over is unconfirmed: said so under the button, which stays
     * inert — a POST on that stale word would be read by the CLI as the
     * opposite switch — until the SSE word lands (a reopened chat's fresh
     * detail is the other way out; an explicit failure is the only other
     * thing that re-arms it). A session not under terminal control
     * (shared-clients ones included, web SessionChat.tsx:1311) makes no
     * request, as the hub would refuse it (409
     * `control_mode_not_applicable`). A failure clears the latch and hands
     * the gate back at once — a retry is live while the record rolls forward
     * in the background, however slowly the line answers that read — and is
     * said through the app's change-not-confirmed path with a way to ask
     * again, staying under the sheet's button
     * ([SessionConfigUi.switchRemoteRefusal]): the web only resets its latch
     * silently, but there is nothing else on a phone to say the tap did
     * nothing.
     */
    fun switchToRemoteMode() {
        if (!terminalControlled(currentDetail())) return
        // An unconfirmed hand-over is not a failure: its word may still land,
        // and a POST on the stale one would be read as the opposite switch.
        if (switchRemoteProgress.value.unconfirmed) return
        if (!switchRemoteFlight.compareAndSet(false, true)) return
        switchRemoteProgress.value = SwitchRemoteProgress(pending = true)
        scope.launch {
            try {
                withContext(wireDispatcher) { api.switchSession(sessionId) }
                // The web invalidates the list query right away…
                sessionStore.scheduleRefresh()
                val landed = withTimeoutOrNull(switchRemoteLandBudgetMs) {
                    // …and the session query: one ask now, then the word of the
                    // landing, which arrives by this read or the SSE patch.
                    reloadDetailBestEffort()
                    sessionStore.sessionDetail(sessionId).first { !terminalControlled(it) }
                    Unit
                }
                // One more ask before deciding anything, so a slow answer to the
                // first does not settle what has not been asked twice.
                var settled = landed != null
                if (!settled) {
                    reloadDetailBestEffort()
                    settled = !terminalControlled(currentDetail())
                }
                if (settled) {
                    switchRemoteProgress.value = SwitchRemoteProgress()
                } else {
                    switchRemoteProgress.value = SwitchRemoteProgress(unconfirmed = true)
                    observeUnconfirmedLanding()
                }
                // The latch lets go, then the gate: a tap between the two is
                // only ever swallowed, never doubled.
                switchRemoteFlight.set(false)
            } catch (cancellation: CancellationException) {
                // The scope is going away (the chat left for good); the gate
                // dies with it.
                throw cancellation
            } catch (error: Exception) {
                val refusal = configChangeRefusal(error)
                // The gate hands back with the latch (web resets its
                // `isSwitching` on error): whatever the line does to the
                // roll-forward read below, a retry is live now.
                switchRemoteProgress.value = SwitchRemoteProgress(refusal = refusal)
                switchRemoteFlight.set(false)
                notice(ChatNotice.ChangeNotConfirmed(refusal) { switchToRemoteMode() })
                // Roll forward to server truth out of the retry's way: bounded,
                // silent when the line is down (the detail flow carries the
                // word when it returns).
                launch {
                    withTimeoutOrNull(switchRemoteLandBudgetMs) { reloadDetailBestEffort() }
                }
            }
        }
    }

    /**
     * The standing watch for an unconfirmed hand-over: only the word that it
     * landed clears it. A fresh word that still says the terminal owns the
     * session is not a failure the page can tell from an unrelated patch —
     * the button waits either way (a reopened chat starts over on fresh
     * words; an explicit failure is what re-arms it there).
     */
    private fun observeUnconfirmedLanding() {
        if (switchRemoteUnconfirmedJob != null) return
        switchRemoteUnconfirmedJob = scope.launch {
            try {
                sessionStore.sessionDetail(sessionId).first { !terminalControlled(it) }
                switchRemoteUnconfirmedJob = null
                if (switchRemoteProgress.value.unconfirmed) {
                    switchRemoteProgress.value = SwitchRemoteProgress()
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                switchRemoteUnconfirmedJob = null
            }
        }
    }

    /**
     * Best-effort detail reload (web invalidates the session query): a
     * failure is not spoken — the landing wait or SSE brings the hub's word
     * either way. Never swallows cancellation.
     */
    private suspend fun reloadDetailBestEffort() {
        try {
            withContext(wireDispatcher) { recheckSessionDetail() }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // The line may be down; the detail flow still carries the word when it returns.
        }
    }

    /**
     * Flavors whose config sheet asks for a dynamic catalog (claude's falling
     * back to its built-in list; agy's to the machine's, else the presets).
     */
    private val configCatalogFlavors = setOf(
        "claude", "codex", "opencode", "grok", "pi", "cursor", "dsh", "hermes", "zcode", "copilot", "kimi", "agy",
    )

    /**
     * Fetch the session flavor's dynamic config catalogs (codex models +
     * efforts, opencode/grok reasoning-effort options, pi models, cursor
     * session+machine catalogs, dsh/hermes models, claude models, the
     * running Copilot / Kimi session's own lists, the machine's agy list).
     * One load per flavor: a failure leaves `loadedFlavor` null so the next
     * sheet open retries. Other flavors are a no-op (static/no catalog).
     * Claude is the one asked again on every open of the sheet — its list
     * changes on the hub while the screen stays open — and what the sheet
     * has stands meanwhile: the built-in list, or the last catalog's rows
     * (never a spinner).
     *
     * Copilot and Kimi effort levels are not a load of this sheet's: they
     * are asked for by [startReasoningOptionsWatch] for as long as the chat
     * is open (web keeps those queries mounted, keyed by the model).
     */
    fun loadModelOptions() {
        val flavor = currentFlavor() ?: return
        if (flavor !in configCatalogFlavors) return
        if (flavor == "copilot" || flavor == "kimi") startReasoningOptionsWatch(flavor)
        val state = catalogs.value
        val everyOpen = flavor == "claude"
        if (state.loading || (!everyOpen && state.loadedFlavor == flavor)) return
        catalogs.value = if (everyOpen) state.copy(loading = true) else ConfigCatalogs(loading = true)
        scope.launch {
            catalogs.value = when (flavor) {
                "codex" -> loadCodexCatalogs(currentDetail())
                "opencode" -> loadOpencodeCatalogs()
                "grok" -> loadGrokCatalogs()
                "pi" -> loadPiCatalogs()
                "cursor" -> loadCursorCatalogs()
                "claude" -> loadClaudeCatalogs(currentDetail())
                "dsh" -> loadDshCatalogs()
                "hermes" -> loadHermesCatalogs()
                "zcode" -> loadZcodeCatalogs()
                "copilot" -> loadCopilotCatalogs(currentDetail())
                "kimi" -> loadKimiCatalogs(currentDetail())
                "agy" -> loadAgyCatalogs(currentDetail())
                else -> ConfigCatalogs()
            }
            // Whose account this is decides the way into the catalog: asked once a list that could have the way in is in hand.
            if ((flavor == "claude" || flavor == "dsh") && !catalogEditorAsked) {
                catalogEditorAsked = true
                scope.launch { mutableCanEditCatalog.value = canEditModelCatalog() }
            }
        }
    }

    private suspend fun canEditModelCatalog(): Boolean = try {
        catalogEditor?.invoke() == true
    } catch (cancellation: CancellationException) {
        throw cancellation
    } catch (_: Exception) {
        false
    }

    /**
     * Web `useCopilotReasoningEffortOptions` / `useKimiReasoningEffortOptions`:
     * the levels of the session's model, keyed by it (a switch hides the
     * previous model's until the new ones are in), asked again every 5 s
     * while the CLI answers `success: false` — it does until a switch has
     * been applied — and given up only when the chat stops. Not asked while
     * the session is inactive or under local terminal control (the hooks'
     * `enabled`); what was in hand then stays out of the sheet.
     */
    private var reasoningOptionsJob: Job? = null
    private var reasoningOptionsFlavor: String? = null
    private var catalogEditorAsked = false

    private data class ReasoningOptionsKey(val enabled: Boolean, val model: String?)

    private fun startReasoningOptionsWatch(flavor: String) {
        if (reasoningOptionsJob?.isActive == true && reasoningOptionsFlavor == flavor) return
        reasoningOptionsJob?.cancel()
        reasoningOptionsFlavor = flavor
        reasoningOptionsJob = scope.launch {
            sessionStore.sessionDetail(sessionId)
                .map { detail ->
                    // The query's key (web: the model) and its gate, in one: a closed gate asks for nothing.
                    val enabled = detail?.active == true && detail.agentState?.controlledByUser != true
                    ReasoningOptionsKey(enabled, if (enabled) detail?.model else null)
                }
                .distinctUntilChanged()
                .collectLatest { key ->
                    // A closed gate is its own key: it cancels the poll that was running.
                    if (!key.enabled) return@collectLatest
                    val model = key.model
                    val fetch = if (flavor == "copilot") {
                        api::getSessionCopilotReasoningEffortOptions
                    } else {
                        api::getSessionKimiReasoningEffortOptions
                    }
                    while (isActive) {
                        val answer = try {
                            fetch(sessionId)
                        } catch (cancellation: CancellationException) {
                            throw cancellation
                        } catch (_: Exception) {
                            null
                        }
                        if (answer?.success == true) {
                            val options = answer.options ?: emptyList()
                            catalogs.update { state ->
                                if (flavor == "copilot") {
                                    state.copy(copilotEfforts = options, copilotEffortsModel = model)
                                } else {
                                    state.copy(kimiEfforts = options, kimiEffortsModel = model)
                                }
                            }
                            break
                        }
                        // Web refetches after 5 s until the CLI is ready.
                        delay(REASONING_OPTIONS_POLL_MS)
                    }
                }
        }
    }

    /**
     * Web `useCopilotModels` for a session: its models, or null when the
     * hub did not answer (`success: false`, a refusal). Not asked while the
     * session is inactive or under local terminal control; the sheet shows
     * Auto alone then, as the web's picker does.
     */
    private suspend fun loadCopilotCatalogs(session: Session?): ConfigCatalogs {
        val enabled = session?.active == true && session.agentState?.controlledByUser != true
        val answer = if (enabled) {
            try {
                api.getSessionCopilotModels(sessionId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        // A list that did not come is asked for again on the next open of the sheet.
        return ConfigCatalogs(
            loadedFlavor = if (answer?.success == true) "copilot" else null,
            copilotModels = if (answer?.success == true) answer.availableModels ?: emptyList() else null,
        )
    }

    /** Web `useKimiModelsForSession`: the running Kimi session's models (it discovers them over its own connection), or null when they did not come. */
    private suspend fun loadKimiCatalogs(session: Session?): ConfigCatalogs {
        val answer = if (session?.active == true) {
            try {
                api.getSessionKimiModels(sessionId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        return ConfigCatalogs(
            loadedFlavor = if (answer?.success == true) "kimi" else null,
            kimiModels = if (answer?.success == true) answer.availableModels ?: emptyList() else null,
        )
    }

    /**
     * Web `useAgyModels` for the session's machine: its catalog while the
     * session is active; null when it answered nothing — the presets stand
     * in, as in the composer. The machine-level endpoint is the one the
     * create form reads too; nothing here changes for that.
     */
    private suspend fun loadAgyCatalogs(session: Session?): ConfigCatalogs {
        val machineId = session?.metadata?.machineId
        val answer = if (session?.active == true && machineId != null) {
            try {
                api.getMachineAgyModels(machineId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        val models = answer?.availableModels.orEmpty()
        return ConfigCatalogs(
            loadedFlavor = if (models.isNotEmpty()) "agy" else null,
            agyModels = models.takeIf { it.isNotEmpty() },
        )
    }

    /**
     * Web `useAgyModels` under `applyAgyCatalogAnnouncement`: the machine published a newer catalog, so
     * the sheet re-reads the rows — and only the rows. The pick lives on the session (`detail.model` /
     * `detail.effort`), which nothing here touches. The sheet is the only thing that ever loads this
     * catalog ([loadModelOptions]), so an announcement heard while it is closed asks for nothing.
     */
    private fun applyAgyCatalogRefresh(refresh: AgyCatalogRefresh) {
        val detail = currentDetail() ?: return
        val machineId = detail.metadata?.machineId ?: return
        val announced = when (refresh) {
            is AgyCatalogRefresh.Machine -> refresh.machineId
            AgyCatalogRefresh.All -> machineId
        }
        if (announced != machineId) return
        // Only a sheet that holds this machine's catalog: `loadedFlavor == "agy"` is the answer that filled it.
        if (catalogs.value.loadedFlavor != "agy") return
        val askedFor = machineId
        scope.launch {
            val response = try {
                api.getMachineAgyModels(askedFor)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
            val models = response?.takeIf { it.success }?.availableModels.orEmpty()
            if (models.isEmpty()) return@launch
            catalogs.update { current ->
                // A sheet that closed (or moved to another flavor) meanwhile keeps what it holds.
                if (current.loadedFlavor != "agy") current else current.copy(agyModels = models)
            }
        }
    }

    private val agyPresetCatalog: List<AgyModelSummary> =
        agyPresetCatalog(app.hapi.companion.feature.newsession.FlavorModelOptions.AGY_MODEL_LABELS)

    /** Web `agyChoices`: the machine catalog's choices, else the presets' (a lapsed sign-in shows its last known list here too). */
    private fun agyChoices(catalogs: ConfigCatalogs): List<AgyModelChoice> =
        getAgyModelChoices(catalogs.agyModels?.takeIf { it.isNotEmpty() } ?: agyPresetCatalog)

    private fun agySelection(detail: Session?, choices: List<AgyModelChoice>): AgySessionSelection =
        agySessionSelection(choices, detail?.model, detail?.effort)

    /**
     * The models of a Codex session, asked for as the web's `useCodexModels`
     * asks. A session shared by several clients (`concurrentClients`) has its
     * own app server and lists from it — from the machine's runner only when
     * that target is missing; any other session uses the machine's catalog —
     * from the session only when the machine says it has no such target. A
     * failure for any other reason is not asked another way, as on the web.
     * What is said of a failure is the web's too: the hub's `error` of an
     * answer that says `success: false`, else the request's own message.
     */
    private suspend fun loadCodexCatalogs(session: Session?): ConfigCatalogs {
        val machineId = session?.metadata?.machineId
        val sharedBySeveralClients = session?.metadata?.capabilities?.concurrentClients == true
        val response = try {
            if (sharedBySeveralClients) {
                try {
                    api.getSessionCodexModels(sessionId)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Exception) {
                    if (machineId != null && namesNoRpcTarget(error)) api.getMachineCodexModels(machineId) else throw error
                }
            } else {
                try {
                    if (machineId != null) api.getMachineCodexModels(machineId) else api.getSessionCodexModels(sessionId)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Exception) {
                    if (machineId != null && namesNoRpcTarget(error)) api.getSessionCodexModels(sessionId) else throw error
                }
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            mutableCodexModelsError.value = error.message ?: CODEX_MODELS_FAILED
            return ConfigCatalogs()
        }
        val models = response.models
        return if (response.success && models != null) {
            mutableCodexModelsError.value = null
            ConfigCatalogs(loadedFlavor = "codex", codexModels = models)
        } else {
            mutableCodexModelsError.value = response.error ?: CODEX_MODELS_FAILED
            ConfigCatalogs()
        }
    }

    /** Web `RPC_TARGET_MISSING_ERROR_CODE`: nobody is registered to take the request that way. */
    private fun namesNoRpcTarget(error: Exception): Boolean = error is ApiError && error.code == RPC_TARGET_MISSING

    /** Silent-hide on failure — the opencode section simply stays absent (web parity). */
    private suspend fun loadOpencodeCatalogs(): ConfigCatalogs {
        val response = try {
            api.getSessionOpencodeReasoningEffortOptions(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return ConfigCatalogs()
        }
        val options = response.options
        return if (response.success && options != null) {
            ConfigCatalogs(loadedFlavor = "opencode", opencodeEfforts = options)
        } else {
            ConfigCatalogs()
        }
    }

    /** Silent-hide on failure — the grok section stays absent (web parity). */
    private suspend fun loadGrokCatalogs(): ConfigCatalogs {
        val response = try {
            api.getSessionGrokReasoningEffortOptions(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return ConfigCatalogs()
        }
        val options = response.options
        return if (response.success && options != null) {
            ConfigCatalogs(loadedFlavor = "grok", grokEfforts = options)
        } else {
            ConfigCatalogs()
        }
    }

    /** Silent-hide on failure — pi thinking levels need the resolved model row. */
    private suspend fun loadPiCatalogs(): ConfigCatalogs {
        val response = try {
            api.getSessionPiModels(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return ConfigCatalogs()
        }
        val models = response.availableModels
        return if (response.success && models != null) {
            ConfigCatalogs(loadedFlavor = "pi", piModels = models)
        } else {
            ConfigCatalogs()
        }
    }

    /**
     * Silent-hide on failure — dsh exposes its catalog through ACP config
     * options (Zed-style grouped provider/model tuples flattened server-side
     * into opaque value strings); switching rides the generic `POST /model`
     * rail with the value verbatim (web `useDshModelsForSession`).
     */
    private suspend fun loadDshCatalogs(): ConfigCatalogs {
        // The catalog's list is a bigger answer than the runner's own (every gateway's models): read off the main
        // thread, as a body that outlasts its headers cannot be read there.
        val response = try {
            withContext(wireDispatcher) { api.getSessionDshModels(sessionId) }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return ConfigCatalogs()
        }
        val models = response.availableModels
        return if (response.success && models != null) {
            ConfigCatalogs(loadedFlavor = "dsh", dshModels = models, dshCatalogRevision = response.catalogRevision)
        } else {
            ConfigCatalogs()
        }
    }

    /**
     * The models of a Claude session, asked for as the web's `useClaudeModels`
     * asks: the machine's list (`GET /api/machines/:id/claude-models`; there
     * is no session-level one), while the session is active and on a machine.
     * A failure is not spoken: the built-in list stands ([ConfigCatalogs.claudeModels] stays null).
     */
    private suspend fun loadClaudeCatalogs(session: Session?): ConfigCatalogs {
        val machineId = session?.metadata?.machineId
        if (machineId == null || session?.active != true) return ConfigCatalogs(loadedFlavor = "claude")
        val response = try {
            withContext(wireDispatcher) { api.getMachineClaudeModels(machineId) }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return ConfigCatalogs(loadedFlavor = "claude")
        }
        val models = response.availableModels
        return if (response.success && models != null) {
            ConfigCatalogs(loadedFlavor = "claude", claudeModels = models, claudeCatalogRevision = response.catalogRevision)
        } else {
            ConfigCatalogs(loadedFlavor = "claude")
        }
    }

    /**
     * Silent-hide on failure — hermes exposes its catalog through the
     * session's ACP config options (ListHermesModels; opaque `provider:model`
     * picker values); switching rides the generic `POST /model` rail with
     * the value verbatim (web `useHermesModelsForSession`).
     */
    private suspend fun loadHermesCatalogs(): ConfigCatalogs {
        val response = try {
            api.getSessionHermesModels(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return ConfigCatalogs()
        }
        val models = response.availableModels
        return if (response.success && models != null) {
            ConfigCatalogs(loadedFlavor = "hermes", hermesModels = models)
        } else {
            ConfigCatalogs()
        }
    }

    /**
     * Silent-hide on failure — zcode exposes its catalog through the
     * session's ACP config options (ListZcodeModels; opaque
     * `providerId\modelId` values, session-scoped like hermes); switching
     * rides the generic `POST /model` rail with the value verbatim (web
     * `useZcodeModelsForSession`).
     */
    private suspend fun loadZcodeCatalogs(): ConfigCatalogs {
        val response = try {
            api.getSessionZcodeModels(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return ConfigCatalogs()
        }
        val models = response.availableModels
        return if (response.success && models != null) {
            ConfigCatalogs(loadedFlavor = "zcode", zcodeModels = models)
        } else {
            ConfigCatalogs()
        }
    }

    /**
     * Session catalog first (authoritative); the machine catalog merges in to
     * fill display names and extra CLI skus — its failure is tolerated (web
     * parity: `useCursorModelsForMachine` error only downgrades readiness).
     */
    private suspend fun loadCursorCatalogs(): ConfigCatalogs {
        val session = try {
            api.getSessionCursorModels(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return ConfigCatalogs()
        }
        if (!session.success) return ConfigCatalogs()

        val machineId = currentDetail()?.metadata?.machineId
        val machine = if (machineId != null) {
            try {
                api.getMachineCursorModels(machineId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        return ConfigCatalogs(
            loadedFlavor = "cursor",
            cursorSessionModels = session.availableModels ?: emptyList(),
            cursorMachineModels = if (machine?.success == true) machine.availableModels ?: emptyList() else null,
            cursorSessionSkus = session.cliModelSkus ?: emptyList(),
            cursorMachineSkus = if (machine?.success == true) machine.cliModelSkus ?: emptyList() else null,
            cursorCurrentModelId = session.currentModelId,
        )
    }

    private fun runConfigChange(
        optimistic: (Session) -> Session,
        call: suspend () -> Unit,
        /** Runs once the hub took the change (web's query invalidations after a confirmed change). */
        onConfirmed: (() -> Unit)? = null,
    ) {
        if (!configOpPending.compareAndSet(expect = false, update = true)) return
        sessionStore.updateDetailLocal(sessionId, optimistic)
        scope.launch {
            try {
                call()
                onConfirmed?.invoke()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                // Roll back by rolling forward to server truth (an SSE patch
                // may have moved other fields since the optimistic write) — the
                // web asks for the session again too — and say it was not
                // confirmed, with a way to ask again (web `reportChangeNotConfirmed`).
                runCatching { recheckSessionDetail() }
                notice(ChatNotice.ChangeNotConfirmed(configChangeRefusal(error)) { runConfigChange(optimistic, call) })
            } finally {
                configOpPending.value = false
            }
        }
    }

    private fun buildConfigUi(
        detail: Session?,
        summary: SessionSummary?,
        catalogs: ConfigCatalogs,
        switchRemote: SwitchRemoteProgress = SwitchRemoteProgress(),
        canEditCatalog: Boolean = false,
    ): SessionConfigUi {
        val flavor = detail?.metadata?.flavor ?: summary?.metadata?.flavor
        var model = detail?.model
        val modelOptions: List<CatalogOption>?
        var modelOptionsLoading = false
        var effort: String? = null
        var effortOptions: List<CatalogOption>? = null
        var fastModeAvailable = false
        var variantOptions: List<CatalogOption>? = null
        var modelChangeEnabled = true
        // Web `onShowMoreModels`: the owner's way into the catalog, off a list the hub's catalog answered.
        var showMoreModels = false
        val active = detail?.active ?: summary?.active ?: false
        // Web `controlledByUser` as its copilot/kimi hooks and effort rows read it: the raw flag.
        val controlledByUser = detail?.agentState?.controlledByUser == true
        // Those effort rows have a callback only while the session is active and not under local terminal control.
        val effortRowsLive = active && !controlledByUser

        when (flavor) {
            "claude" -> {
                // The hub's catalog's rows once it answered (each under its gateway, the unreachable ones greyed
                // out, the session's row marked, no aliases); until then — and whenever it could not be asked —
                // exactly the built-in list, as before. No spinner either: the list is never empty while it loads.
                val claudeModels = catalogs.claudeModels
                modelOptions = if (claudeModels.isNullOrEmpty() || catalogs.claudeCatalogRevision == null) {
                    ModelCatalog.claudeModelOptions(model)
                } else {
                    ModelCatalog.claudeCatalogModelOptions(
                        claudeModels,
                        catalogs.claudeCatalogRevision,
                        currentModel = model,
                        currentSourceId = detail?.metadata?.modelSourceId,
                    )
                }
                effort = detail?.effort
                effortOptions = ModelCatalog.claudeEffortOptions(effort)
            }
            "codex" -> {
                val models = catalogs.codexModels
                if (models != null) {
                    modelOptions = models.map { summaryRow ->
                        CatalogOption(
                            value = summaryRow.id,
                            label = summaryRow.displayName + if (summaryRow.isDefault) " · default" else "",
                        )
                    }
                } else {
                    modelOptions = emptyList()
                    modelOptionsLoading = catalogs.loading
                }
                // Codex efforts come from the active model's advertised list
                // (selection, else default row); presets when it advertises
                // none — the section is never hidden (web parity).
                effort = detail?.modelReasoningEffort
                effortOptions = SessionConfigSections.codexReasoningEffortOptions(
                    effort,
                    models?.let { SessionConfigSections.codexModelReasoningEfforts(it, model) },
                )
                fastModeAvailable = SessionConfigSections.advertisesFastTier(model, models)
            }
            "opencode" -> {
                modelOptions = null // Model picker stays create-form only.
                effort = detail?.modelReasoningEffort
                effortOptions = SessionConfigSections.opencodeReasoningEffortOptions(effort, catalogs.opencodeEfforts)
            }
            "grok" -> {
                modelOptions = null
                effort = detail?.effort
                effortOptions = SessionConfigSections.grokReasoningEffortOptions(catalogs.grokEfforts)
            }
            "pi" -> {
                // Web `piModelGroups`: the session's own catalog, each provider's
                // models under its heading — the pick posts the pair, and two
                // providers may share a modelId. Never the generic synthesized
                // rows (they would post a bare id the runner cannot resolve), and
                // nothing at all while the catalog is empty or failed.
                effort = detail?.effort
                val piModels = catalogs.piModels
                val selectedPi = piModels?.let {
                    SessionConfigSections.piSelectedModel(it, model, detail?.metadata?.piSelectedModel)
                }
                modelOptions = SessionConfigSections.piModelOptions(piModels, selectedPi)
                effortOptions = SessionConfigSections.piThinkingOptions(effort, selectedPi)
            }
            "dsh" -> {
                // Opaque config-option values; labels come from the catalog's
                // `name` (else the raw tuple). Hidden while loading/empty/failed
                // — web builds `dshModelOptions` only for a non-empty list. A
                // list the hub's model catalog answered also groups the rows by
                // gateway and greys out the ones this machine cannot use.
                val dshModels = catalogs.dshModels
                modelOptions = if (dshModels.isNullOrEmpty()) {
                    null
                } else {
                    ModelCatalog.dshModelOptions(
                        dshModels,
                        catalogRevision = catalogs.dshCatalogRevision,
                        currentModel = model,
                        currentSourceId = detail?.metadata?.modelSourceId,
                    )
                }
                // Fixed off/low/high/max presets ('' = Provider default maps
                // onto the null Default row); no catalog dependency, so the
                // section shows even while the model list loads (web parity).
                effort = detail?.modelReasoningEffort?.trim()?.takeIf { it.isNotEmpty() }
                effortOptions = SessionConfigSections.dshReasoningEffortOptions(effort)
            }
            "hermes" -> {
                // Opaque `provider:model` picker values; labels come from
                // the catalog's `name` (else the raw id). Hidden while
                // loading/empty/failed — web builds `hermesModelOptions`
                // only for a non-empty list.
                val hermesModels = catalogs.hermesModels
                modelOptions = if (hermesModels.isNullOrEmpty()) {
                    null
                } else {
                    listOf(CatalogOption(null, "Default")) +
                        hermesModels.map { CatalogOption(it.modelId, it.name ?: it.modelId) }
                }
                // Fixed none…ultra presets ('default' = Provider default
                // maps onto the null Default row); no catalog dependency, so
                // the section shows even while the model list loads (web
                // parity — same shape as the dsh branch above).
                val rawEffort = detail?.modelReasoningEffort?.trim()?.lowercase()
                effort = rawEffort?.takeIf { it.isNotEmpty() && it != "default" }
                effortOptions = SessionConfigSections.hermesReasoningEffortOptions(effort)
            }
            "zcode" -> {
                // Session-scoped catalog like hermes (ListZcodeModels):
                // opaque `providerId\modelId` config-option values; labels
                // come from the catalog's `name` (else the raw id). Hidden
                // while loading/empty/failed. The thought/effort axis is
                // skipped entirely for zcode (no effort section).
                val zcodeModels = catalogs.zcodeModels
                modelOptions = if (zcodeModels.isNullOrEmpty()) {
                    null
                } else {
                    listOf(CatalogOption(null, "Default")) +
                        zcodeModels.map { CatalogOption(it.modelId, it.name ?: it.modelId) }
                }
                // The literal 'default' reset value highlights the Default
                // row (web SessionChat maps it onto the null entry).
                if (model?.trim()?.lowercase() == "default") model = null
            }
            "cursor" -> {
                modelOptions = null
                variantOptions = if (catalogs.loadedFlavor == "cursor") {
                    SessionConfigSections.cursorVariantOptions(cursorPicker(detail, catalogs))
                } else {
                    null
                }
            }
            // The running session's own pickers (web `copilotModelOptions`,
            // `kimiModelOptions`, `agyModelOptions` + `getAgyModelOptions`).
            "copilot" -> {
                // Auto and whatever the session listed so far — a list from the first moment, so never a spinner.
                modelOptions = copilotSessionModelOptions(catalogs.copilotModels ?: emptyList())
                // The pick is the CLI's while it drives the session from a local terminal (web withholds `onModelChange`).
                modelChangeEnabled = effortRowsLive
                effort = detail?.effort
                effortOptions = catalogedEffortOptions(catalogs.copilotEfforts, catalogs.copilotEffortsModel, model, effortRowsLive)
            }
            "kimi" -> {
                // Hidden until the session's list is in (web builds none for an empty one; no spinner either).
                modelOptions = catalogs.kimiModels?.takeIf { it.isNotEmpty() }?.let(::kimiSessionModelOptions)
                effort = detail?.effort
                effortOptions = catalogedEffortOptions(catalogs.kimiEfforts, catalogs.kimiEffortsModel, model, effortRowsLive)
            }
            "agy" -> {
                val choices = agyChoices(catalogs)
                modelOptions = agySessionModelOptions(catalogs.agyModels, agyPresetCatalog, model)
                val selection = agySessionSelection(choices, model, detail?.effort)
                effort = selection.currentEffort
                // Web `agyEffortOptions`: the model's own levels under a Default row —
                // none for a model without adjustable effort, and the section hides then
                // as it does while the session is inactive or under local terminal control.
                effortOptions = if (effortRowsLive && selection.effortOptions.isNotEmpty()) {
                    listOf(CatalogOption(value = null, label = "Default")) + selection.effortOptions
                } else {
                    null
                }
            }
            else -> modelOptions = null // Generic fallback: hide the picker.
        }

        // Web `onShowMoreModels`: `canEditCatalog && ((claude && catalogRevision) || (dsh && catalogRevision))`.
        if (canEditCatalog && modelOptions != null) {
            showMoreModels = when (flavor) {
                "claude" -> catalogs.claudeCatalogRevision != null && !catalogs.claudeModels.isNullOrEmpty()
                "dsh" -> catalogs.dshCatalogRevision != null && !catalogs.dshModels.isNullOrEmpty()
                else -> false
            }
        }

        return SessionConfigUi(
            flavor = flavor,
            active = active,
            controlledByUser = terminalControlled(detail),
            switchRemotePending = switchRemote.pending,
            switchRemoteUnconfirmed = switchRemote.unconfirmed,
            switchRemoteRefusal = switchRemote.refusal,
            permissionMode = detail?.permissionMode,
            permissionModes = PermissionModes.forFlavor(flavor),
            model = model,
            modelOptions = modelOptions,
            modelOptionsLoading = modelOptionsLoading,
            effort = effort,
            effortOptions = effortOptions,
            serviceTier = detail?.serviceTier,
            fastModeAvailable = fastModeAvailable,
            variantOptions = variantOptions,
            modelChangeEnabled = modelChangeEnabled,
            showMoreModels = showMoreModels,
            collaborationMode = detail?.collaborationMode,
            copilotAgentMode = detail?.copilotAgentMode,
        )
    }

    /**
     * Web's effort rows for copilot and kimi (`claudeEffortOptions` of
     * `HappyComposer` over the hook's answer): Default first, then the
     * levels the CLI listed for [model] — and none while they are another
     * model's (the query is keyed by it), have not come, or [live] is false
     * (the session inactive or under local terminal control: those hooks
     * stay disabled); the section hides.
     */
    private fun catalogedEffortOptions(
        options: List<GrokReasoningEffortOption>?,
        optionsModel: String?,
        model: String?,
        live: Boolean,
    ): List<CatalogOption>? {
        if (!live || options.isNullOrEmpty() || optionsModel != model) return null
        return SessionConfigSections.grokReasoningEffortOptions(options)
    }

    /** Session-sheet cursor picker: session + machine catalogs + merged CLI skus. */
    private fun cursorPicker(detail: Session?, catalogs: ConfigCatalogs): CursorModels.PickerState =
        CursorModels.buildSessionPickerState(
            sessionModels = catalogs.cursorSessionModels ?: emptyList(),
            machineModels = catalogs.cursorMachineModels ?: emptyList(),
            cliSkus = CursorModels.mergeCliSkus(
                catalogs.cursorMachineSkus ?: emptyList(),
                catalogs.cursorSessionSkus ?: emptyList(),
            ),
            sessionModel = detail?.model,
            sessionCurrentModelId = catalogs.cursorCurrentModelId,
        )

    // ------------------------------------------------------------- internals --

    private suspend fun awaitWindowStore(): MessageWindowStore =
        windowStore.filterNotNull().first()

    private fun currentDetail(): Session? =
        sessionStore.currentDetail(sessionId)

    /** The list row for this session, as the store holds it right now. */
    private fun currentSummary(): SessionSummary? =
        sessionStore.sessions.value.firstOrNull { it.id == sessionId }

    private fun currentFlavor(): String? =
        currentDetail()?.metadata?.flavor
            ?: sessionStore.sessions.value.firstOrNull { it.id == sessionId }?.metadata?.flavor

    /**
     * The session as its pending rows read it. [canSteer] is the web's
     * `canSteer` for them: a turn is running, the flavour has one to steer
     * into, and the session is not driven from a terminal alone.
     * [sharedNative] is a session several clients may drive at once, where a
     * send by hand could land twice.
     */
    private class SessionLiveState(
        val active: Boolean,
        val thinking: Boolean,
        val canSteer: Boolean = false,
        val sharedNative: Boolean = false,
        /**
         * Web `compactionPendingMessageIds` (`SessionChat.tsx`): the Codex
         * CLI's live compaction holds these queued rows' delivery — only for
         * a codex session that is active and steering, else the agent state
         * field says nothing a row should act on. Null ⇒ no such word.
         */
        val compactionPendingMessageIds: List<String>? = null,
    ) {
        /** Web `deliveryActive`: a turn is being dispatched, so nothing needs sending by hand. */
        val deliveryActive: Boolean get() = active && thinking
    }

    /** The state from the session's detail, where the agent state and the capabilities are. */
    private fun liveStateOf(detail: Session): SessionLiveState {
        val metadata = detail.metadata
        return SessionLiveState(
            active = detail.active,
            thinking = detail.thinking,
            canSteer = detail.active && detail.thinking && !terminalControlled(detail) &&
                Flavors.hasActiveSteeringTurn(metadata?.flavor, metadata, detail.thinking, detail.agentState?.steeringActive),
            sharedNative = metadata?.capabilities?.concurrentClients == true,
            compactionPendingMessageIds = if (
                metadata?.flavor == "codex" && detail.active && detail.agentState?.steeringActive == true
            ) {
                detail.agentState?.codexCompactionPendingMessageIds
            } else {
                null
            },
        )
    }

    private fun currentSessionState(): SessionLiveState {
        val detail = currentDetail()
        if (detail != null) return liveStateOf(detail)
        val summary = sessionStore.sessions.value.firstOrNull { it.id == sessionId }
        return SessionLiveState(summary?.active ?: false, summary?.thinking ?: false)
    }

    private fun sessionStateFlow() = combine(
        sessionStore.sessionDetail(sessionId),
        summaryFlow(),
    ) { detail, summary ->
        if (detail != null) {
            liveStateOf(detail)
        } else {
            SessionLiveState(
                active = summary?.active ?: false,
                thinking = summary?.thinking ?: false,
            )
        }
    }

    private fun summaryFlow() = sessionStore.sessions
        .map { list -> list.firstOrNull { it.id == sessionId } }
        .distinctUntilChanged()

    private suspend fun restoreDraft() {
        if (draftReady.isCompleted) return
        try {
            // Durable store first; the live snapshot ring is the fallback (the
            // supersession carry writes both — a failed durable write still
            // carries in-memory, web `liveSnapshots`).
            val draft = runCatching { drafts?.load(sessionId) }.getOrNull()
                ?: draftSnapshots?.get(sessionId)?.text
            if (composerDraft.value.text.isEmpty() && !draft.isNullOrEmpty()) replaceComposerTextRaw(draft)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // Ordinary chat remains usable when local draft storage fails.
        } finally {
            draftReady.complete(Unit)
        }
    }

    /**
     * Drafts v2 supersession carry (web `transferComposerDraft`): the whole
     * draft — text and attachment references — moves to [targetSessionId].
     *
     * - The freshest composer text is flushed into the source row first, so
     *   un-debounced keystrokes cannot be lost by the move.
     * - References keep their hub paths (absolute on the agent machine, the
     *   `resumeAndRetry` precedent) — unlike the web there is no blob to
     *   re-upload into the target session.
     * - The live snapshot is set on the target and the source retired
     *   (`markHandedOff`, the web `completedHandoffs` tombstone) so the
     *   source's exit cannot resurrect its draft or delete carried paths.
     */
    private suspend fun carryComposerDraftsTo(targetSessionId: String) {
        if (targetSessionId == sessionId) return
        val text = composerDraft.value.text
        // The tray is the live truth when it holds chips; an unrestored tray
        // (inactive session) falls back to the stored references so the carry
        // moves what the draft actually holds, not just what is on screen.
        val refs = attachments.draftRefs().ifEmpty {
            runCatching { attachmentDrafts?.load(sessionId) }.getOrNull().orEmpty()
        }
        draftJob?.cancel()
        supersededHandoff = true
        runCatching {
            drafts?.let { store ->
                if (text.isNotBlank()) store.save(sessionId, text)
                store.move(sessionId, targetSessionId)
            }
        }
        runCatching {
            attachmentDrafts?.let { store ->
                if (refs.isNotEmpty()) store.save(sessionId, refs)
                store.move(sessionId, targetSessionId)
            }
        }
        draftSnapshots?.let { snapshots ->
            snapshots.set(targetSessionId, ComposerDraftSnapshot(text = text, attachments = refs))
            snapshots.markHandedOff(sessionId)
        }
    }

    /**
     * Drafts v2 restore + persist observer, started after [loadDetail]
     * (activity decides the restore, the web contract):
     *
     * - Active session: restore stored references as Ready chips (the live
     *   snapshot backs the store). An inactive session restores text only —
     *   references stay stored untouched, like the web's IDB row.
     * - Every settled tray change persists the current references and
     *   refreshes the live snapshot. An empty tray persists only after this
     *   screen observed a Ready chip (skipped restores and untouched trays
     *   must not erase stored references); a handed-off source persists
     *   nothing.
     */
    private suspend fun observeAttachmentDrafts() {
        val store = attachmentDrafts ?: return
        if (currentSessionState().active) {
            val stored = runCatching { store.load(sessionId) }.getOrDefault(emptyList())
            val refs = stored.ifEmpty { draftSnapshots?.get(sessionId)?.attachments.orEmpty() }
            if (refs.isNotEmpty()) attachments.restoreDraftAttachments(refs)
        }
        var lastFingerprint: String? = null
        attachments.items.collect { items ->
            val fingerprint = items.joinToString("|") { "${it.id}:${it.status.name}" }
            if (fingerprint == lastFingerprint) return@collect
            lastFingerprint = fingerprint
            if (items.any { it.status == ComposerAttachmentStatus.Ready }) {
                traySawReadyChip = true
            }
            if (supersededHandoff || !traySawReadyChip) return@collect
            val refs = attachments.draftRefs()
            draftSnapshots?.set(sessionId, ComposerDraftSnapshot(composerDraft.value.text, refs))
            runCatching { store.save(sessionId, refs) }
        }
    }

    private fun pipelineInputs(values: Array<Any?>): PipelineInputs {
        @Suppress("UNCHECKED_CAST")
        return PipelineInputs(
            window = values[0] as MessageWindowState,
            detail = values[1] as Session?,
            summary = values[2] as SessionSummary?,
            machines = values[3] as List<Machine>,
            detailLoadFailed = values[4] as Boolean,
            dshHistoricalForkSuppressed = values[5] as Boolean,
            permissionOverrides = values[6] as Map<String, PermissionRowOverride>,
            cursorChatOnDisk = (values[7] as? CursorChatStoreProbe.Loaded)?.onDisk,
            historyActionPending = values[8] as Boolean,
            headerMetadata = values[9] as SessionHeaderMetadata,
            translateInputByDefault = values[10] as Boolean,
            conciseView = (values[11] as ChatSettings).conciseView,
            toolCardDisplayMode = (values[11] as ChatSettings).toolCardDisplayMode,
            codexExplorationCollapsed = (values[11] as ChatSettings).toolCardsCollapsed,
            locateTarget = values[12] as LocateTarget?,
            machineLabels = values[13] as Map<String, String>,
            pageLoadError = values[14] as ChatPageLoadError?,
            configChangePending = values[15] as Boolean,
        )
    }

    // ------------------------------------------------------------- pipeline --

    private fun initialState() = ChatUiState(
        sessionId = sessionId,
        header = ChatHeaderUi(title = sessionId.take(8), active = false, thinking = false),
        flavor = null,
        basePath = null,
        blocks = emptyList(),
        permissionOverrides = emptyMap(),
        hasMore = false,
        isLoadingOlder = false,
        isSyncingTail = true,
        isInitialLoading = true,
        loadFailed = false,
        warning = null,
        tailRevision = 0,
    )

    private fun findLocationBlock(
        messageId: String,
        normalized: List<NormalizedMessage>,
        blocks: List<VisibleChatBlock>,
    ): String? {
        val ids = buildSet {
            add(messageId)
            if (messageId.startsWith("tool-call:")) add(messageId.removePrefix("tool-call:"))
            // A wire message can render as one or more indexed blocks or a
            // stable stream block whose key is not the database message ID.
            val source = normalized.firstOrNull { it.id == messageId } as? NormalizedMessage.Agent
            source?.content?.forEachIndexed { index, part ->
                add("$messageId:$index")
                val stableId = when (part) {
                    is NormalizedAgentContent.Text -> part.streamId
                    is NormalizedAgentContent.Reasoning -> part.streamId
                    is NormalizedAgentContent.ToolUse -> part.id
                    is NormalizedAgentContent.ToolResult -> part.toolUseId
                    else -> null
                }
                if (!stableId.isNullOrBlank()) add(stableId)
            }
        }
        fun ChatBlock.containsTarget(): Boolean = id in ids ||
            (this is ToolCallBlock && children.any { it.containsTarget() })
        for (block in blocks) {
            when (block) {
                is ChatBlock -> if (block.containsTarget()) return block.stableId
                is ToolGroupBlock -> block.tools.firstOrNull { it.containsTarget() }?.let { return it.stableId }
            }
        }
        return null
    }

    private fun buildUiState(inputs: PipelineInputs): ChatUiState {
        val window = inputs.window

        val normalization = windowNormalization.normalize(window.messages)
        val normalized = normalization.messages
        truncatedMessageIdsByBlockKey = normalization.truncatedMessageIdsByBlockKey

        // P6s: the launcher's `abort-restore` event never reaches the thread
        // (the reducer drops it, as the web's timeline does) — it is read here,
        // off the same normalized messages the web's consumer reads.
        reconcileAbortRestore(normalized)

        val agentState = inputs.detail?.agentState
        val reduced = timelineMemo.reduce(normalization, agentState, window.epoch)
        // Web `useGoalModeTransitionBanner` (GoalModeBanner.tsx): a banner when the session's goal changes under
        // the open conversation. Only while following the live tail: the history window may hold no goal event
        // at all, and coming back to the tail is not the goal being set. Only when a goal event new to this
        // conversation arrived: the tail window trims its oldest messages and is emptied while it resyncs, and a
        // goal that merely fell out of the window was not cleared (the web keeps its goal state over the whole
        // loaded list; the reducer here reads the window). The first look only records where things stand.
        if (window.viewMode == MessageViewMode.Tail) {
            val events = goalEventIds(normalized)
            val fresh = events.any { it !in knownGoalEvents }
            knownGoalEvents.addAll(events)
            val goal = ThreadGoal.from(reduced.latestGoal)
            if (!goalSeen || fresh) {
                goalModeBanner(previousGoal, goalSeen, goal)?.let(goalBannerState::show)
                previousGoal = goal
                goalSeen = true
            }
            knownGoalEvents.retainAll(events.toSet())
        }
        // Derived before projection: the visible blocks below drop tool
        // results and children, but the status derivation needs both.
        val sessionStatus = buildSessionStatusData(
            goal = reduced.latestGoal,
            tasks = inputs.detail?.todos,
            blocks = reduced.blocks,
            messages = normalized,
            backgroundTaskCount = inputs.detail?.backgroundTaskCount,
        )
        // Team state is hub-owned session data, not derived from messages:
        // decode the stored element, hide the panel on any decode failure.
        val teamRoster = inputs.detail?.teamState
            ?.let(::decodeTeamState)
            ?.toTeamRosterModel()
        // Outline entries come from the same reduced tree the transcript
        // renders; user blocks survive projection untouched, so every
        // entry's target block keeps its row and position in the list.
        val outlineItems = buildConversationOutline(reduced.blocks)
        // Locate temporarily reveals concise-hidden blocks. Keep the full tree for status and outline.
        val visibleBlocks = timelineMemo.group(
            reduced = reduced,
            concise = inputs.conciseView && inputs.locateTarget.messageAnchorId == null,
            groupingMode = toolGroupingModeOf(inputs.toolCardDisplayMode),
            hasMore = window.hasMore,
            explorationCollapsed = inputs.codexExplorationCollapsed,
        )
        val resolving = inputs.locateTarget as? LocateTarget.Resolving
        val destination = resolving?.destination
        if (resolving != null && destination is LocateTarget.Destination.Message) {
            val blockId = findLocationBlock(destination.id, normalized, visibleBlocks)
            // The locate result carries the word and its first hit: what the
            // located card paints and scrolls to (web `searchQuery`).
            val search = destination.query?.takeIf { it.isNotBlank() }?.let { word ->
                val text = searchableText(visibleBlocks.firstOrNull { it.stableId == blockId })
                SearchMatchTarget(word, firstSearchMatchOffset(text, word))
            }
            locateProjection.value = LocateProjection(
                resolving.version, window.olderGeneration, window.messagesVersion, window.historyVersion,
                blockId,
                search,
            )
        }
        // Publish inspection/epoch and locate facts even when the timeline itself is unchanged.
        inspection.update(visibleBlocks, window.epoch)

        prunePermissionOverrides(agentState, inputs.permissionOverrides)

        val isEmpty = visibleBlocks.isEmpty()
        // syncGeneration 0 = no tail sync has even begun (the moment between
        // open and syncTail) — still "loading", never a flash of empty state.
        val syncSettled = !window.isSyncingTail && window.syncGeneration > 0
        // The load failed and nothing has been read into the window (web
        // `getMessageWindowLoadStatus`'s `failed` / `retrying` pair). The
        // window's `loadFailed` is what survives the retry that clears
        // `warning`; a failed detail read counts once a sync has at least run,
        // so the moment between open and syncTail stays "loading" rather than
        // blank.
        val coldLoadFailed = window.loadFailed ||
            window.warning != null ||
            (inputs.detailLoadFailed && window.syncGeneration > 0)
        val flavor = inputs.detail?.metadata?.flavor ?: inputs.summary?.metadata?.flavor
        // Composer-strip context readout rides the session-level usage
        // projection; the window falls back to a flavor/model estimate when
        // the usage signal omits one.
        val contextUsage = ContextUsage.indicator(
            usage = reduced.latestUsage,
            sessionModel = inputs.detail?.model,
            flavor = flavor,
        )
        // The same numbers, in full: the figure's tap says the cache read and
        // what is left of the window (web `getContextUsageDetails` over the
        // same `contextWindow ?? getContextBudgetTokens(...)` the label uses).
        val contextDetails = contextUsageDetails(
            usage = reduced.latestUsage,
            sessionModel = inputs.detail?.model,
            flavor = flavor,
        )
        return ChatUiState(
            sessionId = sessionId,
            header = buildHeader(inputs),
            flavor = flavor,
            basePath = inputs.detail?.metadata?.path ?: inputs.summary?.metadata?.path,
            blocks = timelineMemo.transcript(
                visibleBlocks, detailedTerminal = inputs.toolCardDisplayMode == ToolCardDisplayMode.DETAILED,
            ),
            messageAggregates = aggregateResponseGroups(visibleBlocks),
            processSteps = visibleBlocks.filterIsInstance<ToolCallBlock>().filter(::opensToolProcess)
                .associate { it.id to it.children.size },
            permissionOverrides = inputs.permissionOverrides,
            hasMore = window.hasMore,
            hasMoreNewer = window.hasMoreNewer,
            isLoadingOlder = window.isLoadingMore,
            isSyncingTail = window.isSyncingTail,
            // A failed load keeps its notice while the next attempt is out:
            // the skeleton is the first page's alone (web `showSkeleton` is
            // `loadStatus === 'loading'`, and a failed-then-retrying window
            // reads `retrying`).
            isInitialLoading = isEmpty && !syncSettled && !coldLoadFailed,
            loadFailed = isEmpty && syncSettled && coldLoadFailed,
            loadRetrying = isEmpty && window.isSyncingTail && coldLoadFailed,
            // With rows on screen the failure is a card over them (web `messages-load-failed`), and it stands
            // while the retry that follows it is out: `loadFailed` is what survives the attempt clearing the
            // warning.
            tailLoadFailed = !isEmpty && window.loadFailed,
            warning = window.warning,
            // Web `pageLoadError` over the thread: the locate's own exhausted
            // context read is said first — it is the reader's current action —
            // and a history page's failure behind it.
            pageLoadError = buildPageLoadError(inputs),
            tailRevision = window.tailRevision,
            historyVersion = window.historyVersion,
            messagesVersion = window.messagesVersion,
            requiresLatestReset = window.requiresLatestReset,
            inactiveCanResume = buildInactiveCanResume(inputs, normalization.visibleMessageCount),
            inactiveArchived = inputs.detail?.metadata?.lifecycleState == "archived",
            canEndProcess = buildCanEndProcess(inputs, normalization.visibleMessageCount),
            historyGate = buildHistoryGate(inputs, visibleBlocks),
            sessionStatus = sessionStatus,
            teamRoster = teamRoster,
            conversationOutline = outlineItems,
            contextUsage = contextUsage,
            contextDetails = contextDetails,
            shareTurnInfo = buildShareTurnInfo(inputs),
            readThroughRevision = window.readThroughRevision,
            renderedReadState = SessionReadState.merge(inputs.detail?.readState, inputs.summary?.readState),
        )
    }

    /**
     * Web `pageLoadError`'s two sources as one notice. A locate that spent its
     * retry budget is the `context` failure (its Retry is
     * [retryLocateTarget], the jump's own way back); a backward page that
     * failed after the paging ladder is the `older` one. A forward page
     * (`newer`) is registered by the forward pager through
     * [mutablePageLoadError].
     */
    private fun buildPageLoadError(inputs: PipelineInputs): ChatPageLoadError? {
        val failed = inputs.locateTarget as? LocateTarget.Failed
        if (failed != null) {
            return ChatPageLoadError(
                kind = ChatPageLoadError.Kind.CONTEXT,
                targetMessageId = failed.target.messageId,
                locateVersion = failed.version,
            )
        }
        return inputs.pageLoadError
    }

    /**
     * Web `inactiveSessionCanResume(session, messages.length, onDisk)`: with
     * the detail loaded it evaluates exactly like the web; before the detail
     * arrives it stays open (true) — the bar/menu keep today's affordance
     * until the metadata lands, and the hub enforces the real verdict
     * server-side either way.
     */
    private fun buildInactiveCanResume(inputs: PipelineInputs, messageCount: Int): Boolean {
        val detail = inputs.detail ?: return true
        if (detail.active) return true
        return buildCanEndProcess(inputs, messageCount)
    }

    /**
     * Web `canEndProcess` — `inactiveSessionCanResume({ ...session, active:
     * false }, …)`: whether the conversation could be picked up again were its
     * process ended now, whatever the session's state. Only then may a stop
     * end it.
     */
    private fun buildCanEndProcess(inputs: PipelineInputs, messageCount: Int): Boolean {
        val detail = inputs.detail ?: return true
        return inactiveSessionCanResume(
            active = false,
            metadata = detail.metadata,
            userMessageCount = messageCount,
            cursorChatOnDisk = inputs.cursorChatOnDisk,
        )
    }

    /**
     * Session-level fork/rewind availability (web `UserMessage.tsx` /
     * `MessageActions.tsx` gating): capabilities from the session detail,
     * per-message boundary flags from `metadata.conversationHistoryPoints`,
     * and the latest completed boundary computed over the visible blocks.
     * The lock is role × intent ([ChatHistoryGate.permits]): a history RPC in
     * flight or a running turn takes the rows down, except the running codex
     * turn's latest-completed message fork ([ChatHistoryGate.allowForkWhileRunning],
     * web `allowForkWhileRunning`). Unavailable for terminal-controlled
     * sessions, for history-diverged ones, and — outside the DSH-derived view —
     * while a Claude rewind intent is pending (web `isConversationHistoryBlocked`).
     * All-off when the flavor reports no conversation-history capabilities.
     *
     * Inactive sessions: web `allowInactiveFork` keeps an archived codex
     * session forkable off its native id + machine binding alone, both fork
     * modes and no rewind; every other inactive session stays dark.
     *
     * DSH: old wrappers persist no conversation-history capability or points,
     * so the gate is derived live (web `dshFork` lib) — flavor + native dsh id
     * + the same machine online with `dsh-historical-fork-v1`. Historical
     * message fork only (no current fork, no rewind), anchored at invoked user
     * rows with a completed round before them; assistant rows map to the next
     * user row. An archived session keeps the entries while its source runner
     * is online. The Claude rewind intent never touches this view: it is
     * Claude's own re-arm record, and the web's derived DSH gate carries no
     * such condition.
     */
    private fun buildHistoryGate(inputs: PipelineInputs, visibleBlocks: List<VisibleChatBlock>): ChatHistoryGate {
        val detail = inputs.detail ?: return ChatHistoryGate()
        val metadata = detail.metadata ?: return ChatHistoryGate()
        val flavor = metadata.flavor ?: inputs.summary?.metadata?.flavor
        val capabilities = metadata.capabilities?.conversationHistory
        val dshHistorical = !inputs.dshHistoricalForkSuppressed
            && isDshHistoricalForkMachine(detail, inputs.machines)
        val inactiveCodexFork = !dshHistorical && isInactiveCodexForkable(detail, inputs.summary)
        val claudeRewind = metadata.claudeRewindPending()
        val dshPoints = if (dshHistorical) deriveDshHistoryPoints(visibleBlocks) else null
        var forkCurrent = capabilities?.forkCurrent == true
        var forkAtMessage = capabilities?.forkAtMessage == true
        var rewindToMessage = capabilities?.rewindToMessage == true
        var historyPoints = metadata.conversationHistoryPoints ?: emptyMap()
        var assistantForkAnchors: Map<String, String> = emptyMap()
        if (dshHistorical) {
            forkCurrent = false
            rewindToMessage = false
            forkAtMessage = true
            historyPoints = dshPoints ?: emptyMap()
            assistantForkAnchors = resolveAssistantForkAnchors(visibleBlocks, dshPoints)
        } else if (inactiveCodexFork) {
            // Web `SessionChat.tsx` `allowInactiveFork` → the thread's
            // `history` becomes `{ forkCurrent, forkAtMessage }` outright,
            // whatever capabilities the archived session still carries.
            forkCurrent = true
            forkAtMessage = true
            rewindToMessage = false
        }
        if (!forkCurrent && !forkAtMessage && !rewindToMessage) {
            return ChatHistoryGate()
        }
        return ChatHistoryGate(
            forkCurrent = forkCurrent,
            forkAtMessage = forkAtMessage,
            rewindToMessage = rewindToMessage,
            historyPoints = historyPoints,
            latestBoundaryKey = findLatestCompletedBoundaryKey(
                blocks = visibleBlocks,
                isRunning = detail.thinking,
                activeTurnStartedAt = detail.activeTurnStartedAt,
            ),
            dshHistorical = dshHistorical,
            assistantForkAnchors = assistantForkAnchors,
            available = (detail.active || dshHistorical || inactiveCodexFork)
                && !terminalControlled(detail)
                && metadata.conversationHistoryDiverged != true
                && (dshHistorical || !claudeRewind),
            actionPending = inputs.historyActionPending,
            running = detail.thinking,
            // Web `UserMessage.tsx`: `showHistoricalFork && flavor === 'codex'`.
            allowForkWhileRunning = detail.thinking && flavor == "codex",
        )
    }

    /**
     * Web `SessionChat.tsx` `allowInactiveFork`: an inactive codex session is
     * forkable when it still has a native session id and a machine binding —
     * `sessionInactive && flavor === 'codex' && codexSessionId && machineId`.
     * The very evidence the list row forks an archived session off
     * (`SessionSummary.listForkMode` → [SessionListForkMode.Archived] read off
     * `metadata.agentSessionId`, which projects the codex native id), so the
     * list and the chat never disagree about the same row.
     */
    private fun isInactiveCodexForkable(detail: Session, summary: SessionSummary?): Boolean {
        val metadata = detail.metadata ?: return false
        if (detail.active) return false
        val flavor = metadata.flavor ?: summary?.metadata?.flavor
        if (flavor != "codex") return false
        val agentSessionId = metadata.codexSessionId?.trim()?.takeIf { it.isNotEmpty() }
            ?: summary?.metadata?.agentSessionId?.trim()?.takeIf { it.isNotEmpty() }
        return agentSessionId != null && !metadata.machineId.isNullOrBlank()
    }

    /** A settled request (gone from `agentState.requests`) drops its override. */
    private fun prunePermissionOverrides(
        agentState: AgentState?,
        overrides: Map<String, PermissionRowOverride>,
    ) {
        if (overrides.isEmpty()) return
        // A missing agentState means the detail is (re)loading, not that the
        // requests settled — never prune on absence of evidence.
        if (agentState == null) return
        val pendingIds = agentState.requests?.keys ?: emptySet()
        val stale = overrides.keys.filter { it !in pendingIds }
        if (stale.isEmpty()) return
        permissionOverrides.update { current -> current - stale.toSet() }
    }

    private fun buildHeader(inputs: PipelineInputs): ChatHeaderUi {
        val detail = inputs.detail
        val summary = inputs.summary

        // Detail first — the fresher source once loaded (this pipe patches it
        // live); a detail without usable metadata falls through to the list
        // summary, then to the id prefix (`getSessionTitle` cascade).
        val title = detail?.let(::detailTitle)
            ?: summary?.let(SessionListViewModel::sessionTitle)
            ?: sessionId.take(8)

        val flavor = detail?.metadata?.flavor ?: summary?.metadata?.flavor
        // The second line is the web's phone header (`SessionHeader.tsx`): the
        // agent, then the one item that comes first in its order among those
        // switched on and known (`selectMobileSessionHeaderSecondary`).
        val prefs = inputs.headerMetadata
        val worktree = detail?.metadata?.worktree ?: summary?.metadata?.worktree
        // Every item switched on and known, in the web's order: the narrow
        // header takes the first (P6s keeps the list for a wide one).
        val secondaryAll = selectHeaderSecondaryRow(
            listOfNotNull(
                HeaderSecondary(
                    HeaderSecondary.Kind.PROJECT,
                    value = SessionListViewModel.projectLabel(
                        detail?.metadata?.worktree?.basePath ?: detail?.metadata?.path
                            ?: summary?.metadata?.worktree?.basePath ?: summary?.metadata?.path,
                    ),
                )
                    .takeIf { prefs.project },
                HeaderSecondary(HeaderSecondary.Kind.MACHINE, value = machineDisplayName(inputs)).takeIf { prefs.machine },
                HeaderSecondary(
                    HeaderSecondary.Kind.LAST_ACTIVE,
                    at = positiveTimestamp(detail?.activeAt ?: detail?.updatedAt ?: detail?.createdAt)
                        ?: positiveTimestamp(summary?.activeAt ?: summary?.updatedAt),
                ).takeIf { prefs.lastActive },
                HeaderSecondary(HeaderSecondary.Kind.MODEL, value = sessionModelLabel(detail?.model ?: summary?.model))
                    .takeIf { prefs.model },
                HeaderSecondary(
                    HeaderSecondary.Kind.REASONING,
                    value = headerReasoningEffort(
                        flavor,
                        detail?.modelReasoningEffort ?: summary?.modelReasoningEffort,
                        detail?.effort ?: summary?.effort,
                    ),
                ).takeIf { prefs.reasoning },
                HeaderSecondary(HeaderSecondary.Kind.FAST_MODE, value = "fast").takeIf {
                    prefs.fastMode && flavor == "codex" &&
                        SessionConfigSections.isFastServiceTier(detail?.serviceTier)
                },
                HeaderSecondary(
                    HeaderSecondary.Kind.CREATED_AT,
                    at = positiveTimestamp(detail?.createdAt ?: summary?.createdAt),
                ).takeIf { prefs.createdAt },
                HeaderSecondary(
                    HeaderSecondary.Kind.UPDATED_AT,
                    at = positiveTimestamp(detail?.updatedAt ?: summary?.updatedAt),
                ).takeIf { prefs.updatedAt },
                HeaderSecondary(HeaderSecondary.Kind.WORKTREE, value = worktree?.branch?.trim()?.takeIf { it.isNotEmpty() })
                    .takeIf { prefs.worktree },
            ),
        )
        val secondary = secondaryAll.firstOrNull()
        // The line above the composer reads the live agent state; the list
        // summary's projection stands in until the detail carries one.
        val agentState = detail?.agentState
        return ChatHeaderUi(
            title = title,
            agentLabel = flavor?.trim()?.takeIf { it.isNotEmpty() && prefs.agent },
            secondary = secondary,
            secondaryAll = secondaryAll,
            showLabels = prefs.showLabels,
            flavor = flavor,
            name = detail?.metadata?.name ?: summary?.metadata?.name,
            hasWorkspacePath = ((detail?.metadata?.path ?: summary?.metadata?.path) ?: "").isNotBlank(),
            titleLocked = (detail?.metadata?.titleLocked ?: summary?.metadata?.titleLocked) == true,
            active = detail?.active ?: summary?.active ?: false,
            thinking = detail?.thinking ?: summary?.thinking ?: false,
            pendingRequestsCount = agentState?.requests?.size ?: summary?.pendingRequestsCount ?: 0,
            pendingRequestKinds = agentState?.let(SummaryPatching::computePendingRequestKinds)
                ?: summary?.pendingRequestKinds ?: emptyList(),
            pendingTargets = pendingRequestTargets(agentState?.requests),
            asyncQuestions = asyncQuestions(agentState?.requests),
            backgroundTaskCount = detail?.backgroundTaskCount ?: summary?.backgroundTaskCount ?: 0,
            terminalSupported = detail?.metadata?.capabilities?.terminal ?: true,
            agentPty = detail?.metadata?.startingMode == "pty",
            translateInput = effectiveTranslateInput(detail?.metadata?.translateInput, inputs.translateInputByDefault),
            hasConversationBranch = detail?.metadata?.conversationBranch != null,
            branchSource = detail?.metadata?.conversationBranch,
            externalRefs = detail?.metadata?.externalRefs ?: summary?.metadata?.externalRefs ?: emptyList(),
            canSyncCodex = !(detail?.active ?: summary?.active ?: false) &&
                !detail?.metadata?.codexSessionId.isNullOrBlank(),
            canSyncPi = !(detail?.active ?: summary?.active ?: false) &&
                !detail?.metadata?.piSessionId.isNullOrBlank(),
            machineId = detail?.metadata?.machineId ?: summary?.metadata?.machineId,
            canArchive = (detail?.active ?: summary?.active ?: false) ||
                isLiveLifecycleState(detail?.metadata?.lifecycleState ?: summary?.metadata?.lifecycleState),
            modelChangePending = inputs.configChangePending,
        )
    }

    /** Detail title cascade; null when the metadata carries nothing usable. */
    private fun detailTitle(detail: Session): String? {
        val metadata = detail.metadata ?: return null
        metadata.name?.takeIf { it.isNotEmpty() }?.let { return it }
        metadata.summary?.text?.takeIf { it.isNotEmpty() }?.let { return it }
        // Web `getSessionTitle`: the hub's title from the session's first prompt
        // sits between the agent's own summary and the path's tail — the chat
        // header and the share card both read the cascade from here.
        metadata.promptTitle?.takeIf { it.isNotEmpty() }?.let { return it }
        return metadata.path.split('/').lastOrNull { it.isNotEmpty() }
    }

    /** Display name of the machine a session runs on; null when unknown. */
    private fun machineDisplayName(inputs: PipelineInputs): String? {
        val detail = inputs.detail
        val summary = inputs.summary
        val machineId = detail?.metadata?.machineId ?: summary?.metadata?.machineId
        // The live row wins; a machine that went offline keeps its cached name
        // (web `useMachineLabels`) rather than the 8-character id prefix.
        val names = mergeMachineLabels(inputs.machines, inputs.machineLabels)
        return machineId?.let { id -> names[id] ?: id.take(8) }
    }

    /**
     * Session facts for the shared-turn card header. The title cascade
     * matches the top bar; every other fact may be absent and simply drops
     * out of the card caption.
     */
    private fun buildShareTurnInfo(inputs: PipelineInputs): ShareTurnSessionInfo {
        val detail = inputs.detail
        val summary = inputs.summary
        return ShareTurnSessionInfo(
            title = detail?.let(::detailTitle)
                ?: summary?.let(SessionListViewModel::sessionTitle)
                ?: sessionId.take(8),
            flavor = detail?.metadata?.flavor ?: summary?.metadata?.flavor,
            // P6t: the project fact the caption shows right after the agent.
            // Its switch is the header metadata preference (Display settings),
            // on by default — off leaves the value out of the card.
            project = if (inputs.headerMetadata.project) {
                SessionListViewModel.projectLabel(
                    detail?.metadata?.worktree?.basePath ?: detail?.metadata?.path
                        ?: summary?.metadata?.worktree?.basePath ?: summary?.metadata?.path,
                )
            } else {
                null
            },
            machineLabel = machineDisplayName(inputs),
            lastActiveAtMs = positiveTimestamp(
                detail?.activeAt ?: detail?.updatedAt ?: detail?.createdAt,
            ) ?: positiveTimestamp(summary?.activeAt ?: summary?.updatedAt),
            modelId = detail?.model ?: summary?.model,
            modelReasoningEffort = detail?.modelReasoningEffort ?: summary?.modelReasoningEffort,
            effort = detail?.effort ?: summary?.effort,
            serviceTier = detail?.serviceTier,
            createdAtMs = positiveTimestamp(detail?.createdAt),
            updatedAtMs = positiveTimestamp(detail?.updatedAt),
            worktreeBranch = (detail?.metadata?.worktree ?: summary?.metadata?.worktree)
                ?.let { it.name.ifBlank { it.branch } },
        )
    }

    private fun positiveTimestamp(value: Long?): Long? = value?.takeIf { it > 0 }

    private companion object {
        /** Web `refetchInterval` of the Copilot / Kimi reasoning-effort queries: every 5 s until the CLI answers `success`. */
        const val REASONING_OPTIONS_POLL_MS = 5_000L
        /** Web-equivalent render batching for the pipeline (the "sample(100ms)"). */
        const val PIPELINE_INTERVAL_MS: Long = 100

        /** Three automatic retries after the first context attempt (web HappyThread). */
        val CONTEXT_RETRY_DELAYS_MS = listOf(250L, 500L, 1_000L)

        /**
         * How long a search target may hold the window before the lock is
         * dropped on its own (web has no such cap: its lock lives on the
         * screen's effect). Covers the context load's whole ladder plus a slow
         * request; a lock that outlives it would only leave the visit's tail
         * frozen behind a jump that never settled.
         */
        const val LOCATE_TARGET_LOCK_TIMEOUT_MS = 20_000L

        /** Web `RPC_TARGET_MISSING_ERROR_CODE`: nobody is registered to take the request that way. */
        const val RPC_TARGET_MISSING = "rpc_target_missing"

        /** What the web writes of a Codex listing that failed without a word (`useCodexModels`). */
        const val CODEX_MODELS_FAILED = "Failed to load Codex models"

        /** Web `useCodexModels`'s `staleTime`: a listing younger than this is not asked for again. */
        const val CODEX_MODELS_STALE_MS: Long = 30_000

        /**
         * Web passes `limit=500` — the single-session answer cap. There is no
         * search cursor: `total` past this only shows as "N+", never pages.
         */
        const val IN_SESSION_MATCH_LIMIT: Int = 500

        /**
         * How long a message typed behind another waits for the agent to take that other one before
         * it is posted anyway (web `SEND_ORDERING_GRACE_MS`): it does not wait for ever — with the
         * agent busy on an earlier turn the first may not be taken for minutes, and a message that
         * exists only on this device is one closed screen from gone.
         */
        const val SEND_ORDERING_GRACE_MS: Long = 2_000

        /**
         * How long a request may be out with no answer before its row says it was not sent,
         * cancels the stalled HTTP call to unblock the queue, and offers Retry (web `SEND_WATCHDOG_MS`).
         */
        const val SEND_WATCHDOG_MS: Long = 10_000

        /** How long an edit of a send on its wire waits for the hub's word before its copy is kept as not sent (web `EDIT_CONFIRM_WAIT_MS`). */
        const val EDIT_CONFIRM_WAIT_MS: Long = 8_000

        /**
         * How long after its request left this device a send is sent again on recovery without
         * asking more of the user (web `SEND_REPLAY_MAX_AGE_MS`): as long as the hub remembers
         * a cancel, so that one made by then is still the hub's to tell of. Older than that, it
         * comes back as a failed row, for the user to retry by hand.
         */
        const val SEND_REPLAY_MAX_AGE_MS: Long = 10 * 60_000

        const val DRAFT_SAVE_DEBOUNCE_MS: Long = 300

        /** Cold-open auto-retry exponential backoff ladder: 2s / 4s / 8s / 16s / 30s (OPT-27). */
        val DEFAULT_COLD_OPEN_RETRY_DELAYS_MS: List<Long> = listOf(
            2_000L,
            4_000L,
            8_000L,
            16_000L,
            30_000L,
        )

        /**
         * How often the REST fallback looks for a new tail while the streams are down (web
         * `SESSION_TAIL_BUSY_TICK_MS`): on this beat, and polled within it only for a session that is
         * thinking — an idle one waits out [FALLBACK_IDLE_MIN_GAP_MS] (web `SESSION_TAIL_IDLE_MIN_GAP_MS`).
         */
        const val FALLBACK_POLL_TICK_MS: Long = 10_000

        /** The shortest gap between two fallback polls for a session that is not thinking (web `SESSION_TAIL_IDLE_MIN_GAP_MS`). */
        const val FALLBACK_IDLE_MIN_GAP_MS: Long = 30_000

        /**
         * A failed tail sync's own backoff (web `TAIL_SYNC_RETRY_BASE_MS` doubling to `TAIL_SYNC_RETRY_MAX_MS`):
         * 2 s / 4 s / 8 s / 16 s / 30 s, the last step repeating.
         */
        val DEFAULT_TAIL_SYNC_RETRY_DELAYS_MS: List<Long> = listOf(
            2_000L,
            4_000L,
            8_000L,
            16_000L,
            30_000L,
        )

        fun Exception.isSessionInactive(): Boolean =
            this is ApiError && status == 409 && code == "session_inactive"

        /**
         * Codex-style approval UX (`PermissionFooter.isCodexSession`): codex
         * family or cursor flavor, or a codex-dialect tool name.
         */
        fun isCodexPermissionUx(flavor: String?, toolName: String?): Boolean =
            Flavors.isCodexFamily(flavor) ||
                flavor == "cursor" ||
                toolName?.let { name ->
                    name.startsWith("Codex") || name.startsWith("Gemini") ||
                        name.startsWith("OpenCode") || name.startsWith("Copilot") ||
                        name.startsWith("Cursor")
                } == true
    }
}
