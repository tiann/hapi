package app.hapi.companion.feature.chat

import androidx.annotation.MainThread
import app.hapi.companion.feature.chat.attachments.ComposerAttachments
import app.hapi.companion.feature.chat.attachments.PrepareResult
import app.hapi.companion.feature.chat.attachments.ScratchlistPromoter
import app.hapi.companion.feature.chat.attachments.chatUploadBase64
import app.hapi.companion.feature.chat.composer.appendSharedText
import app.hapi.companion.feature.share.PendingShare
import app.hapi.companion.feature.share.SharedFile
import app.hapi.companion.feature.share.SharedFileStatus
import app.hapi.companion.feature.chat.blocks.planProposalMarkdown
import app.hapi.companion.feature.chat.composer.ChatDrafts
import app.hapi.companion.feature.chat.composer.MentionSuggestion
import app.hapi.companion.feature.chat.composer.Mentions
import app.hapi.companion.feature.chat.composer.PendingSchedule
import app.hapi.companion.feature.chat.composer.RecentSkills
import app.hapi.companion.feature.chat.composer.ScheduleSend
import app.hapi.companion.feature.chat.composer.SkillSuggestion
import app.hapi.companion.feature.chat.composer.SkillSuggestions
import app.hapi.companion.feature.chat.composer.SlashCommands
import app.hapi.companion.feature.chat.composer.appendTranscript
import app.hapi.companion.feature.chat.composer.skillNameKey
import app.hapi.companion.feature.chat.share.ShareTurnSessionInfo
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AggregatedAssistantMeta
import app.hapi.companion.feature.home.GlobalConnectionNotice
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.feature.sessions.CursorReopenGate
import app.hapi.companion.feature.sessions.formatReopenError
import app.hapi.companion.feature.newsession.CursorModels
import app.hapi.companion.feature.sessions.inactiveSessionCanResume
import app.hapi.companion.feature.sessions.isCursorChatStoreProbeApplicable
import app.hapi.companion.feature.sessions.resolveCursorReopenGate
import app.hapi.data.api.ApiError
import app.hapi.data.api.ChatSessionApi
import app.hapi.data.sse.ConnectionState
import app.hapi.data.sse.EngineEvent
import app.hapi.data.sse.OutageNotice
import app.hapi.data.sse.SseEngine
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.sse.SyncEventRouter
import app.hapi.data.sse.SyncTargets
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.MessageWindowStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.data.store.ScratchlistCreateResult
import app.hapi.data.store.ScratchlistUploadResult
import app.hapi.data.store.SessionDetailStore
import app.hapi.data.store.SessionScratchlist
import app.hapi.protocol.catalog.CatalogOption
import app.hapi.protocol.catalog.CursorModelCatalog
import app.hapi.protocol.catalog.CursorModelGroup
import app.hapi.protocol.catalog.Flavors
import app.hapi.protocol.catalog.ModelCatalog
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.ConversationOutlineItem
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.SessionStatusData
import app.hapi.protocol.chat.TeamRosterModel
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupingOptions
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.aggregateResponseGroups
import app.hapi.protocol.chat.buildConversationOutline
import app.hapi.protocol.chat.buildVisibleChatBlocks
import app.hapi.protocol.chat.buildSessionStatusData
import app.hapi.protocol.chat.findLatestCompletedBoundaryKey
import app.hapi.protocol.chat.getInputStringAny
import app.hapi.protocol.chat.normalizeDecryptedMessage
import app.hapi.protocol.chat.reduceChatBlocks
import app.hapi.protocol.chat.toTeamRosterModel
import app.hapi.protocol.window.LiveText
import app.hapi.protocol.window.LiveTextStream
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.MessageWindowState
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.window.OlderLoadOutcome
import app.hapi.protocol.window.WindowMessage
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.window.completedLiveStreamIds
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.AttachmentMetadata
import app.hapi.protocol.wire.CodexModelSummary
import app.hapi.protocol.wire.GrokReasoningEffortOption
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.OpencodeReasoningEffortOption
import app.hapi.protocol.wire.PiModelSummary
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionReadState
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SlashCommand
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.ScratchlistAttachment
import app.hapi.protocol.wire.ScratchlistEntry
import app.hapi.protocol.wire.arrayOrNull
import app.hapi.protocol.wire.decodeTeamState
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import java.io.IOException
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Chat top-bar model: title cascade + status + meta line. */
data class ChatHeaderUi(
    val title: String,
    /** "Flavor · machine · worktree/path" meta line; null when nothing known. */
    val subtitle: String?,
    /** Raw `metadata.flavor` — drives the brand icon next to the meta line. */
    val flavor: String? = null,
    /** Raw custom `metadata.name` (rename-dialog prefill; the title cascade may show more). */
    val name: String? = null,
    val active: Boolean,
    val thinking: Boolean,
    /** Hub-owned `metadata.translateInput` from the detail (the list summary does not carry it). */
    val translateInput: Boolean = false,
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
)

/** Optimistic-permission UI state layered over the reduced blocks (M3b). */
enum class PermissionRowOverride {
    /** Decision POSTed; waiting for the agentState patch to settle it. */
    Resolving,

    /** The hub said the request is no longer pending (404/409) — benign. */
    AlreadyHandled,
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
    /** Text the agent is still writing, shown after [blocks]. Not part of the stored conversation. */
    val liveBlocks: List<VisibleChatBlock> = emptyList(),
    /** Block id → id of the live text whose transcript row it took over. */
    val liveRowIds: Map<String, String> = emptyMap(),
    /** Per-request optimistic permission state, keyed by request id. */
    val permissionOverrides: Map<String, PermissionRowOverride>,
    val hasMore: Boolean,
    val isLoadingOlder: Boolean,
    val isSyncingTail: Boolean,
    /** First sync still running and nothing (snapshot included) to show yet. */
    val isInitialLoading: Boolean,
    /** Initial load produced nothing and the last attempt failed → error state. */
    val loadFailed: Boolean,
    /** Tail sync warning — the connection/staleness banner. */
    val warning: String?,
    /** Bumps on tail-side content changes. */
    val tailRevision: Long,
    val historyVersion: Long = 0,
    val messagesVersion: Long = 0,
    val requiresLatestReset: Boolean = false,
    val processSteps: Map<String, Int> = emptyMap(),
    val readThroughRevision: Long? = null,
    val renderedReadState: SessionReadState? = null,
    /** Summed usage metadata per response group, keyed by first-block id. */
    val messageAggregates: Map<String, AggregatedAssistantMeta> = emptyMap(),
    /** Context-remaining readout for the composer strip; null until usage arrives. */
    val contextUsage: ContextUsageIndicator? = null,
    /** Session facts cited by the shared-turn card header. */
    val shareTurnInfo: ShareTurnSessionInfo? = null,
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
)

/** Composer bar state (M3a). */
data class ComposerUiState(
    val text: String,
    /** A send (or its inactive-session resume) is in flight — spinner on the send button. */
    val isSending: Boolean,
    /** A turn is active: long-press send offers Steer; an empty draft shows Stop. */
    val canSteer: Boolean,
    /** Local focus intent; does not replace or send the draft. */
    val focusRequest: Long = 0,
    val isImportingShare: Boolean = false,
    /**
     * Where the caret rests after a VM-driven text change (mention insert,
     * draft prefill, send-clear) — consumed by the composer when it adopts
     * external text. `-1` ⇒ the text tail; tracks the live caret otherwise.
     */
    val caretPosition: Int = -1,
    /** A suggestion can move the caret even when the completed text is unchanged. */
    val adoptCaret: Boolean = false,
    /**
     * The raw scratchlist mode (web `scratchlistMode`) — what the composer
     * toggle shows and flips (`aria-pressed` there). Differs from
     * [routesToScratchlist] only while a scheduled send is pending: the mode
     * stays on, Send delivers.
     */
    val scratchlistMode: Boolean = false,
    /**
     * Scratchlist routing: Send parks the draft instead of delivering (amber
     * send button, web `shouldRouteToScratchlist`) — the mode minus a
     * pending schedule.
     */
    val routesToScratchlist: Boolean = false,
    /**
     * A promote-to-composer fetch is rehydrating attachments into the tray:
     * the text is already live but no chips exist yet — submission waits so
     * the text can never go out without its attachments.
     */
    val isRestoringAttachments: Boolean = false,
)

data class ShareImportFailure(val fileId: String, val status: SharedFileStatus)

/**
 * Web `shouldRouteToScratchlist` (`HappyComposer.tsx` park interception):
 * while the composer sits in scratchlist mode, Send parks the draft instead
 * of delivering — unless a scheduled send is pending, which keeps the real
 * send contract.
 */
fun scratchlistSendRouting(scratchlistMode: Boolean, schedulePending: Boolean): Boolean =
    scratchlistMode && !schedulePending

/** One row of the queued-messages bar (uninvoked sends). */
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
    /** Steer offered: turn active, not future-scheduled, actionable. */
    val canSteer: Boolean,
    /** Native delivery outcome is unknown; show explicit retry instead of normal Steer. */
    val indeterminate: Boolean = false,
)

/** Session config sheet model (M3b switching; slice C adds the breadth sections). */
data class SessionConfigUi(
    val flavor: String?,
    val active: Boolean,
    /** Terminal-controlled sessions reject config posts with 409. */
    val controlledByUser: Boolean,
    /** Raw wire mode; may be outside [permissionModes] (render verbatim). */
    val permissionMode: String?,
    /** Catalog modes for this flavor; empty → hide the section (pi). */
    val permissionModes: List<PermissionMode>,
    val model: String?,
    /** null → hide the model section (flavor without a known catalog). */
    val modelOptions: List<CatalogOption>?,
    /** True while the codex/cursor model catalog loads (sheet shows a spinner row). */
    val modelOptionsLoading: Boolean,
    /** Cursor base → variant rows; rendered instead of [modelOptions]. */
    val cursorModelGroups: List<CursorModelGroup>? = null,
    /**
     * Claude `effort`, codex/opencode `modelReasoningEffort`, grok/pi `effort`,
     * whichever applies.
     */
    val effort: String?,
    /** null → hide the effort section. */
    val effortOptions: List<CatalogOption>?,
    /**
     * Codex service tier (Fast mode) — the EFFECTIVE tier: an explicit
     * session override, else the active catalog model's `defaultServiceTier`
     * (web `getEffectiveCodexServiceTier`). Renders Standard when neither
     * names a tier.
     */
    val serviceTier: String? = null,
    /** Fast mode section gate: the active codex model advertises a fast tier. */
    val fastModeAvailable: Boolean = false,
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
sealed interface ChatNotice {
    data object DraftParked : ChatNotice
    data object ScratchlistFull : ChatNotice
    data object ScratchlistParkFailed : ChatNotice

    /** Promote-to-queue could not stage the entry's attachments (fetch/upload). */
    data object ScratchlistPromoteStagingFailed : ChatNotice
    /** Promote-to-composer rehydrated only part of the entry's attachments. */
    data object ScratchlistRehydratePartial : ChatNotice
    data object AttachmentsUploading : ChatNotice

    /** A promote-to-composer fetch is still loading the entry's attachments — Send waits. */
    data object PromotedAttachmentsLoading : ChatNotice
    data object ResumeFailed : ChatNotice
    data object QueuedEditKeptDraft : ChatNotice
    data object QueuedEditScheduleDropped : ChatNotice
    data object ScheduleAttachmentConflict : ChatNotice
    data object QueuedAlreadyDelivered : ChatNotice
    data object PermissionAlreadyHandled : ChatNotice

    /** `DELETE` answered 409 — the session is still active (archive first). */
    data object DeleteConflictActive : ChatNotice

    data class AbortFailed(val detail: String?) : ChatNotice
    data class ModelErrorFailed(val detail: String?) : ChatNotice
    data class RenameFailed(val detail: String?) : ChatNotice
    data class DeleteFailed(val detail: String?) : ChatNotice
    data class ReopenFailed(val detail: String?) : ChatNotice
    data class CancelQueuedFailed(val detail: String?) : ChatNotice
    data class SteerFailed(val detail: String?) : ChatNotice
    data class PermissionRequestFailed(val detail: String?) : ChatNotice
    data class ModelsLoadFailed(val detail: String?) : ChatNotice
    data class ReadStateFailed(val detail: String?) : ChatNotice
    data class ConfigUpdateFailed(val detail: String?) : ChatNotice
    data class TranslateInputFailed(val detail: String?) : ChatNotice
    data class ForkFailed(val detail: String?) : ChatNotice
    data class RewindFailed(val detail: String?) : ChatNotice

    /** Rewind 500 `hydrateFailed` — the session's history diverged; outcome unknown. */
    data object RewindDiverged : ChatNotice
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

/** Dialog-state projection for the history actions (confirm/fallback dialogs). */
data class ConversationHistoryUi(
    val dialog: PendingHistoryAction? = null,
    val opPending: Boolean = false,
    /**
     * Non-null while the rewind "fork here" fallback dialog is open — the
     * 409 `ambiguous_native_boundary_fork_safe` boundary local id.
     */
    val rewindFallbackLocalId: String? = null,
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
 *   ([loadModelOptions]) — codex models+efforts+fast mode, opencode/grok
 *   dynamic efforts, pi thinking levels, cursor two-level model/variant
 *   groups (session + machine catalogs merged). OpenCode efforts are keyed by
 *   model (invalidated on a session-model change); the codex sheet shows the
 *   effective service tier (override, else catalog default).
 *
 * B-M3f adds:
 * - **Attachments** ([attachments], a [ComposerAttachments] tray): picks are
 *   prepared by the screen (ContentResolver read + image downscale) and
 *   uploaded immediately; [sendMessage] refuses while any chip is unsettled,
 *   then rides the Ready set as `SendMessageRequest.attachments` — the
 *   optimistic row carries them so the user bubble shows thumbnails at once,
 *   and [retryFailedMessage] re-extracts them from the row's wire content.
 *   Attachments are NOT part of drafts (v1 simplification vs the web's
 *   IndexedDB attachment drafts): leaving the chat for good
 *   ([discardAttachments], holder `onCleared`) drops un-sent chips after a
 *   best-effort hub delete.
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
    syncTargets: SyncTargets,
    private val scope: CoroutineScope,
    private val drafts: ChatDrafts? = null,
    /** null ⇒ scratchlist UI hidden (badge, park) — tests/previews without a store. */
    private val scratchlist: SessionScratchlist? = null,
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
    private val pipelineDispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val pipelineIntervalMs: Long = PIPELINE_INTERVAL_MS,
    private val draftSaveDebounceMs: Long = DRAFT_SAVE_DEBOUNCE_MS,
    private val now: () -> Long = System::currentTimeMillis,
    /** Web `makeClientSideId('local')` twin; injectable for deterministic tests. */
    private val localIdGenerator: () -> String = { "local-${UUID.randomUUID()}" },
    /** Serialized UI event loop; JVM tests inject their UI dispatcher. */
    uiDispatcher: CoroutineDispatcher = Dispatchers.Main,
    /** Process foreground state; cold-open auto-retry pauses while backgrounded. */
    private val lifecycleForeground: StateFlow<Boolean> = MutableStateFlow(true),
    /** Global connection banner state (Offline / Reconnecting / Syncing) for chat chrome. */
    val globalConnectionNotice: StateFlow<GlobalConnectionNotice?> = MutableStateFlow(null),
    /** Exponential backoff ladder for cold-open load failure retries. */
    private val coldOpenRetryDelaysMs: List<Long> = DEFAULT_COLD_OPEN_RETRY_DELAYS_MS,
) {
    // The holder's scope is a Default worker scope, NOT the coordinator's
    // executor. Share its lifetime, but serialize all history/lifecycle state
    // with Compose callbacks. Use queued Main (not Main.immediate), so a
    // synchronous completion cannot clear a job before its handle is assigned.
    private val uiScope = CoroutineScope(scope.coroutineContext + uiDispatcher)
    private val workerContext = scope.coroutineContext.minusKey(Job)
    private val router = SyncEventRouter(syncTargets)
    private val subscriptionKey = SseSubscriptionKey.Session(sessionId)

    private val windowStore = MutableStateFlow<MessageWindowStore?>(null)
    private val detailLoadFailed = MutableStateFlow(false)

    private var sseJob: Job? = null
    private var initJob: Job? = null
    private var olderJob: Job? = null
    private var jumpJob: Job? = null
    private var coldRetryObserver: Job? = null
    private var coldRetryJob: Job? = null
    private var coldRetryAttempt: Int = 0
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
    /** Pages the outline sheet still wants; unlike [historyDemand], spent by one applied page. */
    private var outlinePageBudget = 0
    private var readerFollowsTail = true
    private var transcriptVisible = true
    internal val inspection = ChatInspectionState()
    private val transcriptProjection = TranscriptProjection()
    val reconnecting: StateFlow<Boolean> = sseEngine.reconnecting(subscriptionKey)
        .stateIn(scope, SharingStarted.Eagerly, false)

    /** Session-pipe outage attribution (disconnect reason + optional HTTP code). */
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
    private var cursorMachineProbeJob: Job? = null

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
     * Whether the machine this session was recorded on is currently online:
     * null while no machine id is known (nothing to await a transition for),
     * otherwise presence-and-active in the machine list (`machine-updated`
     * SSE keeps it live). The hub answers the probe 503 `no_machine_online`
     * while the machine is stopped, so a failed probe usually just means
     * "machine stopped" — the stopped→live transition is the moment a
     * definitive `onDisk` verdict first becomes obtainable (#1084).
     */
    private fun cursorProbeMachineOnline() = combine(
        sessionStore.sessionDetail(sessionId),
        summaryFlow(),
        machineStore.machines,
    ) { detail, summary, machines ->
        val machineId = detail?.metadata?.machineId ?: summary?.metadata?.machineId
        when (machineId) {
            null -> null
            else -> machines.any { it.id == machineId && it.active }
        }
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
            outlinePageBudget = 0
            cancelHistory()
        }
    }

    /** The UI calls only after laying out the observed tail in a resumed screen. */
    @MainThread
    internal fun markDisplayed(revision: Long?, serverState: SessionReadState?) {
        val rendered = uiState.value
        if (!started || !transcriptVisible || !readerFollowsTail || revision == null ||
            rendered.isSyncingTail || rendered.isInitialLoading || rendered.loadFailed ||
            rendered.warning != null || rendered.requiresLatestReset) return
        scope.launch {
            try { lastSeenStore.markSeen(sessionId, revision, serverState) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) { _events.tryEmit(ChatEvent.Notice(ChatNotice.ReadStateFailed(error.message))) }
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

    // ------------------------------------------------------------ M3 state --

    /** Composer text + live caret, updated atomically (mirrors the composer's TextFieldValue). */
    private data class ComposerDraft(
        val text: String = "",
        val selectionStart: Int = 0,
        val selectionEnd: Int = 0,
        val adoptCaret: Boolean = false,
        val skillOpening: Long = 0,
        val skillSuggestionsDismissed: Boolean = false,
    ) {
        val skillToken = if (skillSuggestionsDismissed) null else SkillSuggestions.token(text, selectionStart, selectionEnd)
    }

    private val composerDraft = MutableStateFlow(ComposerDraft())

    private fun updateComposerDraft(next: ComposerDraft) {
        composerDraft.update { previous ->
            // Preserve close/reopen transitions even when collectors only see the latest draft.
            val entered = previous.skillToken == null && next.skillToken != null
            next.copy(skillOpening = previous.skillOpening + if (entered) 1 else 0)
        }
    }
    private val sendInFlight = MutableStateFlow(false)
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
    private val queuedOpPending = MutableStateFlow(false)
    private val permissionOverrides = MutableStateFlow<Map<String, PermissionRowOverride>>(emptyMap())
    private val configOpPending = MutableStateFlow(false)
    private val composerFocusRequest = MutableStateFlow(0L)
    private data class CodexPlanOperations(
        val pendingPlanId: String? = null,
        val implementedPlanIds: Set<String> = emptySet(),
        val continuedPlanIds: Set<String> = emptySet(),
        val errors: Map<String, CodexPlanFailure> = emptyMap(),
    )
    private val codexPlanOperations = MutableStateFlow(CodexPlanOperations())

    /**
     * Per-flavor dynamic catalogs behind the config sheet (slice C). One
     * fetch per sheet open: [loadModelOptions] routes on the session flavor,
     * fills the fields that flavor needs, and leaves [loadedFlavor] null on
     * failure so the next open retries. OpenCode efforts are additionally
     * keyed by the session selection they were fetched for
     * ([opencodeEffortsSelection]): a session-model change invalidates them —
     * stale options are hidden at render and the gate refetches (web:
     * `useOpencodeReasoningEffortOptions`).
     */
    private data class ConfigCatalogs(
        val loading: Boolean = false,
        /** Flavor the catalogs were fetched for; null = not loaded yet / failed. */
        val loadedFlavor: String? = null,
        val codexModels: List<CodexModelSummary>? = null,
        val opencodeEfforts: List<OpencodeReasoningEffortOption>? = null,
        /**
         * Model the [opencodeEfforts] were accepted for (the response's
         * `targetModelId`, else the session model at fetch time).
         */
        val opencodeEffortsModel: String? = null,
        /**
         * The session's own (nullable) selection the [opencodeEfforts] were
         * fetched for, kept apart from [opencodeEffortsModel]: the response's
         * target is the *effective* model, which for an explicit Default is
         * the backend's current model rather than null. Staleness is judged
         * on this key (web `optionsAreCurrent` compares the selection), so a
         * transition to or from Default invalidates the cache too.
         */
        val opencodeEffortsSelection: String? = null,
        val grokEfforts: List<GrokReasoningEffortOption>? = null,
        val piModels: List<PiModelSummary>? = null,
        /** Cursor base → variant groups (session + machine catalogs merged). */
        val cursorModelGroups: List<CursorModelGroup>? = null,
    )

    private val catalogs = MutableStateFlow(ConfigCatalogs())

    /**
     * The catalog load in flight and the key that owns the slot:
     * `(flavor, opencodeSelection)` for OpenCode, or `(flavor, null)` for
     * every other catalog.
     */
    private var configLoadJob: Job? = null
    private var configLoadKey: Pair<String, String?>? = null

    private sealed interface SlashFetch {
        data object Idle : SlashFetch
        data object Loading : SlashFetch
        data class Loaded(val commands: List<SlashCommand>) : SlashFetch
        data object Failed : SlashFetch
    }

    private val slashFetch = MutableStateFlow<SlashFetch>(SlashFetch.Idle)
    private val sessionOpPending = MutableStateFlow(false)
    private val translateTogglePending = AtomicBoolean(false)
    /** Cleared by a failed read so [retry] or the next SSE connect asks again. */
    private val featuresRequested = AtomicBoolean(false)
    private val mutableInputTranslationAvailable = MutableStateFlow(false)

    /**
     * `GET /api/features` `inputTranslation.available` — the hub has a
     * translation provider. With [ChatHeaderUi.translateInput] it gates the
     * menu toggle (web: `available || metadata.translateInput === true`, so a
     * session left on can still be switched off).
     */
    val inputTranslationAvailable: StateFlow<Boolean> = mutableInputTranslationAvailable.asStateFlow()

    /** Hub-wide `translateInputByDefault`; sessions without an explicit choice follow it. */
    private val translateInputByDefault = MutableStateFlow(false)

    private val mutableFollowUpDefaultAdvertised = MutableStateFlow(false)

    /**
     * The hub advertised `followUpDefault`, so it accepts `deliveryMode:
     * "default"` (an older hub answers 400): ordinary sends follow the hub
     * setting and long-press Send offers an explicit Steer or Queue.
     */
    val followUpDefaultAdvertised: StateFlow<Boolean> = mutableFollowUpDefaultAdvertised.asStateFlow()

    private val _events = MutableSharedFlow<ChatEvent>(extraBufferCapacity = 16)

    /** One-shot effects: renavigation on supersede, snackbar notices. */
    val events: SharedFlow<ChatEvent> = _events.asSharedFlow()

    /**
     * Last session id a resume superseded this session with, retained as
     * consumable state: [events] is a no-replay SharedFlow collected only in
     * ChatHost, which is out of composition while the scratchlist route
     * covers it — a queue promote from there would lose the event. The
     * scratchlist navigation flow reads this instead (and clears it via
     * [consumeSupersededBySessionId] once it has replaced the route).
     */
    private val _supersededBySessionId = MutableStateFlow<String?>(null)

    /** See [_supersededBySessionId]. */
    val supersededBySessionId: StateFlow<String?> = _supersededBySessionId.asStateFlow()

    /** Record a supersession for both consumers — the event flow and the retained state. */
    private fun emitSuperseded(sessionId: String) {
        _supersededBySessionId.value = sessionId
        _events.tryEmit(ChatEvent.SessionSuperseded(sessionId))
    }

    /**
     * Claim the retained replacement [sessionId] for one navigation. Returns
     * false when it was already consumed (another owner navigated, or the
     * retained id moved on), so chat and scratchlist never both act on it.
     */
    fun consumeSupersededBySessionId(sessionId: String): Boolean =
        _supersededBySessionId.compareAndSet(sessionId, null)

    // Pipeline memo state — touched only inside the single uiState map stage.
    private val normalizeCache = HashMap<String, NormalizeCacheEntry>()
    private var previousGroups: List<ToolGroupBlock> = emptyList()
    internal val markdownCache = MarkdownRenderCache()
    private var previousMarkdownSources = emptySet<String>()
    /** Fed by the session pipe; [buildUiState] turns it into transcript rows. */
    private val liveText = MutableStateFlow(LiveText())
    private var storedInputs: PipelineInputs? = null
    private var storedState: ChatUiState? = null
    private var replacedIn: MessageWindowState? = null
    private var replacedOf = emptyList<String>()
    private var replaced = emptyMap<String, String>()
    private var liveStreams = emptyList<LiveTextStream>()
    private var liveBlocks = emptyList<VisibleChatBlock>()
    private var liveRowIds = emptyMap<String, String>()
    // Latest fork boundary computed while the window reached the live tail
    // (web `rememberedTailBoundary`); reused while browsing older pages.
    private var rememberedTailBoundary: TailBoundaryMemory? = null

    private class NormalizeCacheEntry(val source: WindowMessage, val normalized: NormalizedMessage?)

    private data class PipelineInputs(
        val window: MessageWindowState,
        val detail: Session?,
        val summary: SessionSummary?,
        val machines: List<Machine>,
        val detailLoadFailed: Boolean,
        val permissionOverrides: Map<String, PermissionRowOverride>,
        val translateInputByDefault: Boolean,
        val historyActionPending: Boolean,
    )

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
                permissionOverrides,
                translateInputByDefault,
                historyActionPending,
                liveText,
            ) { values: Array<Any?> -> pipelineInputs(values) to values[8] as LiveText }
        }
        // The web samples pipeline runs through React batching; here: emit the
        // first value immediately, then at most one (latest) run per interval.
        .conflate()
        .transform { inputs ->
            emit(inputs)
            // Long live text is parsed and laid out again as a whole, so it
            // updates less often. A stored message or a user action ends the wait.
            val (stored, live) = inputs
            repeat(minOf(4, 1 + live.streams.sumOf { it.text.length } / 10_000)) {
                delay(pipelineIntervalMs)
                if (windowStore.value?.state?.value !== stored.window ||
                    permissionOverrides.value !== stored.permissionOverrides ||
                    historyActionPending.value != stored.historyActionPending
                ) return@transform
            }
        }
        .map { (inputs, live) -> buildUiState(inputs, live) }
        .flowOn(pipelineDispatcher)
        .stateIn(scope, SharingStarted.Eagerly, initialState())

    /**
     * Web `scratchlistMode` composer toggle: while on, Send parks the draft
     * (see [scratchlistSendRouting]); promote actions and the toggle itself
     * turn it back off.
     */
    private val scratchlistMode = MutableStateFlow(false)

    /** See [scratchlistMode] — consumed by the composer's amber send + hint bar. */
    val composerScratchlistMode: StateFlow<Boolean> = scratchlistMode.asStateFlow()

    /** Set the park-instead-of-send mode (promote actions exit it with `false`). */
    fun setScratchlistMode(enabled: Boolean) {
        scratchlistMode.value = enabled
    }

    /**
     * The composer's note-icon toggle (web `onScratchlistToggle`: `!m`).
     * Flips the raw mode, never the send routing: with a pending schedule
     * the routing is off while the mode is on, and flipping that would be
     * a no-op that left the user stuck in the mode until the schedule was
     * consumed.
     */
    fun toggleScratchlistMode() {
        scratchlistMode.update { !it }
    }

    /**
     * Promote-to-composer attachments still rehydrating (blob fetch +
     * prepare): the entry text is already in the composer but no chips exist
     * yet, so both the send button and [sendMessage]/[parkComposerDraft]
     * must wait — an eager send would deliver the text without its
     * attachments (the web covers this with per-chip pending upload state;
     * here the fetch runs before any chip exists). Counted, not boolean, so
     * consecutive promotes stack.
     */
    private val promoteRehydrationPending = MutableStateFlow(0)

    /** Composer bar state (text is VM-owned so drafts and edit-prefill flow through it). */
    val composer: StateFlow<ComposerUiState> = combine(
        composerDraft,
        sendInFlight,
        sessionStateFlow(),
        composerFocusRequest,
        importingShare,
        scratchlistMode,
        promoteRehydrationPending,
        // The pending schedule is part of the routing: a scheduled send
        // is a chat message even while scratchlist mode is on, so the button
        // and banner must not promise a park (same condition as sendMessage).
        mutablePendingSchedule,
    ) { values: Array<Any?> ->
        // Heterogeneous sources overflow the typed five-flow combine; the
        // samples pipeline above uses the same Array<Any?> unpacking.
        val draft = values[0] as ComposerDraft
        val session = values[2] as SessionLiveState
        ComposerUiState(
            text = draft.text,
            isSending = values[1] as Boolean,
            canSteer = session.thinking && session.active,
            focusRequest = values[3] as Long,
            isImportingShare = values[4] as Boolean,
            caretPosition = draft.selectionEnd,
            adoptCaret = draft.adoptCaret,
            scratchlistMode = values[5] as Boolean,
            routesToScratchlist = scratchlistSendRouting(
                values[5] as Boolean,
                schedulePending = values[7] != null,
            ),
            isRestoringAttachments = (values[6] as Int) > 0,
        )
    }.stateIn(scope, SharingStarted.Eagerly, ComposerUiState(text = "", isSending = false, canSteer = false))

    /** Uninvoked sends for the queued bar, ordered like the web (immediate first, then scheduled). */
    @OptIn(ExperimentalCoroutinesApi::class)
    val queuedRows: StateFlow<List<QueuedRowUi>> = windowStore
        .filterNotNull()
        .flatMapLatest { store ->
            combine(store.state, queuedOpPending, sessionStateFlow()) { window, opPending, session ->
                buildQueuedRows(window, opPending, session.thinking)
            }
        }
        .stateIn(scope, SharingStarted.Eagerly, emptyList())

    /** Plan availability updates independently of the transcript pipeline. */
    val codexPlanActions: StateFlow<CodexPlanActions> = combine(
        sessionStore.sessionDetail(sessionId), codexPlanOperations, sendInFlight, configOpPending,
    ) { detail, operations, sending, configuring ->
        buildCodexPlanActions(detail, operations, sending || configuring)
    }.stateIn(scope, SharingStarted.Eagerly, CodexPlanActions())

    private val modelErrorBusy = MutableStateFlow(false)

    // An accepted bridge reads "Bridging…" until metadata reports an outcome or this client
    // aborts (web `isBridgeSettling`). Not `canBridge`: Cursor stamps `bridgeable: false`
    // as the retry starts. ponytail: an abort from another client leaves it until reopen.
    private val bridgedEventId = MutableStateFlow<String?>(null)

    /** The unacknowledged `metadata.lastModelError`, for [ModelErrorBanner]. */
    internal val modelError: StateFlow<ModelErrorUi?> = combine(
        sessionStore.sessionDetail(sessionId), modelErrorBusy, bridgedEventId,
    ) { detail, busy, bridged ->
        val error = detail?.metadata?.lastModelError?.takeIf { it.acknowledgedAt == null }
            ?: return@combine null
        val bridging = bridged == error.eventId && detail.active && !error.recovered &&
            error.retriedAndFailed != true && error.supersededByUserTurn != true
        ModelErrorUi(
            error = error,
            // The hub bridges Cursor sessions only, through the live CLI.
            canBridge = error.canBridge && !bridging && detail.active && !detail.thinking &&
                detail.metadata?.flavor == "cursor",
            bridging = bridging,
            busy = busy,
        )
    }.stateIn(scope, SharingStarted.Eagerly, null)

    /** Session config sheet model. */
    val config: StateFlow<SessionConfigUi> = combine(
        sessionStore.sessionDetail(sessionId),
        summaryFlow(),
        catalogs,
        configOpPending,
    ) { detail, summary, catalogs, _ ->
        buildConfigUi(detail, summary, catalogs)
    }.stateIn(scope, SharingStarted.Eagerly, buildConfigUi(null, null, ConfigCatalogs()))

    // ------------------------------------------------- conversation history --

    /** Confirm dialog target; null = no dialog. */
    private val historyDialog = MutableStateFlow<PendingHistoryAction?>(null)

    /** A fork/rewind RPC is in flight (locks the menus + dialog buttons). */
    private val historyActionPending = MutableStateFlow(false)

    /** Rewind fallback ("fork here") dialog: the boundary local id, or null. */
    private val rewindFallbackLocalId = MutableStateFlow<String?>(null)

    /**
     * Dialog-state projection for the chat screen: the pending confirm
     * dialog, its in-flight flag, and the rewind fallback dialog. Deliberately
     * outside the 100 ms-sampled transcript pipeline — dialog transitions
     * must be immediate.
     */
    val conversationHistory: StateFlow<ConversationHistoryUi> = combine(
        historyDialog,
        historyActionPending,
        rewindFallbackLocalId,
    ) { dialog, pending, fallback ->
        ConversationHistoryUi(dialog = dialog, opPending = pending, rewindFallbackLocalId = fallback)
    }.stateIn(scope, SharingStarted.Eagerly, ConversationHistoryUi())

    /**
     * Slash-command dropdown rows (B-M3ce): non-empty only while the composer
     * text is a lone `/token`. Sources: the session's `metadata.slashCommands`
     * names merged with the `GET /slash-commands` RPC list (fetched lazily on
     * the first `/`), RPC entries winning dedupe.
     */
    val slashSuggestions: StateFlow<List<SlashCommand>> = combine(
        composerDraft,
        slashFetch,
        sessionStore.sessionDetail(sessionId),
    ) { draft, fetch, detail ->
        val query = SlashCommands.queryOf(draft.text) ?: return@combine emptyList()
        val fetched = (fetch as? SlashFetch.Loaded)?.commands
        SlashCommands.filter(SlashCommands.merge(detail?.metadata?.slashCommands, fetched), query)
    }.stateIn(scope, SharingStarted.Eagerly, emptyList())

    /** Fetch once per opening; typing further filters locally, and closing cancels the request. */
    @OptIn(ExperimentalCoroutinesApi::class)
    val skillSuggestions: StateFlow<List<SkillSuggestion>> = composerDraft
        .map { draft -> draft.skillToken?.let { draft.skillOpening } }
        .distinctUntilChanged()
        .flatMapLatest { opening ->
            if (opening == null) flowOf(emptyList()) else flow {
                emit(emptyList())
                val skills = try {
                    val response = api.getSkills(sessionId)
                    // Picker rows are keyed by exact name; case variants remain distinct.
                    if (response.success) response.skills.orEmpty().distinctBy { it.name } else emptyList()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    emptyList()
                }
                if (skills.isNotEmpty()) {
                    val knownNames = skills.map { skillNameKey(it.name) }.toSet()
                    val maxNameLength = knownNames.maxOf { it.length }
                    emitAll(combine(composerDraft, recentSkills?.names ?: flowOf(emptyList())) { draft, recent ->
                        val token = draft.skillToken
                        if (token == null || draft.skillOpening != opening) emptyList()
                        else SkillSuggestions.filter(skills, token.query, recent).map {
                            val end = SkillSuggestions.replacementEnd(token, it, knownNames, maxNameLength)
                            SkillSuggestion(it, token, opening, replacementEnd = end)
                        }
                    })
                }
            }
        }
        .stateIn(scope, SharingStarted.Eagerly, emptyList())

    /**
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
        .map { Mentions.mentionQueryOf(it.text, it.selectionStart, it.selectionEnd) }
        .distinctUntilChanged()
        .flatMapLatest { query ->
            if (query == null) {
                flowOf(emptyList())
            } else {
                val sessionFlow = sessionStore.sessions
                    .map { sessions -> Mentions.sessionSuggestions(sessions, query, excludeId = sessionId) }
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
     * Entry count for the top-bar scratchlist badge (B-M4d); stays 0 without
     * a wired store. The store refetches on [start] (open) and on the
     * `scratchlistUpdatedAt` SSE trigger.
     */
    val scratchlistCount: StateFlow<Int> =
        (scratchlist?.state(sessionId)?.map { it.entries.size } ?: flowOf(0))
            .stateIn(scope, SharingStarted.Eagerly, 0)

    /** Whether a scratchlist store is wired — gates the badge and park affordances. */
    val scratchlistEnabled: Boolean = scratchlist != null

    /** Single-flight guard for the park pipeline (web `parkPending`). */
    private val parkPending = AtomicBoolean(false)

    /** Chat-upload seams for scratchlist promote staging (see [ScratchlistPromoter]). */
    private val queueStagingUploader = ScratchlistPromoter.ChatUploader { id, filename, bytes, mimeType ->
        try {
            val response = api.uploadFile(id, filename, chatUploadBase64(bytes), mimeType)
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

    // ------------------------------------------------------------ lifecycle --

    /** Idempotent; the conversation host starts this, the holder calls [stop] on exit. */
    @MainThread
    fun start() {
        if (started) return
        val preservingHistory = everStarted && (!readerFollowsTail || windowStore.value?.state?.value?.requiresLatestReset == true)
        started = true
        everStarted = true

        initJob = uiScope.launch {
            val store = withContext(workerContext) {
                messageWindows.open(sessionId).also {
                    if (preservingHistory) it.setViewMode(MessageViewMode.History) else it.activate()
                }
            }
            windowStore.value = store
            historyObserver?.cancel()
            historyObserver = uiScope.launch {
                store.state.collect { window ->
                    mutableHistoryPaging.value = mutableHistoryPaging.value.refreshAvailability(window.hasMore)
                    val epoch = window.epoch
                    if (epoch != null) {
                        if (lastHistoryEpoch != null && lastHistoryEpoch != epoch) {
                            cancelHistory()
                            mutableJumpToken.value += 1
                        }
                        lastHistoryEpoch = epoch
                    }
                    scheduleHistoryPump()
                }
            }
            coldRetryObserver?.cancel()
            coldRetryObserver = uiScope.launch {
                combine(store.state, detailLoadFailed) { window, detailFailed -> window to detailFailed }
                    .collect { (window, detailFailed) ->
                        updateColdOpenAutoRetry(store, window, detailFailed)
                    }
            }

            // Subscribe only after the window exists: every routed message
            // event / gap resync then finds a peekable window, and the
            // collector registers before `subscribe` because the engine's
            // SharedFlow has zero replay.
            sseJob = scope.launch {
                sseEngine.events(subscriptionKey)
                    .onSubscription { sseEngine.subscribe(subscriptionKey) }
                    .collect {
                        applyLiveText(it)
                        router.route(subscriptionKey, it)
                    }
            }

            launch(workerContext) {
                if (preservingHistory) return@launch
                runCatching { store.syncTail() }
                // Now that sends exist, verify optimistic queued rows against
                // the hub on every chat open (web queued-state reconciliation).
                runCatching { store.reconcileQueuedState() }
            }
            launch(workerContext) { restoreDraft() }
            requestFeatures()
            launch {
                sseEngine.connectionState(subscriptionKey).collect {
                    if (it.phase == ConnectionState.Phase.Connected) requestFeatures()
                }
            }
            withContext(workerContext) { loadDetail() }
        }

        // Badge count + SSE-triggered refetches while this chat is on screen.
        scratchlist?.open(sessionId)

        // Cursor reopen gate: (re)probe on every rising edge of applicability
        // (web mounts the query per chat open, staleTime 5s). Re-entering an
        // applicable session after stop() restarts this collector, so a fresh
        // open re-probes rather than trusting a stale onDisk verdict.
        cursorProbeJob = scope.launch {
            cursorProbeApplicability()
                .distinctUntilChanged()
                .collect { applicable -> if (applicable) runCursorChatStoreProbe() }
        }

        // …and a probe that failed while the session's machine was stopped
        // (hub 503 no_machine_online) is transient: whenever applicability or
        // the machine's online state (re)emits with the machine online and the
        // last probe failed, re-probe so a definitive verdict can unlock (or
        // hard-block) reopen instead of the unverified soft-allow. The
        // collector keys on those two flows only, not on the probe state: a
        // machine that was online all along costs one extra probe per start
        // (the first emission lands after the first failure), and a retry
        // that fails again does not loop (#1084).
        cursorMachineProbeJob = scope.launch {
            combine(
                cursorProbeApplicability().distinctUntilChanged(),
                cursorProbeMachineOnline().distinctUntilChanged(),
            ) { applicable, machineOnline -> applicable to machineOnline }
                .collect { (applicable, machineOnline) ->
                    if (applicable && machineOnline == true &&
                        cursorChatStoreProbe.value is CursorChatStoreProbe.Failed
                    ) {
                        runCursorChatStoreProbe()
                    }
                }
        }
    }

    /** Tears the session pipe down (engine keeps the resume cursor). */
    @MainThread
    fun stop() {
        started = false
        historyObserver?.cancel()
        historyObserver = null
        coldRetryObserver?.cancel()
        coldRetryObserver = null
        coldRetryJob?.cancel()
        coldRetryJob = null
        coldRetryAttempt = 0
        sseJob?.cancel()
        sseJob = null
        initJob?.cancel()
        cursorProbeJob?.cancel()
        cursorProbeJob = null
        cursorMachineProbeJob?.cancel()
        cursorMachineProbeJob = null
        // A new open re-probes (web staleTime 5s): never carry a settled
        // onDisk verdict across screen exits.
        cursorChatStoreProbe.value = CursorChatStoreProbe.Idle
        cancelHistory()
        jumpJob?.cancel()
        jumpJob = null
        mutableJumpingLatest.value = false
        flushPendingDraft()
        lastSeenStore.flush(sessionId)
        windowStore.value?.flushSnapshotsAsync()
        sseEngine.unsubscribe(subscriptionKey)
        sessionStore.releaseDetail(sessionId)
        scratchlist?.release(sessionId)
    }

    /**
     * A debounced draft save cancelled by screen exit would lose the last
     * keystrokes; flush it on a detached scope — [scope] is torn down right
     * after [stop] returns (the web analogue is the beforeunload persist).
     */
    @OptIn(kotlinx.coroutines.DelicateCoroutinesApi::class)
    private fun flushPendingDraft() {
        val pending = draftJob?.isActive == true
        draftJob?.cancel()
        if (!pending) return
        val store = drafts ?: return
        val text = composerDraft.value.text
        kotlinx.coroutines.GlobalScope.launch(Dispatchers.IO) {
            runCatching { store.save(sessionId, text) }
        }
    }

    /** Initial-load error state → try again immediately and reset automatic backoff. */
    fun retry() {
        coldRetryJob?.cancel()
        coldRetryJob = null
        coldRetryAttempt = 0
        sseEngine.requestReconnect(subscriptionKey)
        requestFeatures()
        scope.launch {
            loadDetail()
            windowStore.value?.let { store -> runCatching { store.syncTail(ensureAfterCurrent = true) } }
        }
    }

    /**
     * Exponential backoff auto-retry (`2s / 4s / 8s / 16s / 30s`) while a cold
     * open sits in the empty-and-failed state, gated on page active + process
     * foreground.
     */
    private fun updateColdOpenAutoRetry(
        store: MessageWindowStore,
        window: MessageWindowState,
        detailFailed: Boolean,
    ) {
        if (!started || coldOpenRetryDelaysMs.isEmpty()) {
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
            val self = coroutineContext[Job]
            try {
                awaitForegroundAndOnline()
                delay(delayMs)
                awaitForegroundAndOnline()
                if (!started) return@launch
                coldRetryAttempt += 1
                withContext(workerContext) {
                    loadDetail()
                    runCatching { store.syncTail(ensureAfterCurrent = true) }
                }
            } finally {
                if (coldRetryJob === self) coldRetryJob = null
            }
            // If the retry settled back into cold-open failure, arm the next step.
            val current = store.state.value
            updateColdOpenAutoRetry(store, current, detailLoadFailed.value)
        }
    }

    private suspend fun awaitForegroundAndOnline() {
        combine(lifecycleForeground, globalConnectionNotice) { visible, notice ->
            visible && notice !is GlobalConnectionNotice.Offline
        }.first { it }
    }

    /** Explicit retry/continue. Ordinary paging is driven by viewport coverage. */
    @MainThread
    fun loadOlder() {
        mutableHistoryPaging.value = mutableHistoryPaging.value.resume()
        historyDemand = true
        scheduleHistoryPump()
    }

    /**
     * One bounded page of history on behalf of the outline sheet. Unlike
     * [loadOlder], this never leaves the transcript's persistent demand on:
     * while the reader sits at the tail, [readingViewportChanged] only
     * republishes on a change, so a plain `historyDemand = true` would let
     * every layout acknowledgement start another page until the 800-row
     * retention limit dropped the live tail (review on #2196). The request
     * enters history mode (so the window keeps its tail and grows backwards)
     * and is consumed by the first page that is applied; [dismissOutlinePaging]
     * drops it when the sheet closes without one.
     */
    @MainThread
    fun loadOlderForOutline() {
        if (!transcriptVisible) return
        mutableHistoryPaging.value = mutableHistoryPaging.value.resume()
        outlinePageBudget = 1
        enterHistoryMode()
        scheduleHistoryPump()
    }

    /** The outline sheet closed: forget a page it asked for that has not landed yet. */
    @MainThread
    fun dismissOutlinePaging() {
        if (outlinePageBudget > 0) {
            outlinePageBudget = 0
            if (!historyDemand) cancelHistory()
        }
    }

    /**
     * History mode keeps the window's newest rows and pages in behind them.
     * Only the window's view mode changes: whether the reader follows the
     * tail stays what the transcript last published. A reader at the tail
     * stays one (the transcript republishes only on a change), so the next
     * rendered tail is still marked as displayed.
     */
    private fun enterHistoryMode() {
        val store = windowStore.value ?: return
        if (mutableJumpingLatest.value) return
        val previous = windowModeJob
        windowModeJob = uiScope.launch {
            previous?.join()
            withContext(workerContext) { store.setViewMode(MessageViewMode.History) }
        }
    }

    @MainThread
    fun readingViewportChanged(followsTail: Boolean, needsOlder: Boolean) {
        if (!transcriptVisible) return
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
        if (!started || !transcriptVisible || mutableJumpingLatest.value ||
            !(historyDemand || outlinePageBudget > 0) || !window.hasMore ||
            window.isSyncingTail || window.isLoadingMore || olderJob != null ||
            mutableHistoryPaging.value.phase != ChatHistoryPagingState.Phase.Idle) return
        // An outline page is bounded: this request is the one it asked for.
        val forOutline = !historyDemand && outlinePageBudget > 0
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
            if (forOutline && outcome is OlderLoadOutcome.Applied) outlinePageBudget = 0
            acknowledgeHistoryLayout()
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
        olderJob?.cancel()
        olderJob = null
        historyRetryJob?.cancel()
        historyRetryJob = null
        mutableHistoryPaging.value = mutableHistoryPaging.value.cancel()
        lastHistoryLayout = null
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
        if (!started || mutableJumpingLatest.value) return
        val store = windowStore.value ?: return
        cancelHistory()
        historyDemand = false
        outlinePageBudget = 0
        mutableJumpingLatest.value = true
        val cancellation = historyCancellation
        val modeChange = windowModeJob
        jumpJob = uiScope.launch {
            cancellation?.join()
            modeChange?.join()
            if (store.state.value.requiresLatestReset) {
                withContext(workerContext) { store.syncTail(ensureAfterCurrent = true, allowingHistoryReset = true) }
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

    private suspend fun loadDetail() {
        try {
            sessionStore.loadSessionDetail(sessionId)
            detailLoadFailed.value = false
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            detailLoadFailed.value = true
        }
    }

    /**
     * Re-reads the detail after a hub write that ships no SSE patch (the
     * rewind `hydrateFailed` divergence marker). Best effort: the stale
     * detail stays until the next patch or refresh when this fails.
     */
    private suspend fun reloadDetailBestEffort() {
        try {
            sessionStore.loadSessionDetail(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // Keep the cached detail; the next SSE patch / refresh re-syncs it.
        }
    }

    // ------------------------------------------------------------- composer --

    fun setComposerText(text: String) = setComposerText(text, text.length)

    /**
     * [setComposerText] with an explicit resting caret (mention insert lands
     * mid-draft); every other programmatic set rests at the tail. The caret
     * only moves when the text actually changes unless a skill pick explicitly
     * adopts the new caret after an already-complete token.
     */
    private fun setComposerText(text: String, caret: Int, selectedSkill: Boolean = false) {
        if (importingShare.value) return
        // Fetch the RPC command list on the transition INTO slash mode (the
        // web refetches when the menu opens) — not on every keystroke, so a
        // wedged CLI cannot be hammered while the user types a command.
        val enteredSlashMode = SlashCommands.queryOf(text) != null &&
            SlashCommands.queryOf(composerDraft.value.text) == null
        val textChanged = text != composerDraft.value.text
        if (textChanged || selectedSkill) {
            updateComposerDraft(ComposerDraft(
                text, caret, caret,
                adoptCaret = selectedSkill && !textChanged,
                skillSuggestionsDismissed = selectedSkill,
            ))
        }
        if (enteredSlashMode) loadSlashCommands()
        draftJob?.cancel()
        val store = drafts ?: return
        draftJob = scope.launch {
            delay(draftSaveDebounceMs)
            runCatching { store.save(sessionId, text) }
        }
    }

    /**
     * User edit from the composer's TextFieldValue — one atomic text+caret
     * update, so detection never observes a transient text/selection mix.
     */
    fun onComposerChange(text: String, selectionStart: Int, selectionEnd: Int) {
        if (importingShare.value) return
        val draft = composerDraft.value
        if (draft.skillSuggestionsDismissed && text == draft.text &&
            selectionStart == draft.selectionStart && selectionEnd == draft.selectionEnd
        ) return
        // Fetch the RPC command list on the transition INTO slash mode (the
        // web refetches when the menu opens) — not on every keystroke, so a
        // wedged CLI cannot be hammered while the user types a command.
        val enteredSlashMode = SlashCommands.queryOf(text) != null &&
            SlashCommands.queryOf(composerDraft.value.text) == null
        updateComposerDraft(ComposerDraft(text, selectionStart, selectionEnd))
        if (enteredSlashMode) loadSlashCommands()
        draftJob?.cancel()
        val store = drafts ?: return
        draftJob = scope.launch {
            delay(draftSaveDebounceMs)
            runCatching { store.save(sessionId, text) }
        }
    }

    /**
     * Raw text swap for paths that must bypass [setComposerText]'s guards
     * (share import) or skip its draft debounce (send-clear, prefill
     * restore) — keeps the caret resting at the tail.
     */
    private fun replaceComposerTextRaw(text: String) {
        if (text == composerDraft.value.text) return
        val tail = text.length
        updateComposerDraft(ComposerDraft(text, tail, tail))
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
                val appended = drafts?.appendSharedText(sessionId, share.id, composerDraft.value.text, share.text)
                    ?: appendSharedText(composerDraft.value.text, share.text)
                replaceComposerTextRaw(appended)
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
        setComposerText(appendTranscript(composerDraft.value.text, transcript))
    }

    /**
     * Scratchlist "Send to composer" (B-M4d): insert [text] into the composer
     * — an empty composer takes it verbatim, an existing draft keeps its
     * words and the entry lands on a new line (the entry itself stays on the
     * scratchlist, like the web's promote-to-composer).
     */
    fun insertComposerText(text: String) {
        if (text.isBlank()) return
        val current = composerDraft.value.text
        setComposerText(if (current.isBlank()) text else "${current.trimEnd()}\n$text")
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
            ) ?: run {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.ScratchlistPromoteStagingFailed))
                return false
            }
        }
        if (text.isEmpty() && staged.isNullOrEmpty()) return false
        val accepted = performSend(
            text = text,
            localId = localIdGenerator(),
            createdAt = now(),
            deliveryMode = "queue",
            attachments = staged,
            isRetry = false,
        )
        if (accepted) scratchlistMode.value = false
        return accepted
    }

    /**
     * Scratchlist "Copy into composer" promote (web
     * `handlePromoteToComposer`): the entry text lands in the composer and
     * every attachment rehydrates as a fresh composer pick (hub blob fetch →
     * the tray re-uploads through the normal chat pipeline). Copy, not move
     * — the entry itself stays. Scratchlist composer mode is left first so
     * the next Send delivers the promoted draft instead of re-parking it
     * (web flushSync exit order). The rehydration is registered
     * synchronously, before any suspension: between the insert and the
     * chips appearing there is no other pending state, so Send and park are
     * gated on it (see [promoteRehydrationPending]).
     */
    fun promoteScratchlistEntryToComposer(entry: ScratchlistEntry) {
        scratchlistMode.value = false
        insertComposerText(entry.text)
        val fetcher = scratchlistBlobFetcher
        val preparer = scratchlistPickPreparer
        if (fetcher == null || preparer == null || entry.attachments.isEmpty()) return
        // Atomic read-modify-write: overlapping promotions finish on
        // Dispatchers.Default workers, and a plain `value -= n` could read
        // the same count twice and leave the flag stuck on.
        promoteRehydrationPending.update { it + entry.attachments.size }
        scope.launch {
            try {
                val picks = ScratchlistPromoter.rehydrateToComposer(sessionId, entry.attachments, fetcher, preparer)
                picks.forEach { attachments.add(it) }
                if (picks.size < entry.attachments.size) {
                    _events.tryEmit(ChatEvent.Notice(ChatNotice.ScratchlistRehydratePartial))
                }
            } finally {
                promoteRehydrationPending.update { it - entry.attachments.size }
            }
        }
    }

    /**
     * Scratchlist "Park from composer" (B-M4d + attachment migration): the
     * current draft becomes a scratchlist entry and the composer clears only
     * after the hub accepts, so a failed park cannot lose the draft. Ready
     * attachment chips migrate into hub scratchlist storage first (their chat
     * upload paths are not valid entry attachments); any rejection frees the
     * migrated hub blobs so a retry can re-migrate from the intact chips.
     * The launch snapshot (text + chip ids) is re-validated after the
     * migration, mirroring the web park flow's `composerParkSnapshotUnchanged`:
     * a draft edited while the POSTs ran aborts the park instead of splitting
     * it into an old-text entry plus a chip-less composer.
     */
    fun parkComposerDraft() {
        val store = scratchlist ?: return
        if (!parkPending.compareAndSet(false, true)) return
        if (attachments.hasUnsettled()) {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.AttachmentsUploading))
            parkPending.set(false)
            return
        }
        // A park mid-rehydration would split the promoted draft: the entry
        // keeps the text while the fetched chips land in the next draft.
        if (promoteRehydrationPending.value > 0) {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.PromotedAttachmentsLoading))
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
                        // Holder cancellation mid-migration (leaving chat):
                        // blobs uploaded so far are unreferenced — the entry
                        // write never ran. Free them out-of-band before the
                        // cancellation propagates; storage.ts counts these
                        // pending files against the session's byte quota, so
                        // repeated cancellations must not strand them.
                        if (migrated.isNotEmpty()) {
                            freeMigratedBlobs(store, migrated)
                        }
                        throw cancellation
                    } catch (_: Exception) {
                        null
                    }
                    val attachment = (uploaded as? ScratchlistUploadResult.Uploaded)?.attachment
                    if (attachment == null) {
                        migrationFailed = true
                        break
                    } else {
                        migrated += attachment
                    }
                }
                if (migrationFailed) {
                    freeMigratedBlobs(store, migrated)
                    _events.tryEmit(ChatEvent.Notice(ChatNotice.ScratchlistParkFailed))
                    return@launch
                }
                // 2. Validate the launch snapshot before the irreversible
                //    entry write (web `composerParkSnapshotUnchanged`): a
                //    draft edited while the migration POSTs ran must not
                //    split into an old-text entry plus a chip-less composer.
                //    Text, chip ids, or a new chip still settling — any
                //    change aborts the park: blobs freed, nothing written,
                //    the whole (possibly edited) draft stays retryable.
                val snapshotChanged = composerDraft.value.text != text ||
                    attachments.hasUnsettled() ||
                    attachments.parkableChips().map { it.id } != chips.map { it.id }
                if (snapshotChanged) {
                    freeMigratedBlobs(store, migrated)
                    _events.tryEmit(ChatEvent.Notice(ChatNotice.ScratchlistParkFailed))
                    return@launch
                }
                // 3. Persist the entry (text + migrated attachments).
                val created = try {
                    store.createEntry(sessionId, text, migrated)
                } catch (cancellation: CancellationException) {
                    // Holder cancellation while the entry POST is suspended:
                    // when the write did not persist, the migrated blobs are
                    // unreferenced and still count against the session's byte
                    // quota — free them before the cancellation propagates.
                    // A write that did land keeps them referenced; the retry
                    // re-migrates from the intact chips either way.
                    freeMigratedBlobs(store, migrated)
                    throw cancellation
                } catch (error: Exception) {
                    ScratchlistCreateResult.Failed(error)
                }
                when (created) {
                    is ScratchlistCreateResult.Created -> {
                        // Clear only when the draft is still what we parked:
                        // the snapshot was validated just before the entry
                        // POST, but the POST itself can race another edit —
                        // keep the diverged draft whole (its chips' local
                        // uploads are still referenced, so nothing orphans).
                        if (composerDraft.value.text == text) {
                            setComposerText("")
                            attachments.removeParked(chips.map { it.id }.toSet())
                        }
                        _events.tryEmit(ChatEvent.Notice(ChatNotice.DraftParked))
                    }
                    ScratchlistCreateResult.AtCap -> {
                        freeMigratedBlobs(store, migrated)
                        _events.tryEmit(ChatEvent.Notice(ChatNotice.ScratchlistFull))
                    }
                    is ScratchlistCreateResult.Failed -> {
                        freeMigratedBlobs(store, migrated)
                        _events.tryEmit(ChatEvent.Notice(ChatNotice.ScratchlistParkFailed))
                    }
                }
            } finally {
                parkPending.set(false)
            }
        }
    }

    /**
     * Rejected park: drop the migrated hub blobs so retry re-migrates from
     * the chips. Runs under [NonCancellable] — the owning scope may already
     * be cancelling (holder cleared mid-migration or mid-cleanup), and every
     * delete must still reach the hub.
     */
    private suspend fun freeMigratedBlobs(store: SessionScratchlist, migrated: List<ScratchlistAttachment>) {
        withContext(NonCancellable) {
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
    }

    /** Dropdown tap: replace the slash token with `/name ` ready for arguments. */
    fun selectSlashCommand(command: SlashCommand) {
        setComposerText("/${command.name} ")
    }

    /** Insert the skill in the draft without sending it or disturbing surrounding text. */
    fun selectSkillSuggestion(suggestion: SkillSuggestion) {
        if (importingShare.value || suggestion !in skillSuggestions.value) return
        val draft = composerDraft.value
        val token = draft.skillToken ?: return
        if (draft.skillOpening != suggestion.opening || token != suggestion.token) return
        val edit = SkillSuggestions.insert(draft.text, suggestion)
        setComposerText(edit.text, edit.caret, selectedSkill = true)
        recentSkills?.let { history ->
            scope.launch {
                try {
                    history.record(suggestion.skill.name)
                } catch (_: IOException) {
                    // History is optional; the draft was already updated.
                }
            }
        }
    }

    /**
     * Mention dropdown tap: replace the active `@word` at the composer caret
     * with the suggestion's insert text (web `applySuggestion` — whole-word
     * swap + trailing space, cursor landing after the insertion). Replacing
     * the word closes the menu.
     */
    fun selectMentionSuggestion(suggestion: MentionSuggestion) {
        val draft = composerDraft.value
        val edit = Mentions.applySuggestion(draft.text, draft.selectionStart, draft.selectionEnd, suggestion.insertText)
        setComposerText(edit.text, edit.cursorPosition)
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
        if (pending != null && (attachments.items.value.isNotEmpty() || promoteRehydrationPending.value > 0)) return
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
     * Submit the composer. An ordinary send ([steer] null) uses the hub's
     * follow-up default (`deliveryMode: "default"`) when the hub advertised
     * one, else durable queue. [steer] true is the explicit long-press intent
     * that delivers into the active turn (`deliveryMode: "steer"` —
     * `messageDelivery.ts` semantics; attachments may ride a steer, only
     * `scheduledAt` excludes them); false is the explicit long-press queue.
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
    fun sendMessage(steer: Boolean? = null) {
        if (sendInFlight.value || importingShare.value) return
        if (attachments.hasUnsettled()) {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.AttachmentsUploading))
            return
        }
        // Promoted attachments are still rehydrating: the text alone must
        // not go out (and must not park text-only either).
        if (promoteRehydrationPending.value > 0) {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.PromotedAttachmentsLoading))
            return
        }
        // Web `shouldRouteToScratchlist` park interception: in scratchlist
        // mode Send parks the draft (both tap and steer long-press — the web
        // interceptor runs before any intent handling). A pending schedule
        // keeps the real send contract instead of parking.
        if (scratchlistSendRouting(scratchlistMode.value, schedulePending = mutablePendingSchedule.value != null)) {
            parkComposerDraft()
            return
        }
        val text = composerDraft.value.text.trim()
        val scheduledAt = ScheduleSend.resolvePendingSchedule(mutablePendingSchedule.value, now())
        // Mutual exclusion, checked BEFORE the draft clears or the tray
        // consumes: a scheduled send cannot carry attachments on the wire,
        // and the pre-consume order keeps both recoverable — the chips stay
        // in the tray and the draft keeps its text so the operator can drop
        // one side and re-tap Send. (Reaching performSend with the combo
        // would throw on its invariant before a recoverable row exists.)
        if (scheduledAt != null && attachments.items.value.isNotEmpty()) {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.ScheduleAttachmentConflict))
            return
        }
        val attachmentMetadata = attachments.consume()
        if (text.isEmpty() && attachmentMetadata == null) return
        val deliveryMode = when {
            scheduledAt != null -> "queue"
            steer == true -> "steer"
            steer == null && mutableFollowUpDefaultAdvertised.value -> "default"
            else -> "queue"
        }
        replaceComposerTextRaw("")
        // 分歧 (same intent as the web, Android-native restore): the web
        // clears the pick in SessionChat only after the send is accepted and
        // restores it on failure; the Android failed row already carries wire
        // `scheduledAt` and `retryFailedMessage` re-fires with it — the retry
        // IS the restore — so clearing at dispatch loses nothing.
        setPendingSchedule(null)
        draftJob?.cancel()
        sendInFlight.value = true
        scope.launch {
            try {
                drafts?.let { runCatching { it.clear(sessionId) } }
                // A scheduled /clear|/new goes out as a queued message like any
                // other scheduled text (web gates the shortcut the same way).
                if (attachmentMetadata == null && scheduledAt == null &&
                    (text == "/clear" || text == "/new") &&
                    sessionStore.sessionDetail(sessionId).first()?.metadata?.capabilities?.concurrentClients == true) {
                    sendInFlight.value = true
                    try {
                        val result = api.clearConversation(sessionId)
                        emitSuperseded(result.sessionId)
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (error: Exception) {
                        replaceComposerTextRaw(text)
                        _events.tryEmit(ChatEvent.Notice(ChatNotice.ReopenFailed(error.message)))
                    } finally { sendInFlight.value = false }
                    return@launch
                }
                performSend(
                    text = text,
                    localId = localIdGenerator(),
                    createdAt = now(),
                    deliveryMode = deliveryMode,
                    attachments = attachmentMetadata,
                    scheduledAt = scheduledAt,
                    isRetry = false,
                )
            } finally { sendInFlight.value = false }
        }
    }

    /**
     * The screen is going away for good (holder `onCleared`, not a config
     * change): un-sent uploads are discarded after a best-effort hub delete.
     * Attachments deliberately do not persist in drafts v1.
     */
    fun discardAttachments() {
        attachments.discardAllDetached()
    }

    /** Tap-to-retry on a failed optimistic row: re-fires the send with the same localId. */
    fun retryFailedMessage(localId: String) {
        if (sendInFlight.value) return
        scope.launch {
            val store = awaitWindowStore()
            val row = store.state.value.messages
                .firstOrNull { it.localId == localId && it.status == MessageStatus.Failed }
                ?: return@launch
            val payload = sendPayloadOf(row) ?: return@launch
            performSend(
                text = payload.text,
                localId = localId,
                createdAt = row.createdAt,
                // A retry cannot prove the original turn is still live —
                // steer degrades to queue (web `getRetryDeliveryMode`).
                deliveryMode = "queue",
                attachments = payload.attachments,
                scheduledAt = row.wire.scheduledAt,
                isRetry = true,
            )
        }
    }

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
     * Optimistic send pipeline. Returns true when the hub accepted the send
     * (directly or after an inactive-session resume) — the scratchlist
     * promote-to-queue contract for deleting the entry.
     */
    private suspend fun performSend(
        text: String,
        localId: String,
        createdAt: Long,
        deliveryMode: String,
        attachments: List<AttachmentMetadata>? = null,
        scheduledAt: Long? = null,
        isRetry: Boolean,
    ): Boolean {
        // Wire constraint (SendMessageRequestSchema): scheduled sends exclude
        // attachments (and steer). No Android surface can produce the combo
        // today — this trips loudly if a scheduled-send UI ever forgets it.
        check(scheduledAt == null || attachments.isNullOrEmpty()) {
            "scheduled sends cannot carry attachments"
        }
        sendInFlight.value = true
        try {
            val store = awaitWindowStore()
            if (isRetry) {
                store.updateStatus(localId, MessageStatus.Sending)
            } else {
                store.appendOptimistic(
                    localId = localId,
                    text = text,
                    attachments = attachments,
                    scheduledAt = scheduledAt,
                    deliveryMode = deliveryMode,
                    createdAt = createdAt,
                )
            }
            val request = SendMessageRequest(
                text = text,
                localId = localId,
                attachments = attachments,
                scheduledAt = scheduledAt,
                deliveryMode = deliveryMode,
            )
            return try {
                api.sendMessage(sessionId, request)
                store.updateStatus(localId, successStatus())
                true
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                if (error.isSessionInactive()) {
                    resumeAndRetry(store, request, localId)
                } else {
                    store.updateStatus(localId, MessageStatus.Failed)
                    false
                }
            }
        } finally {
            sendInFlight.value = false
        }
    }

    /** Queued while a turn is active, sent otherwise (web `onMutate` successStatus). */
    private fun successStatus(): MessageStatus =
        if (currentSessionState().thinking) MessageStatus.Queued else MessageStatus.Sent

    /**
     * `session_inactive` recovery (web `resolveSessionId` semantics,
     * `router.tsx`): one `POST /resume`, then retry the send against the id
     * the hub returns. A different id supersedes this session — seed the new
     * window from this one, migrate the draft, retarget the optimistic row,
     * and tell the screen to renavigate. Returns the retry's outcome.
     */
    private suspend fun resumeAndRetry(
        store: MessageWindowStore,
        request: SendMessageRequest,
        localId: String,
    ): Boolean {
        // Web `resolveSessionId` refuses the resume before the POST when the
        // session can't come back (cursor store gone — #1084). Same surface
        // as a failed resume: row Failed + notice, no request sent. Only a
        // known refusal counts: with the detail unloaded (`GET /sessions/:id`
        // failed on open) the metadata is unknown, not missing — the hub
        // decides, as on main, so a retry is never stranded.
        val detail = currentDetail()
        if (detail != null && !inactiveSessionCanResume(
                active = false,
                metadata = detail.metadata,
                userMessageCount = store.state.value.messages.count { !it.isQueuedForInvocation },
                cursorChatOnDisk = (cursorChatStoreProbe.value as? CursorChatStoreProbe.Loaded)?.onDisk,
            )
        ) {
            store.updateStatus(localId, MessageStatus.Failed)
            _events.tryEmit(ChatEvent.Notice(ChatNotice.ResumeFailed))
            return false
        }
        val targetSessionId = try {
            api.resumeSession(sessionId, currentDetail()?.permissionMode).sessionId
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            store.updateStatus(localId, MessageStatus.Failed)
            _events.tryEmit(ChatEvent.Notice(ChatNotice.ResumeFailed))
            return false
        }

        val optimisticRow = store.state.value.messages.firstOrNull { it.localId == localId }
        var targetStore = store
        if (targetSessionId != sessionId) {
            messageWindows.seed(sessionId, targetSessionId)
            targetStore = messageWindows.open(targetSessionId)
            if (optimisticRow != null) {
                // Seeding copies rows across, but make the hand-off explicit:
                // the pending row must live in the target window only.
                targetStore.appendOptimistic(optimisticRow)
                store.removeMessage(localId)
            }
            drafts?.let { runCatching { it.move(sessionId, targetSessionId) } }
        }

        // Resume succeeded: reflect activity locally, refresh the list row.
        sessionStore.updateDetailLocal(sessionId) { it.copy(active = true) }
        sessionStore.scheduleRefresh()

        var accepted = false
        try {
            api.sendMessage(targetSessionId, request)
            targetStore.updateStatus(localId, successStatus())
            accepted = true
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            targetStore.updateStatus(localId, MessageStatus.Failed)
        }
        if (targetSessionId != sessionId) {
            emitSuperseded(targetSessionId)
        }
        return accepted
    }

    /** `POST /abort` — confirm-free stop of the active turn. */
    fun abortSession() {
        scope.launch {
            try {
                api.abortSession(sessionId)
                bridgedEventId.value = null
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.AbortFailed(error.message)))
            }
        }
    }

    /** Bridge (resend the last message) or dismiss the displayed model error. */
    fun resolveModelError(eventId: String, bridge: Boolean) {
        if (!modelErrorBusy.compareAndSet(false, true)) return
        scope.launch {
            try {
                api.resolveModelError(sessionId, eventId, bridge)
                if (bridge) bridgedEventId.value = eventId
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.ModelErrorFailed(error.message)))
            } finally {
                modelErrorBusy.value = false
            }
        }
    }

    // ---------------------------------------------------------- session ops --

    /** `PATCH /sessions/:id` rename — optimistic name in the store, rolled forward on failure. */
    fun renameSession(name: String) {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return
        scope.launch {
            try {
                sessionStore.renameSession(sessionId, trimmed)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.RenameFailed(error.message)))
            }
        }
    }

    /** Explicit hub-owned `metadata.translateInput` wins; absent ⇒ the hub default (web parity). */
    private fun effectiveTranslateInput(explicit: Boolean?, hubDefault: Boolean): Boolean = explicit ?: hubDefault

    private fun requestFeatures() {
        if (featuresRequested.compareAndSet(false, true)) scope.launch(workerContext) { loadFeatures() }
    }

    /** Best-effort feature discovery; a failure (or an older hub) leaves the toggle hidden. */
    private suspend fun loadFeatures() {
        val available = try {
            api.getFeatures().inputTranslationAvailable.also { mutableInputTranslationAvailable.value = it }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            featuresRequested.set(false)
            false // Hidden unless the session already has translation on.
        }
        try {
            val settings = api.getHubSettings()
            mutableFollowUpDefaultAdvertised.value = settings.followUpDefault != null
            // Sessions without an explicit choice follow the hub default.
            if (available) translateInputByDefault.value = settings.translateInputByDefault
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            // Sends keep queueing until a retry reads the settings.
            featuresRequested.set(false)
        }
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
        val enabled = !effectiveTranslateInput(currentDetail()?.metadata?.translateInput, translateInputByDefault.value)
        scope.launch {
            try {
                api.setSessionTranslateInput(sessionId, enabled)
                sessionStore.updateDetailLocal(sessionId) { detail ->
                    detail.metadata?.let { detail.copy(metadata = it.copy(translateInput = enabled)) } ?: detail
                }
                try {
                    sessionStore.loadSessionDetail(sessionId)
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
            }
        }
    }

    /** `DELETE /sessions/:id` — [ChatEvent.SessionDeleted] on success; 409 while active. */
    fun deleteSession() {
        if (!sessionOpPending.compareAndSet(expect = false, update = true)) return
        scope.launch {
            try {
                sessionStore.deleteSession(sessionId)
                _events.tryEmit(ChatEvent.SessionDeleted)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                val notice = if (error is ApiError && error.status == 409) {
                    ChatNotice.DeleteConflictActive
                } else {
                    ChatNotice.DeleteFailed(error.message)
                }
                _events.tryEmit(ChatEvent.Notice(notice))
            } finally {
                sessionOpPending.value = false
            }
        }
    }

    /**
     * `POST /reopen` for an inactive session. A superseding id gets the same
     * treatment as the send-resume path: window seed + draft move +
     * [ChatEvent.SessionSuperseded]. 422 (metadata incomplete) surfaces via
     * [formatReopenError].
     */
    fun reopenSession() {
        if (!sessionOpPending.compareAndSet(expect = false, update = true)) return
        scope.launch {
            try {
                val response = sessionStore.reopenSession(sessionId)
                if (response.sessionId != sessionId) {
                    messageWindows.seed(sessionId, response.sessionId)
                    drafts?.let { runCatching { it.move(sessionId, response.sessionId) } }
                    emitSuperseded(response.sessionId)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.ReopenFailed(formatReopenError(error))))
            } finally {
                sessionOpPending.value = false
            }
        }
    }

    // ------------------------------------------------- history fork/rewind --

    /**
     * Opens the fork-current confirm dialog. Guarded the way the menu is:
     * no dialog while a history action is in flight, the agent is thinking,
     * or the session is inactive / terminal-controlled.
     */
    @MainThread
    fun requestForkCurrent() {
        if (!historyRequestsAllowed()) return
        historyDialog.value = PendingHistoryAction.ForkCurrent
    }

    /** Opens the fork-at-message confirm dialog for [messageLocalId]. */
    @MainThread
    fun requestForkAtMessage(messageLocalId: String) {
        if (!historyRequestsAllowed()) return
        historyDialog.value = PendingHistoryAction.ForkAtMessage(messageLocalId)
    }

    /** Opens the rewind confirm dialog for [messageLocalId]. */
    @MainThread
    fun requestRewind(messageLocalId: String) {
        if (!historyRequestsAllowed()) return
        historyDialog.value = PendingHistoryAction.Rewind(messageLocalId)
    }

    /** Dialog dismiss (back gesture / tap-outside); refused mid-flight. */
    @MainThread
    fun dismissHistoryDialog() {
        if (!historyActionPending.value) historyDialog.value = null
    }

    /**
     * Confirms the open dialog: `POST /fork` (navigate to the child session
     * via [ChatEvent.SessionSuperseded] — the parent is untouched, no window
     * seed) or `POST /rewind` (authoritative tail resync + jump to latest;
     * the hub also invalidates the window over SSE).
     */
    fun confirmHistoryAction() {
        val action = historyDialog.value ?: return
        if (!historyActionPending.compareAndSet(expect = false, update = true)) return
        scope.launch {
            when (action) {
                is PendingHistoryAction.ForkCurrent -> runHistoryFork(messageLocalId = null)
                is PendingHistoryAction.ForkAtMessage -> runHistoryFork(action.messageLocalId)
                is PendingHistoryAction.Rewind -> runHistoryRewind(action.messageLocalId)
            }
        }
    }

    /** Closes the rewind fallback ("fork here") dialog without acting. */
    @MainThread
    fun dismissRewindFallback() {
        rewindFallbackLocalId.value = null
    }

    /**
     * Confirms the rewind fallback: fork at the boundary the hub reported as
     * fork-safe (`ambiguous_native_boundary_fork_safe`) instead of rewinding.
     */
    fun confirmRewindFallback() {
        val messageLocalId = rewindFallbackLocalId.value ?: return
        if (!historyActionPending.compareAndSet(expect = false, update = true)) return
        scope.launch { runHistoryFork(messageLocalId) }
    }

    private fun historyRequestsAllowed(): Boolean {
        if (historyActionPending.value) return false
        val detail = currentDetail() ?: return false
        return detail.active && !detail.thinking && !terminalControlled(detail)
    }

    /**
     * `POST /fork` — on success the child session opens via
     * [ChatEvent.SessionSuperseded] (no window seed: the child loads its own
     * authoritative transcript; drafts stay with the parent, which still
     * exists). Failure closes the dialog and surfaces a typed notice.
     */
    private suspend fun runHistoryFork(messageLocalId: String?) {
        try {
            val response = withContext(workerContext) {
                api.forkConversation(sessionId, messageLocalId)
            }
            historyDialog.value = null
            rewindFallbackLocalId.value = null
            // Retained like every supersession: an in-flight fork can return
            // after the operator left the chat for the scratchlist route.
            emitSuperseded(response.sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            historyDialog.value = null
            rewindFallbackLocalId.value = null
            _events.tryEmit(ChatEvent.Notice(ChatNotice.ForkFailed(formatHistoryActionError(error))))
        } finally {
            historyActionPending.value = false
        }
    }

    /**
     * `POST /rewind` — on success force an authoritative tail resync (the
     * hub truncates server-side and also emits `messages-invalidated` over
     * SSE; the forced resync covers a racing/dropped event — web `onRefresh`)
     * and jump to the tail. 409 `ambiguous_native_boundary_fork_safe` opens
     * the "fork here" fallback dialog; a 500 `hydrateFailed` marks the
     * session diverged and surfaces a distinct notice, then reloads the
     * detail so the history gate closes on the flag the hub just wrote.
     */
    private suspend fun runHistoryRewind(messageLocalId: String) {
        try {
            withContext(workerContext) { api.rewindConversation(sessionId, messageLocalId) }
            historyDialog.value = null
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
            historyDialog.value = null
            when {
                error is ApiError && error.code == REWIND_FALLBACK_CODE ->
                    rewindFallbackLocalId.value = messageLocalId
                rewindHydrateFailed(error) -> {
                    _events.tryEmit(ChatEvent.Notice(ChatNotice.RewindDiverged))
                    // The hub persisted `conversationHistoryDiverged` without an
                    // SSE patch (`markConversationHistoryDiverged` only refreshes
                    // its own cache), so the cached detail would keep the Fork /
                    // Rewind row on screen — every tap a 409 — until an unrelated
                    // refresh. Roll forward to hub truth now.
                    reloadDetailBestEffort()
                }
                else ->
                    _events.tryEmit(ChatEvent.Notice(ChatNotice.RewindFailed(formatHistoryActionError(error))))
            }
        } finally {
            historyActionPending.value = false
        }
    }

    // ----------------------------------------------------------- queued bar --

    /**
     * Cancel one queued message: optimistic removal, `DELETE`; an `invoked`
     * answer means the agent already consumed it — ingest the authoritative
     * row as sent (web `useCancelQueuedMessage`). Errors restore the row.
     */
    fun cancelQueuedMessage(messageId: String) {
        scope.launch { cancelQueuedInternal(messageId) }
    }

    /** @return the cancel verdict: `"cancelled"`, `"invoked"`, or null on guard/error. */
    private suspend fun cancelQueuedInternal(messageId: String): String? {
        val store = awaitWindowStore()
        val row = store.state.value.messages.firstOrNull { it.id == messageId } ?: return null
        if (!canActOnQueuedRow(row)) return null
        if (!queuedOpPending.compareAndSet(expect = false, update = true)) return null
        val localId = row.localId ?: row.id
        store.removeMessage(localId)
        return try {
            val response = api.cancelMessage(sessionId, messageId)
            val invokedMessage = response.message
            if (response.status == "invoked" && invokedMessage != null) {
                store.appendOptimistic(invokedMessage.asWindowMessage(MessageStatus.Sent))
            } else if (response.status == "busy") {
                store.appendOptimistic(row.copy(status = MessageStatus.Indeterminate))
                runCatching { store.reconcileQueuedState() }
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
                    awaitWindowStore().removeMessage(messageId)
                    _events.tryEmit(ChatEvent.Notice(ChatNotice.CancelQueuedFailed("Message is no longer available")))
                } else if (response.status == "retry-unavailable") {
                    _events.tryEmit(ChatEvent.Notice(ChatNotice.CancelQueuedFailed("Delivery is still being resolved")))
                }
            } catch (error: Exception) {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.CancelQueuedFailed(error.message)))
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
            val preview = queuedPreview(row)
            val editText = preview.text.ifEmpty { preview.attachmentNames.joinToString(", ") }
            val restoredSchedule = ScheduleSend.computeEditPendingSchedule(row.wire.scheduledAt, now())
            val composerAtEdit = composerDraft.value.text
            when (cancelQueuedInternal(messageId)) {
                "cancelled" -> {
                    if (composerDraft.value.text == composerAtEdit) {
                        setComposerText(editText)
                    } else {
                        _events.tryEmit(ChatEvent.Notice(ChatNotice.QueuedEditKeptDraft))
                    }
                    // Check + restore as one critical section, serialized
                    // against picker picks and expiry timers by the same
                    // mutex the transitions hold.
                    scheduleMutex.withLock {
                        if (pendingScheduleRevision.get() != revisionAtEdit) return@withLock
                        if (restoredSchedule != null && attachments.items.value.isNotEmpty()) {
                            _events.tryEmit(ChatEvent.Notice(ChatNotice.QueuedEditScheduleDropped))
                        } else {
                            applyPendingScheduleLocked(restoredSchedule)
                        }
                    }
                }
                "invoked" -> _events.tryEmit(ChatEvent.Notice(ChatNotice.QueuedAlreadyDelivered))
                else -> Unit
            }
        }
    }

    /**
     * Steer one queued message into the active turn. Non-optimistic: the
     * `messages-consumed` event settles the row (web `useSteerQueuedMessage`);
     * an `invoked` answer reconciles a missed consume.
     */
    fun steerQueuedMessage(messageId: String) {
        scope.launch {
            val store = awaitWindowStore()
            val row = store.state.value.messages.firstOrNull { it.id == messageId } ?: return@launch
            if (!canActOnQueuedRow(row) || row.wire.scheduledAt != null) return@launch
            if (!queuedOpPending.compareAndSet(expect = false, update = true)) return@launch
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
                    else -> Unit // "steered": messages-consumed removes the row.
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _events.tryEmit(ChatEvent.Notice(ChatNotice.SteerFailed(error.message)))
            } finally {
                queuedOpPending.value = false
            }
        }
    }

    private fun canActOnQueuedRow(row: WindowMessage): Boolean {
        val hasServerEcho = row.localId == null || row.id != row.localId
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

    private fun buildQueuedRows(
        window: MessageWindowState,
        opPending: Boolean,
        thinking: Boolean,
    ): List<QueuedRowUi> {
        val queued = window.messages.filter { it.isQueuedForInvocation }
        // Web `sortQueuedMessages`: immediate first (submission order), then
        // scheduled by fire time.
        val sorted = queued.sortedWith(
            compareBy<WindowMessage> { it.wire.scheduledAt != null }
                .thenBy { it.wire.scheduledAt ?: it.createdAt },
        )
        return sorted.map { row ->
            val preview = queuedPreview(row)
            val hasServerEcho = row.localId == null || row.id != row.localId
            val canAct = hasServerEcho && !opPending
            QueuedRowUi(
                id = row.id,
                localId = row.localId,
                text = preview.text,
                attachmentNames = preview.attachmentNames,
                scheduledAt = row.wire.scheduledAt,
                canAct = canAct,
                canSteer = canAct && thinking && row.wire.scheduledAt == null
                    && row.status != MessageStatus.Indeterminate,
                indeterminate = row.status == MessageStatus.Indeterminate,
            )
        }
    }

    // ---------------------------------------------------------- permissions --

    /**
     * Apply one permission decision. Wire bodies match the web
     * `PermissionFooter`/`AskUserQuestionFooter`/`RequestUserInputFooter`
     * exactly; 404/409 from the hub mean the request already settled
     * elsewhere — surfaced as a benign [PermissionRowOverride.AlreadyHandled].
     */
    fun resolvePermission(requestId: String, action: PermissionAction) {
        if (permissionOverrides.value.containsKey(requestId)) return
        permissionOverrides.update { it + (requestId to PermissionRowOverride.Resolving) }
        scope.launch {
            try {
                when (action) {
                    PermissionAction.Deny -> api.denyPermission(sessionId, requestId)
                    PermissionAction.Abort -> {
                        api.denyPermission(sessionId, requestId, decision = "abort")
                        bridgedEventId.value = null
                    }
                    else -> api.approvePermission(sessionId, requestId, approveBody(requestId, action))
                }
                // Success: stay `Resolving`; the agentState patch clears the
                // pending request and the pipeline prunes the override.
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                if (error is ApiError && (error.status == 404 || error.status == 409)) {
                    permissionOverrides.update { it + (requestId to PermissionRowOverride.AlreadyHandled) }
                    _events.tryEmit(ChatEvent.Notice(ChatNotice.PermissionAlreadyHandled))
                } else {
                    permissionOverrides.update { it - requestId }
                    _events.tryEmit(ChatEvent.Notice(ChatNotice.PermissionRequestFailed(error.message)))
                }
                // Refresh session detail (`agentState.requests`) best-effort so a
                // permission that settled elsewhere or via a timed-out POST clears
                // even when SSE is down or lagged.
                scope.launch(workerContext) {
                    runCatching { sessionStore.loadSessionDetail(sessionId) }
                }
            }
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
        sendInFlight.value || configOpPending.value,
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
                    sessionStore.loadSessionDetail(sessionId)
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

    /** `POST /model` — null clears back to the agent default. */
    fun setModel(model: String?) {
        runConfigChange(
            optimistic = { it.copy(model = model) },
            call = { api.setModel(sessionId, model) },
        )
    }

    /**
     * Effort switch, flavor-routed: claude → `POST /effort`; codex/opencode →
     * `POST /model-reasoning-effort`. Null clears. Pi's rows toggle off by
     * posting null when the clicked row is already selected (web parity).
     */
    fun setEffort(effort: String?) {
        val usesReasoningEffort = currentFlavor() == "codex" || currentFlavor() == "opencode"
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

    /** Flavors whose config sheet needs a dynamic catalog fetch. */
    private val configCatalogFlavors = setOf("codex", "opencode", "grok", "pi", "cursor")

    /**
     * Fetch the session flavor's dynamic config catalogs (codex models +
     * efforts, opencode/grok reasoning-effort options, pi models, cursor
     * session+machine catalogs). One load per flavor: a failure leaves
     * `loadedFlavor` null so the next sheet open retries. OpenCode is the
     * exception — its effort options are model-scoped, so a loaded cache is
     * only reused while the session selection still matches the one it was
     * fetched for; a model switch (this client or another) refetches. An
     * OpenCode load in flight is likewise tied to its selection: a switch
     * while it is pending cancels it and fetches for the latest selection
     * right away, instead of letting the obsolete response land and leave
     * the section empty until the sheet is reopened. Other flavors are a
     * no-op (static/no catalog).
     */
    fun loadModelOptions() {
        val flavor = currentFlavor() ?: return
        if (flavor !in configCatalogFlavors) return
        val state = catalogs.value
        val key = flavor to if (flavor == "opencode") opencodeSelectionKey() else null
        if (state.loading) {
            if (configLoadKey == key) return
            configLoadJob?.cancel()
        }
        if (state.loadedFlavor == flavor && !state.loading) {
            // Selection-keyed reuse for opencode: a cache fetched for another
            // selection is stale — refetch instead of serving it (web polls
            // the same RPC until the effective model's options land).
            if (flavor != "opencode" || opencodeCacheIsCurrent(state)) return
        }
        configLoadKey = key
        catalogs.value = ConfigCatalogs(loading = true)
        configLoadJob = scope.launch {
            val loaded = when (flavor) {
                "codex" -> loadCodexCatalogs()
                "opencode" -> loadOpencodeCatalogs()
                "grok" -> loadGrokCatalogs()
                "pi" -> loadPiCatalogs()
                "cursor" -> loadCursorCatalogs()
                else -> ConfigCatalogs()
            }
            // Discard an obsolete result: a superseding load (new flavor or
            // OpenCode selection) owns the slot now, whether or not the
            // cancellation reached the transport in time.
            if (configLoadKey == key) catalogs.value = loaded
        }
    }

    /** The session's current OpenCode selection (null = Default). */
    private fun opencodeSelectionKey(): String? = currentDetail()?.model

    /**
     * The cached opencode efforts belong to the session's current selection
     * — true only while the selection they were fetched for equals it,
     * including Default-vs-explicit in either direction (web
     * `optionsAreCurrent`).
     */
    private fun opencodeCacheIsCurrent(state: ConfigCatalogs): Boolean =
        state.opencodeEffortsSelection == opencodeSelectionKey()

    private suspend fun loadCodexCatalogs(): ConfigCatalogs {
        val response = try {
            api.getSessionCodexModels(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.ModelsLoadFailed(error.message)))
            return ConfigCatalogs()
        }
        val models = response.models
        return if (response.success && models != null) {
            ConfigCatalogs(loadedFlavor = "codex", codexModels = models)
        } else {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.ModelsLoadFailed(response.error)))
            ConfigCatalogs()
        }
    }

    /**
     * Silent-hide on failure — the opencode section simply stays absent (web
     * parity). A response whose `currentModelId` still names the previous
     * model (a requested switch has not been applied by the backend yet)
     * describes the OLD model's variants: it is never cached. Instead the
     * loader polls with bounded budgets — mismatched until the switch
     * settles, empty/failed lists during discovery — mirroring
     * `useOpencodeReasoningEffortOptions`. When the budget runs out the
     * section simply stays hidden (`loadedFlavor` null, so the next sheet
     * open retries); nothing is marked permanently loaded on stale data.
     */
    private suspend fun loadOpencodeCatalogs(): ConfigCatalogs {
        val sessionModel = currentDetail()?.model
        var mismatchPolls = 0
        var discoveryPolls = 0
        while (true) {
            val response = try {
                api.getSessionOpencodeReasoningEffortOptions(sessionId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                return ConfigCatalogs()
            }
            val options = response.options
            // Web `targetModelId = data?.targetModelId ?? sessionModel`: the
            // model the options must describe for them to be current.
            val targetModel = response.targetModelId ?: sessionModel
            val mismatched = response.currentModelId != null &&
                targetModel != null &&
                response.currentModelId != targetModel
            when {
                response.success && !mismatched && !options.isNullOrEmpty() -> return ConfigCatalogs(
                    loadedFlavor = "opencode",
                    opencodeEfforts = options,
                    opencodeEffortsModel = targetModel,
                    opencodeEffortsSelection = sessionModel,
                )
                response.success && !mismatched ->
                    // Variant-less model or a transient empty list — bounded
                    // discovery polling, then hidden (web parity).
                    if (++discoveryPolls >= MAX_OPENCODE_EFFORT_DISCOVERY_POLLS) {
                        return ConfigCatalogs()
                    }
                mismatched ->
                    // The backend still reports the previous model (this
                    // includes a variant-less previous model with no options).
                    if (++mismatchPolls >= MAX_OPENCODE_EFFORT_MISMATCH_POLLS) {
                        return ConfigCatalogs()
                    }
                else ->
                    // success:false — retry within the discovery budget.
                    if (++discoveryPolls >= MAX_OPENCODE_EFFORT_DISCOVERY_POLLS) {
                        return ConfigCatalogs()
                    }
            }
            delay(OPENCODE_EFFORT_POLL_INTERVAL_MS)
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
     * Session catalog first (authoritative); the machine catalog merges in to
     * fill display names and extra CLI skus — its failure is tolerated (web
     * parity: `useCursorModelsForMachine` error only downgrades readiness).
     * Builds the two-level [CursorModelGroup] rows rendered by the Cursor
     * model picker in [SessionConfigSheet].
     */
    private suspend fun loadCursorCatalogs(): ConfigCatalogs {
        val session = try {
            api.getSessionCursorModels(sessionId)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.ModelsLoadFailed(error.message)))
            return ConfigCatalogs()
        }
        val sessionModels = session.availableModels
        if (!session.success || sessionModels == null) {
            _events.tryEmit(ChatEvent.Notice(ChatNotice.ModelsLoadFailed(session.error)))
            return ConfigCatalogs()
        }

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
        val machineModels = if (machine?.success == true) machine.availableModels.orEmpty() else emptyList()
        val machineSkus = if (machine?.success == true) machine.cliModelSkus.orEmpty() else emptyList()
        val mergedAvailable = CursorModels.mergeSessionModels(
            primary = sessionModels,
            secondary = machineModels,
            currentWireId = session.currentModelId ?: currentDetail()?.model,
        )
        val mergedSkus = CursorModels.mergeCliSkus(
            machineSkus,
            session.cliModelSkus.orEmpty(),
        )
        return ConfigCatalogs(
            loadedFlavor = "cursor",
            cursorModelGroups = CursorModelCatalog.groups(mergedAvailable, mergedSkus),
        )
    }

    private fun runConfigChange(optimistic: (Session) -> Session, call: suspend () -> Unit) {
        if (!configOpPending.compareAndSet(expect = false, update = true)) return
        sessionStore.updateDetailLocal(sessionId, optimistic)
        scope.launch {
            try {
                call()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                // Roll back by rolling forward to server truth (an SSE patch
                // may have moved other fields since the optimistic write).
                runCatching { sessionStore.loadSessionDetail(sessionId) }
                _events.tryEmit(ChatEvent.Notice(ChatNotice.ConfigUpdateFailed(error.message)))
            } finally {
                configOpPending.value = false
            }
        }
    }

    private fun buildConfigUi(
        detail: Session?,
        summary: SessionSummary?,
        catalogs: ConfigCatalogs,
    ): SessionConfigUi {
        val flavor = detail?.metadata?.flavor ?: summary?.metadata?.flavor
        val model = detail?.model
        val modelOptions: List<CatalogOption>?
        var modelOptionsLoading = false
        var cursorModelGroups: List<CursorModelGroup>? = null
        var effort: String? = null
        var effortOptions: List<CatalogOption>? = null
        var serviceTier: String? = null
        var fastModeAvailable = false

        when (flavor) {
            "claude" -> {
                modelOptions = ModelCatalog.claudeModelOptions(model)
                effort = detail?.effort
                effortOptions = ModelCatalog.claudeEffortOptions(effort)
            }
            "codex" -> {
                val models = if (catalogs.loadedFlavor == "codex") catalogs.codexModels else null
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
                // Web `getEffectiveCodexServiceTier`: an explicit session
                // override decides, else the active catalog model's
                // `defaultServiceTier` (e.g. priority accounts show Fast
                // selected even with no override — passing the raw null here
                // would wrongly render Standard with Fast disabled).
                serviceTier = SessionConfigSections.effectiveServiceTier(detail?.serviceTier, model, models)
            }
            "opencode" -> {
                modelOptions = null // Model picker stays create-form only.
                effort = detail?.modelReasoningEffort
                // Options cached for another model (a switch landed after the
                // load — from this client or another) are stale: hide them
                // until the refetch for the new model lands (web filters
                // mismatched responses the same way).
                val effortsCurrent = catalogs.loadedFlavor == "opencode" && opencodeCacheIsCurrent(catalogs)
                effortOptions = if (effortsCurrent) {
                    SessionConfigSections.opencodeReasoningEffortOptions(effort, catalogs.opencodeEfforts)
                } else {
                    null
                }
            }
            "grok" -> {
                modelOptions = null
                effort = detail?.effort
                effortOptions = if (catalogs.loadedFlavor == "grok") {
                    SessionConfigSections.grokReasoningEffortOptions(catalogs.grokEfforts)
                } else {
                    null
                }
            }
            "pi" -> {
                modelOptions = null
                effort = detail?.effort
                val piModels = if (catalogs.loadedFlavor == "pi") catalogs.piModels else null
                effortOptions = SessionConfigSections.piThinkingOptions(
                    effort,
                    piModels?.let {
                        SessionConfigSections.piSelectedModel(it, model, detail?.metadata?.piSelectedModel)
                    },
                )
            }
            "cursor" -> {
                modelOptions = emptyList()
                modelOptionsLoading = catalogs.loading
                cursorModelGroups = if (catalogs.loadedFlavor == "cursor") catalogs.cursorModelGroups else null
            }
            else -> modelOptions = null // Generic fallback: hide the picker.
        }

        return SessionConfigUi(
            flavor = flavor,
            active = detail?.active ?: summary?.active ?: false,
            controlledByUser = terminalControlled(detail),
            permissionMode = detail?.permissionMode,
            // Session-aware gating (web getPermissionModesForSession): agy
            // auto appears only when the session's running ACP build advertises it.
            permissionModes = PermissionModes.forSession(
                flavor,
                detail?.takeIf { it.active }?.metadata?.agyAvailableModes,
            ),
            model = model,
            modelOptions = modelOptions,
            modelOptionsLoading = modelOptionsLoading,
            cursorModelGroups = cursorModelGroups,
            effort = effort,
            effortOptions = effortOptions,
            serviceTier = serviceTier,
            fastModeAvailable = fastModeAvailable,
        )
    }

    // ------------------------------------------------------------- internals --

    private suspend fun awaitWindowStore(): MessageWindowStore =
        windowStore.filterNotNull().first()

    private fun currentDetail(): Session? =
        sessionStore.currentDetail(sessionId)

    private fun currentFlavor(): String? =
        currentDetail()?.metadata?.flavor
            ?: sessionStore.sessions.value.firstOrNull { it.id == sessionId }?.metadata?.flavor

    private class SessionLiveState(val active: Boolean, val thinking: Boolean)

    private fun currentSessionState(): SessionLiveState {
        val detail = currentDetail()
        if (detail != null) return SessionLiveState(detail.active, detail.thinking)
        val summary = sessionStore.sessions.value.firstOrNull { it.id == sessionId }
        return SessionLiveState(summary?.active ?: false, summary?.thinking ?: false)
    }

    private fun sessionStateFlow() = combine(
        sessionStore.sessionDetail(sessionId),
        summaryFlow(),
    ) { detail, summary ->
        SessionLiveState(
            active = detail?.active ?: summary?.active ?: false,
            thinking = detail?.thinking ?: summary?.thinking ?: false,
        )
    }

    private fun summaryFlow() = sessionStore.sessions
        .map { list -> list.firstOrNull { it.id == sessionId } }
        .distinctUntilChanged()

    private suspend fun restoreDraft() {
        if (draftReady.isCompleted) return
        try {
            val draft = drafts?.load(sessionId)
            if (composerDraft.value.text.isEmpty() && draft != null) replaceComposerTextRaw(draft)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // Ordinary chat remains usable when local draft storage fails.
        } finally {
            draftReady.complete(Unit)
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
            permissionOverrides = values[5] as Map<String, PermissionRowOverride>,
            translateInputByDefault = values[6] as Boolean,
            historyActionPending = values[7] as Boolean,
        )
    }

    // ------------------------------------------------------------- pipeline --

    private fun initialState() = ChatUiState(
        sessionId = sessionId,
        header = ChatHeaderUi(title = sessionId.take(8), subtitle = null, active = false, thinking = false),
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

    private fun applyLiveText(event: EngineEvent) {
        if (event is EngineEvent.Handshake) {
            if (liveText.value.streams.isEmpty()) return
            liveText.update(LiveText::markStale)
            updateLiveTextLater(LiveText::removeStale)
            return
        }
        when (val sync = (event as EngineEvent.Sync).event) {
            is SyncEvent.MessageDelta -> if (sync.sessionId == sessionId) liveText.update { it.apply(sync) }
            is SyncEvent.MessageDeltaEnd -> if (sync.sessionId == sessionId) liveText.update { it.end(sync.streamId) }
            is SyncEvent.MessageReceived -> if (sync.sessionId == sessionId) {
                val replaced = completedLiveStreamIds(sync.message.content)
                if (liveText.value.streams.any { it.id in replaced }) {
                    updateLiveTextLater { live -> replaced.fold(live, LiveText::end) }
                }
            }
            else -> Unit
        }
    }

    /**
     * The transcript hides live text in the same update that shows its
     * message. This removes what is left, also when the window has no place
     * for that message.
     */
    private fun updateLiveTextLater(change: (LiveText) -> LiveText) {
        scope.launch {
            delay(LIVE_TEXT_CLEANUP_MS)
            liveText.update(change)
        }
    }

    private fun buildUiState(inputs: PipelineInputs, live: LiveText): ChatUiState {
        // Live text changes up to ten times a second; the stored part is reused.
        val stored = storedState?.takeIf { storedInputs == inputs }
            ?: buildStoredState(inputs).also { storedInputs = inputs; storedState = it }
        // Only a new message or a new stream changes this, not the text itself.
        val streamIds = live.streams.map { it.id }
        if (replacedIn !== inputs.window || replacedOf != streamIds) {
            replacedIn = inputs.window
            replacedOf = streamIds
            replaced = live.replacements(inputs.window.messages)
        }
        adoptLiveRows(replaced, stored.blocks)
        // A trimmed window ends before the newest messages, so live text
        // would follow the wrong row.
        val streams = if (inputs.window.requiresLatestReset) emptyList()
            else live.streams.filter { it.id !in replaced && it.text.isNotEmpty() }
        if (streams != liveStreams) {
            liveStreams = streams
            liveBlocks = streams.map(LiveTextStream::toBlock)
        }
        // Also without a change, so that the cache lets go of the previous version.
        markdownCache.prepareLive(streams.map { it.text })
        return stored.copy(
            liveBlocks = liveBlocks,
            liveRowIds = liveRowIds,
            isInitialLoading = stored.isInitialLoading && liveBlocks.isEmpty(),
            loadFailed = stored.loadFailed && liveBlocks.isEmpty(),
        )
    }

    /**
     * Claude's message ids differ from its stream ids. The message takes over
     * the live row, with its reading position and its open reasoning panel.
     */
    private fun adoptLiveRows(replaced: Map<String, String>, blocks: List<VisibleChatBlock>) {
        for (live in liveBlocks) {
            val messageId = replaced[live.stableId] ?: continue
            val block = blocks.firstOrNull {
                it.contentKind == live.contentKind && it.stableId.startsWith("$messageId:") && it.stableId !in liveRowIds
            } ?: continue
            val ids = blocks.mapTo(HashSet()) { it.stableId }
            liveRowIds = liveRowIds.filterKeys { it in ids } + (block.stableId to live.stableId)
        }
    }

    private fun buildStoredState(inputs: PipelineInputs): ChatUiState {
        val window = inputs.window

        // Queued-not-yet-invoked rows belong to the composer bar, not the
        // thread — shared predicate with the window store, like the web.
        val visibleMessages = window.messages.filter { !it.isQueuedForInvocation }

        val normalized = ArrayList<NormalizedMessage>(visibleMessages.size)
        val seen = HashSet<String>(visibleMessages.size * 2)
        for (message in visibleMessages) {
            if (!seen.add(message.id)) continue
            val cached = normalizeCache[message.id]
            if (cached != null && cached.source === message) {
                cached.normalized?.let(normalized::add)
                continue
            }
            // Re-attach the window row's client-side status after normalizing
            // the bare wire (web parity: `normalize.ts` copies `message.status`
            // onto the normalized row). Without this, failed sends never render
            // as failed and tap-to-retry can't trigger. Memo-safe: status
            // changes always allocate a new row instance (B-M2c contract).
            val bare = normalizeDecryptedMessage(message.wire)
            val rowStatus = message.status
            val next = if (bare is NormalizedMessage.User && rowStatus != null) {
                bare.copy(status = rowStatus.wire)
            } else {
                bare
            }
            normalizeCache[message.id] = NormalizeCacheEntry(message, next)
            next?.let(normalized::add)
        }
        normalizeCache.keys.retainAll(seen)

        val agentState = inputs.detail?.agentState
        val reduced = reduceChatBlocks(normalized, agentState)
        // Derived before projection: the visible blocks below drop tool
        // results and children, but the status derivation needs both.
        val sessionStatus = buildSessionStatusData(
            goal = reduced.latestGoal,
            tasks = inputs.detail?.todos,
            blocks = reduced.blocks,
            messages = normalized,
            backgroundTaskCount = inputs.detail?.backgroundTaskCount,
            backgroundTasks = inputs.detail?.backgroundTasks,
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
        val visibleBlocks = buildVisibleChatBlocks(
            filterEmptyReasoning(reduced.blocks),
            ToolGroupingOptions(hasMoreMessages = window.hasMore, previousGroups = previousGroups),
        )
        previousGroups = visibleBlocks.filterIsInstance<ToolGroupBlock>()
        inspection.update(visibleBlocks, window.epoch)
        val sources = visibleBlocks.mapNotNull { block ->
            when (block) {
                is AgentTextBlock -> block.text
                is AgentReasoningBlock -> block.text
                is ToolCallBlock -> planProposalMarkdown(block.tool)
                else -> null
            }
        }.toSet()
        // buildStoredState runs on pipelineDispatcher, before these rows reach UI.
        markdownCache.prepare(sources - previousMarkdownSources)
        previousMarkdownSources = sources

        prunePermissionOverrides(agentState, inputs.permissionOverrides)

        val isEmpty = visibleBlocks.isEmpty()
        // syncGeneration 0 = no tail sync has even begun (the moment between
        // open and syncTail) — still "loading", never a flash of empty state.
        val syncSettled = !window.isSyncingTail && window.syncGeneration > 0
        val flavor = inputs.detail?.metadata?.flavor ?: inputs.summary?.metadata?.flavor
        // Composer-strip context readout rides the session-level usage
        // projection; the window falls back to a flavor/model estimate when
        // the usage signal omits one.
        val contextUsage = ContextUsage.indicator(
            usage = reduced.latestUsage,
            sessionModel = inputs.detail?.model,
            flavor = flavor,
        )
        return ChatUiState(
            sessionId = sessionId,
            header = buildHeader(inputs),
            flavor = flavor,
            basePath = inputs.detail?.metadata?.path ?: inputs.summary?.metadata?.path,
            blocks = transcriptProjection.project(visibleBlocks),
            messageAggregates = aggregateResponseGroups(visibleBlocks),
            processSteps = visibleBlocks.filterIsInstance<ToolCallBlock>().filter(::opensToolProcess)
                .associate { it.id to it.children.size },
            permissionOverrides = inputs.permissionOverrides,
            hasMore = window.hasMore,
            isLoadingOlder = window.isLoadingMore,
            isSyncingTail = window.isSyncingTail,
            isInitialLoading = isEmpty && !syncSettled && window.warning == null,
            loadFailed = isEmpty && syncSettled &&
                (window.warning != null || inputs.detailLoadFailed),
            warning = window.warning,
            tailRevision = window.tailRevision,
            historyVersion = window.historyVersion,
            messagesVersion = window.messagesVersion,
            requiresLatestReset = window.requiresLatestReset,
            readThroughRevision = window.readThroughRevision,
            renderedReadState = SessionReadState.merge(inputs.detail?.readState, inputs.summary?.readState),
            contextUsage = contextUsage,
            shareTurnInfo = buildShareTurnInfo(inputs),
            historyGate = buildHistoryGate(inputs, visibleBlocks),
            sessionStatus = sessionStatus,
            teamRoster = teamRoster,
            conversationOutline = outlineItems,
        )
    }

    /**
     * Session-level fork/rewind availability (web `MessageActions` gating):
     * capabilities from the session detail, per-message boundary flags from
     * `metadata.conversationHistoryPoints`, and the latest completed
     * boundary computed over the visible blocks. Locked while thinking or
     * while a history RPC is in flight (`actionsLocked`); unavailable for
     * inactive, terminal-controlled, or history-diverged sessions. All-off
     * when the flavor reports no conversation-history capabilities.
     *
     * The current boundary is only computed from a window that reaches the
     * live tail; while older pages are browsed (newer rows trimmed,
     * `requiresLatestReset`) the remembered one is reused only while the
     * tail revision still matches — see [resolveLatestBoundaryKeyForView].
     */
    private fun buildHistoryGate(inputs: PipelineInputs, visibleBlocks: List<VisibleChatBlock>): ChatHistoryGate {
        val detail = inputs.detail ?: return ChatHistoryGate()
        val metadata = detail.metadata ?: return ChatHistoryGate()
        val capabilities = metadata.capabilities?.conversationHistory
        val forkCurrent = capabilities?.forkCurrent == true
        val forkAtMessage = capabilities?.forkAtMessage == true
        val rewindToMessage = capabilities?.rewindToMessage == true
        if (!forkCurrent && !forkAtMessage && !rewindToMessage) {
            return ChatHistoryGate()
        }
        val window = inputs.window
        rememberedTailBoundary = resolveLatestBoundaryKeyForView(
            atLiveTail = window.viewMode == MessageViewMode.Tail && !window.requiresLatestReset,
            visibleBlocks = visibleBlocks,
            currentTailBoundaryKey = findLatestCompletedBoundaryKey(
                blocks = visibleBlocks,
                isRunning = detail.thinking,
                activeTurnStartedAt = detail.activeTurnStartedAt,
            ),
            remembered = rememberedTailBoundary,
            tailRevision = window.tailRevision,
            sessionId = sessionId,
        )
        return ChatHistoryGate(
            forkCurrent = forkCurrent,
            forkAtMessage = forkAtMessage,
            rewindToMessage = rewindToMessage,
            historyPoints = metadata.conversationHistoryPoints ?: emptyMap(),
            latestBoundaryKey = rememberedTailBoundary?.key,
            // Web `isConversationHistoryBlocked`: the hub refuses fork/rewind
            // (`assertConversationHistoryIdle`) while the transcript is diverged
            // or a Claude rewind intent is still pending.
            available = detail.active &&
                !terminalControlled(detail) &&
                metadata.conversationHistoryDiverged != true &&
                metadata.claudeRewind !is JsonObject,
            locked = detail.thinking || inputs.historyActionPending,
        )
    }

    // Web's assistant-ui drops blank reasoning parts; hide them before native
    // presentation too, including in nested agent processes.
    private fun filterEmptyReasoning(blocks: List<ChatBlock>): List<ChatBlock> =
        blocks.filterNot { it is AgentReasoningBlock && it.text.isBlank() }.onEach { block ->
            if (block is ToolCallBlock && block.children.isNotEmpty()) {
                block.children = filterEmptyReasoning(block.children)
            }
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
        val machineLabel = machineDisplayName(inputs)
        val worktree = (detail?.metadata?.worktree ?: summary?.metadata?.worktree)
            ?.let { it.name.ifBlank { it.branch } }
        val subtitle = listOfNotNull(flavor?.let(Flavors::label), machineLabel, worktree)
            .takeIf { it.isNotEmpty() }
            ?.joinToString(" · ")

        return ChatHeaderUi(
            title = title,
            subtitle = subtitle,
            flavor = flavor,
            name = detail?.metadata?.name ?: summary?.metadata?.name,
            active = detail?.active ?: summary?.active ?: false,
            thinking = detail?.thinking ?: summary?.thinking ?: false,
            translateInput = effectiveTranslateInput(detail?.metadata?.translateInput, inputs.translateInputByDefault),
            terminalSupported = detail?.metadata?.capabilities?.terminal ?: true,
            agentPty = detail?.metadata?.startingMode == "pty",
        )
    }

    /** Detail title cascade; null when the metadata carries nothing usable. */
    private fun detailTitle(detail: Session): String? {
        val metadata = detail.metadata ?: return null
        metadata.name?.takeIf { it.isNotEmpty() }?.let { return it }
        metadata.summary?.text?.takeIf { it.isNotEmpty() }?.let { return it }
        return metadata.path.split('/').lastOrNull { it.isNotEmpty() }
    }

    /** Display name of the machine a session runs on; null when unknown. */
    private fun machineDisplayName(inputs: PipelineInputs): String? {
        val detail = inputs.detail
        val summary = inputs.summary
        val machineId = detail?.metadata?.machineId ?: summary?.metadata?.machineId
        return machineId?.let { id ->
            val metadata = inputs.machines.firstOrNull { it.id == id }?.metadata
            metadata?.displayName?.takeIf { it.isNotBlank() } ?: metadata?.host ?: id.take(8)
        }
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

    companion object {
        /** Web-equivalent render batching for the pipeline (the "sample(100ms)"). */
        internal const val PIPELINE_INTERVAL_MS: Long = 100

        private const val LIVE_TEXT_CLEANUP_MS: Long = 1_500

        internal const val DRAFT_SAVE_DEBOUNCE_MS: Long = 300

        /** Cold-open auto-retry exponential backoff ladder: 2s / 4s / 8s / 16s / 30s. */
        val DEFAULT_COLD_OPEN_RETRY_DELAYS_MS: List<Long> = listOf(
            2_000L,
            4_000L,
            8_000L,
            16_000L,
            30_000L,
        )

        /**
         * OpenCode effort-option refresh (web
         * `useOpencodeReasoningEffortOptions`): while the backend still
         * reports the previous model's options (a switch has not settled),
         * poll at 1s — bounded so an idle session that never turns again
         * does not poll forever.
         */
        const val OPENCODE_EFFORT_POLL_INTERVAL_MS: Long = 1_000
        const val MAX_OPENCODE_EFFORT_MISMATCH_POLLS = 60
        const val MAX_OPENCODE_EFFORT_DISCOVERY_POLLS = 10

        fun Exception.isSessionInactive(): Boolean =
            this is ApiError && status == 409 && code == "session_inactive"

        /**
         * Codex-style approval UX (`PermissionFooter.isCodexSession`): codex
         * family or cursor flavor, or a codex-dialect tool name.
         */
        fun isCodexPermissionUx(flavor: String?, toolName: String?): Boolean =
            // A Cursor plan proposal is a one-shot Allow/Deny.
            toolName != "CursorCreatePlan" && (
                Flavors.isCodexFamily(flavor) ||
                    flavor == "cursor" ||
                    toolName?.let { name ->
                        name.startsWith("Codex") || name.startsWith("Gemini") ||
                            name.startsWith("OpenCode") || name.startsWith("Copilot") ||
                            name.startsWith("Cursor")
                    } == true
                )
    }
}
