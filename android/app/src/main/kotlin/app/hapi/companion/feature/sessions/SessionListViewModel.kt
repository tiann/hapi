package app.hapi.companion.feature.sessions

import app.hapi.companion.feature.chat.ForkPreviewErrorUi
import app.hapi.data.api.ApiError
import app.hapi.data.api.ChatSessionApi
import app.hapi.data.sse.ConnectionState
import app.hapi.data.store.BotArchiveAfterRemoval
import app.hapi.data.store.BotHomeChatGuard
import app.hapi.data.store.BotListState
import app.hapi.data.store.BotStore
import app.hapi.data.store.LastSeenState
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.mergeMachineLabels
import app.hapi.data.store.SessionListStore
import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.companion.feature.settings.PinInProgressMode
import app.hapi.protocol.chat.ForkPreviewView
import app.hapi.protocol.chat.buildForkPreviewView
import app.hapi.protocol.wire.BOUNDARY_MOVED_CODE
import app.hapi.protocol.wire.ForkPreviewResponse
import app.hapi.protocol.wire.SessionListForkMode
import app.hapi.protocol.wire.listForkMode
import app.hapi.protocol.wire.AgentAvailabilityResponse
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.CreateBotRequest
import app.hapi.protocol.wire.CursorChatStoreStatus
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.GithubPrExternalRef
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.PrChipDisplayProfile
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.sortSessionSummaries
import java.time.ZoneId
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Sessions whose metadata carries no machine id group under this filter id. */
const val UNKNOWN_MACHINE_ID: String = "__unknown__"

/**
 * One rendered list row: the summary plus everything derived for display
 * (the web's `SessionRowSummary`). The row draws the summary's own state —
 * unread, work, requests, todos, jobs — straight off [summary].
 */
data class SessionRowUi(
    val summary: SessionSummary,
    /** `getSessionTitle` port: name → summary text → path tail → id prefix. */
    val title: String,
    /**
     * `getSessionProjectLabel(getSessionProjectPath(metadata))`: the last two
     * segments of the repository path — the worktree's base path, else the
     * session path. It is the line under the title of a row outside a
     * directory group (web `projectLabel`); a row inside a group carries no
     * project, its header already names it. Null names "Other", as on web.
     */
    val projectLabel: String?,
    /**
     * `getWorktreeSessionLabel`: the worktree's name, else the last segment
     * of its path. The one line a directory-grouped row can have under its
     * title; null outside a worktree.
     */
    val worktreeLabel: String?,
    /** Raw flavor id (`claude`, `codex`, …); resolve labels via the catalog. */
    val flavor: String?,
    val unread: Boolean,
    /**
     * The machine's filter label — present only when several machines are
     * known and no machine filter is active, when naming it disambiguates
     * (web `machineLabel`).
     */
    val machine: MachineFilterUi? = null,
    /**
     * Message-content hit for this row (web `SessionRowSummary`'s snippet
     * line and jump target): present only while a content search is settled.
     * The b version opens the chat at [ContentHitUi.messageId] with
     * [ContentHitUi.messageQuery].
     */
    val contentHit: ContentHitUi? = null,
    /**
     * A reopen is in flight for this row (web `restoring`): its trailing time
     * gives way to a spinner, its menu's Reopen waits, and its directory
     * group stays open so the spinner is seen.
     */
    val reopening: Boolean = false,
) {
    val id: String get() = summary.id
    val presence: SessionPresence get() = SessionPresence.of(summary)

    /** Only a running job is shown; finished ones leave no trace on the row. */
    val runningJob: AttachedJob? get() = summary.runningAttachedJob
}

/** Work that outlives the agent (tiann/hapi#1404); web `hasRunningAttachedJob`. */
val SessionSummary.runningAttachedJob: AttachedJob?
    get() = attachedJob?.takeIf { it.isRunning }

/**
 * The lifecycle values that mean a CLI still owns the session (web
 * `isLiveLifecycleState`): `running` while it is a live working session,
 * `idle` once the hub has observed keepalives with no agent progress for
 * the configured window. `archived` means the session is closed.
 */
fun isLiveLifecycleState(state: String?): Boolean = state == "running" || state == "idle"

/**
 * The archive affordance's gate (web `canArchive`): a session the hub still
 * considers live — its transport connected, or an agent-lifecycle value that
 * means a CLI still owns it.
 */
fun isSessionArchivable(summary: SessionSummary): Boolean =
    summary.active || isLiveLifecycleState(summary.metadata?.lifecycleState)

/**
 * The archive affordance's *second* gate (web `archiveNeedsConfirmation`, P6z):
 * archiving stops an agent, so a conversation that is replying, waiting on an
 * approval or running background work still goes through the confirmation even
 * when the operator reaches for the row-end button instead of the menu. A
 * conversation a bot lives in is the fourth condition, and it is the caller's
 * (it needs the bot list, `botOwningSession`).
 */
fun sessionArchiveNeedsConfirmation(summary: SessionSummary): Boolean =
    summary.thinking || summary.pendingRequestsCount > 0 || summary.backgroundTaskCount > 0

/**
 * The agent icon's presence badge (web `SessionRowSummary`): work running —
 * a turn, background tasks, a tool call the hub sees in the tail — is a
 * solid mark; connected and waiting is a ring; stopped or archived, a power
 * mark. A running attached job is not presence: it has its own line.
 * [Background] only tells the spinner's name apart ("background tasks
 * running"); it wears the working mark.
 */
enum class SessionPresence {
    Working,
    Background,
    Waiting,
    Stopped;

    val pulses: Boolean get() = this == Working || this == Background

    companion object {
        /** Web `presence`: `hasForegroundWork`, else background-only, else connected, else stopped. */
        fun of(summary: SessionSummary): SessionPresence {
            val foreground = summary.active && (summary.thinking || summary.derivedToolWork == true)
            return when {
                foreground -> Working
                summary.active && summary.backgroundTaskCount > 0 -> Background
                summary.active -> Waiting
                else -> Stopped
            }
        }
    }
}

/**
 * Web "Show" filter. Archived means not connected: closed sessions and ones
 * whose CLI went away. A running attached job keeps an idle session under
 * Active and out of Archived (web #1404 exception).
 */
enum class SessionListStatus(val storageKey: String) {
    All("all"),
    Active("active"),
    Archived("archived");

    fun includes(summary: SessionSummary): Boolean {
        val live = summary.active || summary.runningAttachedJob != null
        return when (this) {
            All -> true
            Active -> live
            Archived -> !live
        }
    }

    companion object {
        /** Unknown/corrupt stored values degrade to [All] (web `STATUSES.includes` guard). */
        fun fromStorageKey(raw: String?): SessionListStatus = entries.firstOrNull { it.storageKey == raw } ?: All
    }
}

data class MachineFilterUi(
    /** Machine id or [UNKNOWN_MACHINE_ID]. */
    val id: String,
    val label: String,
    val sessionCount: Int,
    val unnamed: Boolean = false,
    /** Runner-reported CPU/RAM/load/disk, null when absent or the machine is unknown. */
    val health: MachineHealthUi.Presentation? = null,
)

/**
 * The "Has scratchlist" lens's read of the hub (web
 * `useScratchlistSessionIds`: `isLoading` + `error` + the ids). The lens is
 * only read while it is on, so the states say what the list may draw:
 *
 * - [Idle] — the lens is off (or the hub offers no such read): nothing is
 *   filtered and nothing is said.
 * - [Loading] — the read is in flight: the list draws no rows and a quiet
 *   line, never the "no matches" empty state (the ids are not known yet, so
 *   "nothing matches" would be a lie).
 * - [Failed] — the read failed: same, with the reason and a retry.
 * - [Ready] — the ids; the lens filters by them.
 *
 * A hub switch starts a new ViewModel, so this resets with it; switching the
 * lens off resets it too, and switching it back on reads again.
 */
sealed interface ScratchlistStatus {
    data object Idle : ScratchlistStatus
    data object Loading : ScratchlistStatus
    data object Failed : ScratchlistStatus
    data class Ready(val sessionIds: Set<String>) : ScratchlistStatus

    /** The ids, when the read has settled with an answer. */
    val ids: Set<String>
        get() = (this as? Ready)?.sessionIds ?: emptySet()

    /** True while the lens cannot know what to show — loading or failed. */
    val isPending: Boolean
        get() = this is Loading || this is Failed
}

/**
 * One rendered list section, in the web's order: sessions pinned everywhere,
 * the "in progress" section when the pin-in-progress view is on, then the
 * directory groups (or, ungrouped, the plain body) — and, last, the
 * [ACTION_ONLY] headers of directories whose every session floated away.
 */
enum class SessionSectionKind { PINNED, IN_PROGRESS, RECENT, DIRECTORY, ACTION_ONLY }

/** One bucket of the in-progress section: its rows, in list order. */
data class SessionBucketUi(val kind: RunningBucket, val rows: List<SessionRowUi>)

data class SessionSectionUi(
    val kind: SessionSectionKind,
    /** The section's rows, in the order it draws them ([SessionSectionKind.ACTION_ONLY] has none). */
    val rows: List<SessionRowUi>,
    /** [SessionSectionKind.DIRECTORY] / [SessionSectionKind.ACTION_ONLY] header — the group display name (suffixed with machine label in multi-machine view). */
    val title: String? = null,
    /** The group's own name without the machine-label suffix, for pre-filling rename. */
    val displayName: String? = null,
    /** The group key (`machineId::directory`); drives toggling, and the action-only header's copy path / new session. */
    val key: String? = null,
    /**
     * The section's fold as the header renders it: [SessionSectionKind.DIRECTORY]
     * through web `isGroupCollapsed` (an action-only header never folds), the
     * [SessionSectionKind.PINNED] / [SessionSectionKind.IN_PROGRESS] sections
     * through their own saved fold. Always false while a filter is on — a
     * filtered list shows what it filtered for.
     */
    val collapsed: Boolean = false,
    /** [SessionSectionKind.IN_PROGRESS]: its buckets — jobs, working, pending — each only when it has rows. */
    val buckets: List<SessionBucketUi> = emptyList(),
)

data class SessionListUiState(
    val rows: List<SessionRowUi>,
    /** Sections the screen renders (same rows as [rows], regrouped). */
    val sections: List<SessionSectionUi> = emptyList(),
    /** Choices for the filter sheet, derived from all sessions. */
    val machineFilters: List<MachineFilterUi>,
    /** `null` = All. Always one of [machineFilters] ids (stale picks fall back). */
    val activeMachineFilter: String?,
    /**
     * The single machine's own row (web `singleMachineItem`): with one machine
     * there is nothing to filter, but its name, session count and health still
     * belong on the list. Null with several machines (the chips filter
     * instead) and with none. A machine that has no sessions yet still shows,
     * counted 0, so a fresh pair says its health rather than nothing (#1259).
     */
    val machineSummary: MachineFilterUi? = null,
    val isRefreshing: Boolean,
    /** True once either the snapshot or a refresh produced a list. */
    val hasLoaded: Boolean,
    /** Last refresh failed — show the offline banner over snapshot data. */
    val isOffline: Boolean,
    /** Groups floated to the top by the user (web `groupSettings.pinned`), for the group menu's wording. */
    val groupPinnedKeys: Set<String> = emptySet(),
    /** Live search-box text; blank = no filtering/ranking. */
    val searchQuery: String = "",
    /** Transient unread lens (web parity: not a persisted preference). */
    val showUnreadOnly: Boolean = false,
    /** Transient active-only lens (web: persisted display pref; P2 wires persistence). */
    val showActiveOnly: Boolean = false,
    /** "Pin in-progress sessions" (Display settings; off by default): the In-progress section floats work above the groups. */
    val pinInProgress: Boolean = false,
    /** Three-state pin-in-progress mode (`off | jobs | all`). */
    val pinInProgressMode: PinInProgressMode = PinInProgressMode.OFF,
    /** Keep unread sessions visible beyond the preview limit (web default `true`). */
    val keepUnreadSessionsVisible: Boolean = true,
    /** Compact row presentation (smaller icon, tighter padding, no subtitle line). */
    val compactRows: Boolean = false,
    /** Show corner presence badge on session avatar (web default `true`). */
    val showPresenceBadge: Boolean = true,
    /** Directory-grouped layout (web is always grouped; Android keeps flat as the toggle-off state). */
    val grouped: Boolean = SessionDisplayPrefs.DEFAULT_GROUPED,
    /** Unread sessions on this hub (drives the mark-all-read affordance). */
    val unreadCount: Int = 0,
    /** Hub advertises the AI title-suggestion endpoint (health capability). */
    val titleSuggestionAvailable: Boolean = false,
    /** Hub `githubPrAwareness.enabled` (shows PR chips & Link PR menu actions). */
    val githubPrAwarenessEnabled: Boolean = false,
    /** Hub `prChipDisplay` profile overrides. */
    val prChipDisplay: PrChipDisplayProfile? = null,
    /** Transient date-range lens (web `customStart`/`customEnd` `useState`); null = off, never persisted. */
    val dateRange: SessionDateRange? = null,
    /** Transient "Show" filter; the open session always stays listed. */
    val statusFilter: SessionListStatus = SessionListStatus.All,
    /** Transient unread lens; the open session always stays listed. */
    val unreadOnly: Boolean = false,
    /**
     * Transient working lens (web #2002): a turn under way or a background task —
     * [SessionBuckets.hasAgentForegroundWork], the running bucket's own predicate,
     * never raw `thinking`. The open session always stays listed.
     */
    val workingOnly: Boolean = false,
    /** Transient scratchlist lens (sessions that have scratchlist entries). */
    val scratchlistOnly: Boolean = false,
    /** What the scratchlist read has answered so far (web `isScratchlistStatusLoading` / `error` / ids). */
    val scratchlistStatus: ScratchlistStatus = ScratchlistStatus.Idle,
    /** Archivable live non-bot session counts per directory group key. */
    val archivableGroupCounts: Map<String, Int> = emptyMap(),
    /**
     * Persisted sort key + Active first (ignored while searching). Defaults to
     * the uncustomized order so the toolbar dot never flashes before prefs load.
     */
    val order: SessionListOrder = SessionListOrder.Default,
    /** Rows a directory shows before it folds, and the step it unfolds by ("Sessions Before Folding"). */
    val sessionPreviewLimit: Int = DisplaySettings.DEFAULT_SESSION_PREVIEW_LIMIT,
    /** "Status: detailed" (web `sessionListStatusMode`): marks without the "pending" word, plus the schedule and task marks. */
    val detailedStatus: Boolean = false,
    /** The session the operator has open; no fold hides its row. */
    val selectedSessionId: String? = null,
    /**
     * Local epoch-days that carry any session activity — the picker's
     * activity hint, derived before any list filtering (web
     * `sessionActivityDates`, which keeps marking all days while a filter is
     * active).
     */
    val dateActivityEpochDays: Set<Long> = emptySet(),
    /** Last successful sessions fetch (epoch ms), for "Offline · updated …". */
    val lastRefreshedAt: Long? = null,
    /**
     * Transient global-SSE status, already delayed by [CONNECTION_REVEAL_MS]
     * so routine foreground reconnects never flash; null while connected.
     */
    val connectionStatus: HomeConnectionStatus? = null,
    /** Search-box scope (web `searchMode`); switching keeps the query text. */
    val searchMode: SessionSearchMode = SessionSearchMode.METADATA,
    /**
     * How the metadata search treats a row its words match (web
     * `searchMatchMode`): keep the matches, or exclude them. The content
     * scope has no such choice — the web hides its control there.
     */
    val searchMatchMode: SessionSearchMatchMode = SessionSearchMatchMode.DEFAULT,
    /** Message-content search state (web `contentSearch*` + the response). */
    val contentSearch: ContentSearchState = ContentSearchState.Idle,
    /** Smooth list indicators (Display settings, web `hapi-smooth-list-indicators`; on by default). */
    val smoothIndicators: Boolean = true,
    /**
     * The web's `isFiltering` over the whole page (see [SessionListViewModel.isFiltering]):
     * a lens or a query is on, so nothing folds — every section and group is
     * forced open, and a tap on a header is that lens's fold, not the
     * operator's opinion about the saved one.
     */
    val isFiltering: Boolean = false,
) {
    val hasMachineFilters: Boolean get() = machineFilters.size >= 2
    /** The "All" chip's count: every session the machine choices were derived from. */
    val machineFilterTotal: Int get() = machineFilters.sumOf { it.sessionCount }
    val hasActiveFilters: Boolean
        get() = activeMachineFilter != null ||
            dateRange != null ||
            statusFilter != SessionListStatus.All ||
            unreadOnly ||
            // "Active now" is a lens like the others: the toolbar says it is on
            // and Reset clears it (web counts it in `customized`).
            showActiveOnly ||
            workingOnly ||
            scratchlistOnly

    /** Filters or a non-default order: the toolbar button carries a dot (web). */
    val isCustomized: Boolean get() = hasActiveFilters || !order.isDefault

    /**
     * A metadata-scope text query is active. The content scope is not
     * "searching" for the empty-state branches: its own banner (TooShort /
     * no results / incomplete) comes from [contentSearch], and the web's
     * `hasTextQuery` is likewise false while content search runs.
     */
    val isSearching: Boolean get() = searchQuery.isNotBlank() && searchMode == SessionSearchMode.METADATA

    /** The metadata query is in exclusion mode: the list keeps the rows its words do not name. */
    val isExcluding: Boolean get() = isSearching && searchMatchMode == SessionSearchMatchMode.EXCLUDE

    /**
     * The scratchlist lens is on but its read has not settled (loading or
     * failed): the list draws its line instead of rows, and never the
     * "no matches" empty state (web `if (isScratchlistStatusLoading ||
     * scratchlistStatusError) return []`).
     */
    val scratchlistPending: Boolean get() = scratchlistOnly && scratchlistStatus.isPending

    /**
     * A text query is active in EITHER scope (web `isSearchFiltering`'s
     * query term). The list chrome that must react to filtering itself —
     * sections forced open, the bots block hidden — keys on this, not on
     * [isSearching]: a content query keeps groups and sections open too.
     */
    val isTextQueryActive: Boolean get() = searchQuery.isNotBlank()
}

/** Grouping inputs that travel together through the uiState combine. */
private data class SelectionSnapshot(
    val machineFilter: String?,
    val searchQuery: String,
    val selectedSessionId: String?,
    val overrides: Map<String, Boolean>,
    val groupDisplay: GroupDisplaySettings = GroupDisplaySettings(),
    val activeSessionsOnly: Boolean = false,
    val statusFilter: SessionListStatus = SessionListStatus.All,
    val unreadOnly: Boolean = false,
    val searchMode: SessionSearchMode = SessionSearchMode.METADATA,
    val contentSearch: ContentSearchState = ContentSearchState.Idle,
    val searchMatchMode: SessionSearchMatchMode = SessionSearchMatchMode.DEFAULT,
    /**
     * Folds made while a lens forces the groups open (web
     * `filterCollapseOverrides`): temporary by design — they are dropped when
     * the lens goes off, so the saved folds come back.
     */
    val filterOverrides: Map<String, Boolean> = emptyMap(),
    /** The saved section folds (pinned / in-progress), absent = open. */
    val sectionFolds: Map<SessionSectionFold, Boolean> = emptyMap(),
)

/** The display-side inputs beside the selection (folds, group settings, lenses). */
private data class DisplaySnapshot(
    val overrides: Map<String, Boolean>,
    val groupDisplay: GroupDisplaySettings,
    val activeSessionsOnly: Boolean,
    val filterOverrides: Map<String, Boolean>,
    /** The saved pinned / in-progress folds, absent = open. */
    val sectionFolds: Map<SessionSectionFold, Boolean> = emptyMap(),
)

/** The sheet's own conditions: the two lenses that filter rows after the list is built. */
private data class SheetSnapshot(
    val workingOnly: Boolean,
    val scratchlistOnly: Boolean,
    val scratchlistStatus: ScratchlistStatus,
    val reopeningIds: Set<String>,
)

/** Search-box inputs that travel together (scope, match mode, text, content state). */
private data class SearchSelection(
    val machineFilter: String?,
    val query: String,
    val selectedSessionId: String?,
    val searchMode: SessionSearchMode,
    val contentSearch: ContentSearchState,
    val searchMatchMode: SessionSearchMatchMode = SessionSearchMatchMode.DEFAULT,
)

/** Store-side inputs to the content-search candidate scope. */
private data class CandidateCorpus(
    val sessions: List<SessionSummary>,
    val machineFilter: String?,
    val selectedSessionId: String?,
    val lastSeen: LastSeenState,
)

/** Sheet lenses applied to the content-search candidate scope. */
private data class CandidateLenses(
    val workingOnly: Boolean,
    val activeOnly: Boolean,
    val scratchlistOnly: Boolean,
    val scratchlist: ScratchlistStatus,
)

/** One content-search execution's inputs. */
private data class ContentSearchInputs(
    val mode: SessionSearchMode,
    val query: String,
    val candidates: List<String>,
)

/** Toolbar/toggle lenses that travel together through the uiState combine. */
private data class LensesSnapshot(
    val showUnreadOnly: Boolean = false,
    val showActiveOnly: Boolean = false,
    val pinInProgress: Boolean = false,
    val pinInProgressMode: PinInProgressMode = PinInProgressMode.OFF,
    val keepUnreadSessionsVisible: Boolean = true,
    val compactRows: Boolean = false,
    val showPresenceBadge: Boolean = true,
    /** Smooth list indicators (Display settings); off draws the pulse as a still colour. */
    val smoothIndicators: Boolean = true,
    val grouped: Boolean = SessionDisplayPrefs.DEFAULT_GROUPED,
    val titleSuggestionAvailable: Boolean = false,
    val sessionPreviewLimit: Int = DisplaySettings.DEFAULT_SESSION_PREVIEW_LIMIT,
    val detailedStatus: Boolean = false,
    val features: FeaturesResponse? = null,
)

/** Quiet, transient connection states (the failed-refresh offline notice is [SessionListUiState.isOffline]). */
enum class HomeConnectionStatus { Connecting, Reconnecting, Paused }

/** A transient state must persist this long before the home shows it (Telegram-style). */
const val CONNECTION_REVEAL_MS: Long = 2_000

/**
 * Session-list state machine: combines [SessionListStore] / [MachineListStore]
 * / [LastSeenStore] with the machine-filter selection into [uiState] and
 * forwards pin/archive actions with store-side optimistic updates.
 *
 * The global SSE subscription is NOT owned here anymore (B-M3ab): `HubGraph`
 * runs it for its whole lifetime via `GlobalSsePipe`, so queued/consumed
 * bookkeeping and list badges stay fresh while a chat screen is open.
 *
 * Plain constructor — no Android dependency, so JVM tests drive it with fake
 * stores. Navigation hosts it behind a per-hub lifecycle holder built from
 * `HubGraph`; the screen calls [start]/[stop] with its composition.
 */
/** One list-owned fork request, retained while tapping confirm or refreshing a stale boundary. */
internal data class SessionListForkUi(
    val sessionId: String,
    val mode: SessionListForkMode,
    val loading: Boolean = true,
    val confirming: Boolean = false,
    val stale: Boolean = false,
    val legacy: Boolean = false,
    val response: ForkPreviewResponse? = null,
    val preview: ForkPreviewView? = null,
    val error: ForkPreviewErrorUi? = null,
    val refusal: DialogRefusal? = null,
    // A late response after close → reopen must not match the new dialog's state.
    val request: Any = Any(),
)

class SessionListViewModel(
    private val sessionStore: SessionListStore,
    private val machineStore: MachineListStore,
    private val lastSeenStore: LastSeenStore,
    private val scope: CoroutineScope,
    /** Last-seen baseline scope, e.g. the hub origin. */
    private val hubKey: String = "default",
    /** Display preferences; null keeps every toggle in-memory (tests). */
    private val displayPrefs: SessionDisplayPrefs? = null,
    /** Group-collapse overrides; null keeps them in-memory (tests). */
    private val groupCollapsePrefs: SessionGroupCollapsePrefs? = null,
    /** Per-group pin and renamed display name (web `groupSettings`); null keeps them in-memory (tests). */
    private val groupDisplayPrefs: SessionGroupDisplayPrefs? = null,
    /** Current clock zone; resolved for every date derivation, including after resume. */
    private val zoneProvider: () -> ZoneId = ZoneId::systemDefault,
    /**
     * Cursor chat-store probe (`GET /api/sessions/:id/cursor-chat-store`).
     * Fail-loud default: an unwired probe throws, which the gate catches as
     * "unknown" → soft-allow reopen + unverified hint (tiann/hapi#1084).
     * Navigation wires it to the hub API.
     */
    private val cursorChatStoreProbe: suspend (String) -> CursorChatStoreStatus = {
        error("cursor chat-store probe not wired")
    },
    /** Global SSE transport state (`SseEngine.connectionState(Global)`); none in tests by default. */
    connectionState: Flow<ConnectionState> = emptyFlow(),
    /**
     * The list's clock (A): the hub's own, learned from `GET /api/sessions`'s `serverTime` and
     * the pipe's `heartbeat` timestamps (`HubClock`). Grouping, each row's relative time and
     * the stale-job judgement all read it, so a phone whose wall clock is hours off still ages
     * the hub's rows correctly. Unsampled, it falls back to a monotonic wall clock.
     */
    private val nowMs: () -> Long = System::currentTimeMillis,
    /**
     * The instant a *claim* about the Hub's work may be measured on, or `null` with no
     * sample of the Hub's clock (`HubClock.hubNowMs`): "still reporting?", "clearable?",
     * the presence badge and the in-progress buckets all ask through it, and a claim no
     * one can make is not made. [nowMs] keeps answering ages. Defaults to [nowMs] where
     * there is no Hub (tests, previews), so an injected clock stands in as the sample.
     */
    private val hubNowMs: () -> Long? = nowMs,
    /**
     * Sort key + Active first. Home passes the persisted prefs; the default is
     * Home's unpersisted default, and the share picker passes the base order.
     */
    private val orderStore: SessionListOrderStore = InMemorySessionListOrderStore(),
    /**
     * P2 display "active sessions only" lens (app-wide `DisplayPrefs` flow;
     * default false = full list, so tests and previews construct without
     * display prefs).
     */
    private val showActiveSessionsOnly: Flow<Boolean> = flowOf(false),
    /** "Pin in-progress sessions" of Display settings (web `pinInProgressSessions`, mode "all"). */
    private val pinInProgressSessions: Flow<Boolean> = flowOf(false),
    /** Full 3-mode pin-in-progress flow (`off | jobs | all`); supersedes [pinInProgressSessions] when provided. */
    private val pinInProgressModeFlow: Flow<PinInProgressMode>? = null,
    /** Keep unread sessions visible past preview limit (web default `true`). */
    private val keepUnreadSessionsVisibleFlow: Flow<Boolean> = flowOf(true),
    /** Compact rows preference (smaller icon, no subtitle). */
    private val compactRowsFlow: Flow<Boolean> = flowOf(false),
    /** Presence badge visibility on session icon. */
    private val showPresenceBadgeFlow: Flow<Boolean> = flowOf(true),
    /** Smooth list indicators (Display settings, web `hapi-smooth-list-indicators`; on by default). */
    private val smoothIndicatorsFlow: Flow<Boolean> = flowOf(true),
    /** "Sessions Before Folding" of Display settings (web `sessionPreviewLimit`). */
    private val sessionPreviewLimit: Flow<Int> = flowOf(DisplaySettings.DEFAULT_SESSION_PREVIEW_LIMIT),
    /** "Status: detailed" of Display settings (web `sessionListStatusMode === 'detailed'`). */
    private val detailedStatus: Flow<Boolean> = flowOf(false),
    /** Shared hub `/api/features` state (`githubPrAwareness`, `prChipDisplay`). */
    private val features: StateFlow<FeaturesResponse?> = MutableStateFlow(null),
    /** Triggers a background `/api/features` refresh on entry / pull-to-refresh. */
    private val onRefreshFeatures: (() -> Unit)? = null,
    /** Hub bot summaries (`GET /api/bots`). */
    private val botStore: BotStore? = null,
    /** Checks agent availability on a machine for CreateBotDialog. */
    private val botAgentAvailability: (suspend (String) -> AgentAvailabilityResponse)? = null,
    /** Lists session ids with scratchlist entries (`GET /api/sessions/scratchlist-status`). */
    private val fetchScratchlistSessionIds: (suspend () -> List<String>)? = null,
    private val onSyncCodex: (suspend (app.hapi.protocol.wire.CodexDesktopSyncRequest) -> app.hapi.protocol.wire.CodexDesktopScriptResponse)? = null,
    private val onSyncPi: (suspend (app.hapi.protocol.wire.PiImportSessionsRequest) -> app.hapi.protocol.wire.PiImportSessionsResponse)? = null,
    /**
     * Message-content search transport (`POST /api/sessions/content-search`).
     * Null keeps the content scope unavailable — tests, previews, and the
     * share picker stay metadata-only (web gates its scope toggle on `api`;
     * Android gates it on this).
     */
    private val contentSearchGateway: SessionContentSearchGateway? = null,
    /** Debounce before a content-search request fires (web 180 ms); tests inject a controlled window. */
    private val contentSearchDebounceMs: Long = CONTENT_SEARCH_DEBOUNCE_MS,
    private val sessionForkApi: ChatSessionApi? = null,
) {
    /**
     * The clock as the page reads it: the screen's minute tick calls this rather than
     * `System.currentTimeMillis()`, so a row's "just now" and a job's "stale" are the hub's
     * arithmetic and not the phone's.
     */
    fun nowMillis(): Long = nowMs()

    /**
     * The instant a claim is measured on, or `null` when this phone holds no Hub sample:
     * the screens read this for everything that *claims* (a meter still reporting, a
     * record that may be erased) and [nowMillis] for everything that only *ages*.
     */
    fun hubNowMillis(): Long? = hubNowMs()

    private val machineFilter = MutableStateFlow<String?>(null)
    private val statusFilter = MutableStateFlow(SessionListStatus.All)
    private val unreadOnly = MutableStateFlow(false)
    /**
     * Reopens in flight, by the id the reopen was started with (web
     * `reopeningSessionIds`). A second tap on the same row finds its id here
     * and sends nothing; the entry is removed with that same id at the end,
     * whatever id the hub answers with.
     */
    private val reopeningIds = MutableStateFlow<Set<String>>(emptySet())
    private val workingOnly = MutableStateFlow(false)
    private val scratchlistOnly = MutableStateFlow(false)
    private val scratchlistStatus = MutableStateFlow<ScratchlistStatus>(ScratchlistStatus.Idle)

    /** The lens's in-flight read; a newer one replaces it, switching off cancels it. */
    private var scratchlistJob: Job? = null
    private val searchQuery = MutableStateFlow("")
    private val selectedSessionId = MutableStateFlow<String?>(null)
    private val showUnreadOnly = MutableStateFlow(false)
    private val showActiveOnly = MutableStateFlow(false)
    private val pinInProgress = MutableStateFlow(false)
    private val pinInProgressMode = MutableStateFlow(PinInProgressMode.OFF)
    private val keepUnreadSessionsVisible = MutableStateFlow(true)
    private val compactRows = MutableStateFlow(false)
    private val showPresenceBadge = MutableStateFlow(true)
    private val smoothIndicators = MutableStateFlow(true)
    private val grouped = MutableStateFlow(SessionDisplayPrefs.DEFAULT_GROUPED)
    private val previewLimit = MutableStateFlow(DisplaySettings.DEFAULT_SESSION_PREVIEW_LIMIT)
    private val detailed = MutableStateFlow(false)

    /** Counts the minutes while any job runs: a job turns stale with no event to tell, so what floats is worked out again on each tick. */
    private val clockTick = MutableStateFlow(0L)
    private val collapseOverrides = MutableStateFlow<Map<String, Boolean>>(emptyMap())

    /**
     * Group folds made while a lens (unread-only, Archived) forces the groups
     * open — web `filterCollapseOverrides`. Never written to the store: the
     * lenses are temporary reads of the list, so their folds go with them and
     * the saved folds are what the list shows again.
     */
    private val filterCollapseOverrides = MutableStateFlow<Map<String, Boolean>>(emptyMap())

    /**
     * The saved folds of the two sections above the directory groups (web
     * `hapi.closed-sections.v1:<scope>`), hub-scoped through
     * [SessionGroupCollapsePrefs.sections]. Absent = open, which is where a
     * fresh account begins; a fold is only ever written by a tap made with no
     * filter on ([setSectionCollapsed]).
     */
    private val sectionFolds = MutableStateFlow<Map<SessionSectionFold, Boolean>>(emptyMap())

    /**
     * Web `autoExpandedSelectedSessionKeyRef`: the `sessionId::groupKey` pair
     * this page already unfolded for. Without it every live refresh of the
     * list (a tool call from the running session, say) would re-open a path
     * the operator had just folded.
     */
    private var autoExpandedSelectionKey: String? = null

    /**
     * Web `previousSelection`: the selection the last auto-expand pass saw. A
     * row that MOVED between groups without the selection changing (a pin
     * landing, a job expiring, work moving buckets) is not navigation, so the
     * fold the operator made stands.
     */
    private var previousSelection: String? = null
    private val groupDisplay = MutableStateFlow(GroupDisplaySettings())
    private val isRefreshing = MutableStateFlow(false)
    private val isOffline = MutableStateFlow(false)
    private val hasRefreshedOnce = MutableStateFlow(false)
    private val lastRefreshedAt = MutableStateFlow<Long?>(null)
    /**
     * The SSE pipe as this page reads it, read once: the banner's delayed status
     * and the fallback poll below both need it, and a flow collected twice would
     * be two subscriptions to one engine.
     */
    private val sseState: StateFlow<ConnectionState> =
        connectionState.stateIn(scope, SharingStarted.Eagerly, ConnectionState())
    /**
     * When the current outage began, **on this page's clock** ([nowMs]), or null while the stream is up.
     *
     * The engine hands out its own instant (`ConnectionState.outageStartedAtUptimeMs`, boot uptime on
     * `elapsedRealtime`, which is the only clock a socket's staleness may be measured with because it
     * counts through deep sleep). That number is an outage's identity in the engine's domain and
     * nothing else — no code subtracts it (the engine's own notice flows time their grace with a
     * `delay`, 2026-12-12 audit, B) — so it is never compared with anything here (audit, C):
     * subtracting it from the hub epoch this page draws ages with produced a grace that was decades
     * past — the fallback asked the hub inside the 30 s blink it exists to wait out, and the wake stamp
     * ([foregroundResumedAt], also this page's clock) could not repair a comparison between two
     * origins. The instant is therefore taken once, here, on the clock the grace is measured with: the
     * first state that reports an outage stamps it, and a connected (or never-connected) stream clears
     * it. A page created in the middle of an outage starts its grace then — later than the outage did,
     * which can only delay a read nobody is owed yet.
     */
    private val outageStartedHereMs = MutableStateFlow<Long?>(null)
    private val connectionStatus = delayedConnectionStatus(sseState)
        .stateIn(scope, SharingStarted.Eagerly, null)

    /** The screen is composed (between [start] and [stop]): nothing of this page's polls runs outside that. */
    private val screenActive = MutableStateFlow(false)

    /**
     * The process is in front of the operator. A page nobody is looking at does
     * not poll (web `refetchIntervalInBackground: false`), and coming back is
     * the one moment worth a silent catch-up read as well.
     */
    private val appForeground = MutableStateFlow(true)

    /**
     * When the process last came back in front of the operator. The fallback
     * poll's grace counts from here as well as from the outage: a stream found
     * down on return may have been down for hours, and the catch-up read of
     * [onForeground] is the one thing that should answer for it — not that read
     * and a poll a moment later asking the hub the same question twice.
     */
    private val foregroundResumedAt = MutableStateFlow(0L)

    val botListState: StateFlow<BotListState> = botStore?.bots ?: MutableStateFlow(BotListState.Unsupported)
    val machinesList: StateFlow<List<Machine>> get() = machineStore.machines

    val sessionForkAvailable: Boolean get() = sessionForkApi != null
    private val mutableSessionFork = MutableStateFlow<SessionListForkUi?>(null)
    internal val sessionFork: StateFlow<SessionListForkUi?> = mutableSessionFork.asStateFlow()
    private val mutableForkedSessionIds = Channel<String>(Channel.BUFFERED)
    internal val forkedSessionIds: Flow<String> = mutableForkedSessionIds.receiveAsFlow()

    fun requestSessionFork(row: SessionRowUi) {
        val api = sessionForkApi ?: return
        // The long-press menu captures its row; re-check the live summary on tap.
        val live = liveForkSummary(row.id) ?: return
        val mode = live.listForkMode
        if (!mode.canFork) return
        val request = SessionListForkUi(live.id, mode)
        if (!mutableSessionFork.compareAndSet(null, request)) return
        scope.launch { fetchSessionForkPreview(api, request) }
    }

    private fun liveForkSummary(sessionId: String): SessionSummary? =
        sessionStore.sessions.value.firstOrNull { it.id == sessionId }
            ?: uiState.value.rows.firstOrNull { it.id == sessionId }?.summary

    internal fun dismissSessionFork() {
        val current = mutableSessionFork.value ?: return
        if (!current.confirming) mutableSessionFork.compareAndSet(current, null)
    }

    internal fun retrySessionForkPreview() {
        val api = sessionForkApi ?: return
        val current = mutableSessionFork.value ?: return
        if (current.loading || current.error?.canRetry != true) return
        val next = current.copy(loading = true, request = Any())
        if (mutableSessionFork.compareAndSet(current, next)) {
            scope.launch { fetchSessionForkPreview(api, next) }
        }
    }

    private suspend fun fetchSessionForkPreview(api: ChatSessionApi, request: SessionListForkUi) {
        val next = try {
            val response = api.forkPreview(request.sessionId, intent = "current", messageLocalId = null)
            request.copy(loading = false, legacy = false, response = response, preview = buildForkPreviewView(response), error = null)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            // An old hub without /fork-preview keeps the confirmation, but a
            // moved preview must never silently degrade to an unpinned cut.
            val legacy = request.response == null && !request.stale && error is ApiError && error.status == 404
            request.copy(
                loading = false,
                legacy = legacy,
                response = null,
                preview = null,
                error = if (legacy) null else ForkPreviewErrorUi("current", dialogRefusal(error), canRetry = error !is ApiError),
            )
        }
        mutableSessionFork.compareAndSet(request, next)
    }

    internal fun confirmSessionFork() {
        val api = sessionForkApi ?: return
        val current = mutableSessionFork.value ?: return
        if (current.loading || current.confirming || (!current.legacy && current.response == null)) return
        val latestCompleted = if (current.legacy) {
            // Without the hub's boundary token, recompute the legacy mode; a
            // session no longer eligible must not dispatch a legacy fork.
            val mode = liveForkSummary(current.sessionId)?.listForkMode
            if (mode == null || !mode.canFork) {
                dismissSessionFork()
                return
            }
            mode == SessionListForkMode.LatestCompleted
        } else current.response?.mode == "latestCompleted"
        val posting = current.copy(confirming = true, refusal = null)
        if (!mutableSessionFork.compareAndSet(current, posting)) return
        scope.launch {
            try {
                val answer = api.forkConversation(
                    current.sessionId,
                    messageLocalId = null,
                    latestCompleted = true.takeIf { latestCompleted },
                    boundary = current.response?.boundary,
                )
                if (mutableSessionFork.compareAndSet(posting, null)) {
                    sessionStore.scheduleRefresh()
                    mutableForkedSessionIds.send(answer.sessionId)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                if (error is ApiError && error.code == BOUNDARY_MOVED_CODE && !current.legacy) {
                    val next = posting.copy(confirming = false, loading = true, stale = true, request = Any())
                    if (mutableSessionFork.compareAndSet(posting, next)) fetchSessionForkPreview(api, next)
                } else {
                    mutableSessionFork.compareAndSet(posting, current.copy(refusal = dialogRefusal(error)))
                }
            }
        }
    }

    /** Web `useBotHomeChatGuard`, the call layer archive and delete share. */
    private val botHomeChat = BotHomeChatGuard(botStore)

    /**
     * The bot that lives in [sessionId] (web `useBotOwningSession`): its home
     * chat, while the bot is neither failed nor archived. The archive/delete
     * confirmations name it — removing that conversation takes it with it.
     * Null while the hub's bot list has not answered (or is unsupported):
     * nobody is linked until it has, and a failed bot no longer lives
     * anywhere — what was its conversation is an ordinary session again.
     */
    fun botOwningSession(sessionId: String): BotSummary? = botHomeChat.owningBot(sessionId)

    /** Transient date-range lens; null = no date filtering (web: unpersisted `useState`). */
    private val dateRange = MutableStateFlow<SessionDateRange?>(null)

    /** Live clock zone; a timezone broadcast re-resolves it and re-derives dates. */
    private val timeZone = MutableStateFlow(zoneProvider())

    // ------------------------------------ message-content search (2a) --

    private val _searchMode = MutableStateFlow(SessionSearchMode.METADATA)

    /** Search-box scope (web `searchMode`); switching keeps the query text. */
    val searchMode: StateFlow<SessionSearchMode> = _searchMode.asStateFlow()

    private val _searchMatchMode = MutableStateFlow(SessionSearchMatchMode.DEFAULT)

    /**
     * Include/exclude for the metadata search (web `searchMatchMode`); the
     * scope's own two states are orthogonal, and switching this keeps both
     * the query text and the scope.
     */
    val searchMatchMode: StateFlow<SessionSearchMatchMode> = _searchMatchMode.asStateFlow()

    private val contentSearchState = MutableStateFlow<ContentSearchState>(ContentSearchState.Idle)

    /** Message-content search state, one shape per query (see [ContentSearchState]). */
    val contentSearch: StateFlow<ContentSearchState> = contentSearchState.asStateFlow()

    /** True when the content scope is wired — drives the scope toggle's visibility. */
    val contentSearchAvailable: Boolean get() = contentSearchGateway != null

    /**
     * Serializes the content-search generation against its guarded writes,
     * so a superseded execution's late settle can never land after the
     * newer state (the web gets this atomicity from its single thread; the
     * `AbortController` check is the same idea).
     */
    private val contentSearchGate = Any()

    /** Bumped on every input change and on screen exit; older settles are dropped. */
    private var contentSearchGeneration = 0

    /** The execution (per-value `collectLatest` coroutine) `stop` may cancel. */
    private var contentSearchExecution: Job? = null

    /** Screen-exit/re-entry signal: re-runs a search interrupted by [stop] (web remounts its effect). */
    private val contentSearchRestarts = MutableStateFlow(0L)

    /**
     * Content-search scope (web `contentSearchCandidateSessions`): the ids
     * the list would show under the current lenses — machine, status,
     * unread, active-only, working, scratchlist, date range — derived
     * BEFORE any text query, so the request only ever carries the filtered
     * list (audit 1 P0). Same lens semantics as [buildUiState] but an
     * independent flow: the response feeds the uiState combine as an input
     * and never flows back into this scope (no cycle). The live zone is a
     * source, so a timezone broadcast re-derives the date-range scope; and
     * content-equal ids do not re-fire the request (web re-derives on every
     * lastSeen bump and re-requests anyway; skipping no-op churn is
     * invisible externally).
     */
    private val contentSearchCandidateIds: Flow<List<String>> = combine(
        combine(sessionStore.sessions, machineFilter, selectedSessionId, lastSeenStore.state) { sessions, machine, selected, lastSeen ->
            CandidateCorpus(sessions, machine, selected, lastSeen)
        },
        combine(statusFilter, dateRange, unreadOnly) { status, range, unread -> Triple(status, range, unread) },
        combine(workingOnly, showActiveOnly, scratchlistOnly, scratchlistStatus) { working, activeOnly, scratchOnly, scratchStates ->
            CandidateLenses(working, activeOnly, scratchOnly, scratchStates)
        },
        showActiveSessionsOnly,
        timeZone,
    ) { corpus, (status, range, unread), lenses, appActiveOnly, zone ->
        contentSearchCandidateSessionIds(
            corpus = corpus,
            statusFilter = status,
            dateRange = range,
            unreadOnly = unread,
            lenses = lenses,
            appActiveSessionsOnly = appActiveOnly,
            zone = zone,
        )
    }.distinctUntilChanged()

    private val _errors = MutableSharedFlow<SessionListError>(extraBufferCapacity = 8)

    /**
     * The store's raw, unfiltered summary list (web `useQuery(['sessions'])`).
     * A delete dialog the filters have moved off-screen still reads its row
     * from here, as it is now — a job that lands while the dialog is open is
     * still named and still cleared (`SidebarDeleteDialog` reads
     * `sessions.find(...) ?? target`).
     */
    val sessionSummaries: StateFlow<List<SessionSummary>> get() = sessionStore.sessions

    /** Transient action failures (pin/archive/rename/summary/delete/reopen), said as the web says them (see `SessionListScreen`). */
    val errors: SharedFlow<SessionListError> = _errors.asSharedFlow()

    private val _reopened = MutableSharedFlow<String>(extraBufferCapacity = 4)

    /** Reopen succeeded — navigate into this (possibly superseding) session id. */
    val reopened: SharedFlow<String> = _reopened.asSharedFlow()

    /**
     * Sessions whose `POST /sessions/:id/archive` is on its way to the hub
     * (web `sessionArchiveMutationKey(sessionId)` read through
     * `useIsMutating`): the row's own spinner and the delete confirmation's
     * "Waiting for archive to finish…" both read this one set, so a delete
     * never runs over an archive the hub has not answered yet. Entries go on
     * the way out and off again in `finally` — a refusal clears it, which is
     * what lets the delete prompt be confirmed once the archive did not happen.
     */
    private val archivingIds = MutableStateFlow<Set<String>>(emptySet())
    val archivingSessionIds: StateFlow<Set<String>> = archivingIds.asStateFlow()

    /** Marks [sessionId]'s archive as in flight, returning the mark's own release. */
    private fun markArchiving(sessionId: String): AutoCloseable {
        archivingIds.update { it + sessionId }
        return AutoCloseable { archivingIds.update { it - sessionId } }
    }

    private val _archived = MutableSharedFlow<ArchivedSession>(extraBufferCapacity = 4)

    /**
     * A session whose archive the hub confirmed, for the toast the web shows
     * of it (`session.archived.title`, with the session's name and a word
     * that reopens it). Its name is taken before the archive, while the row
     * still shows it.
     */
    val archived: SharedFlow<ArchivedSession> = _archived.asSharedFlow()

    private val _notices = MutableSharedFlow<SessionListNotice>(extraBufferCapacity = 4)
    val notices: SharedFlow<SessionListNotice> = _notices.asSharedFlow()

    /** Hub capability `titleSuggestion` (drives the rename dialog's Suggest button). */
    private val _titleSuggestionAvailable = MutableStateFlow(false)
    val titleSuggestionAvailable: StateFlow<Boolean> = _titleSuggestionAvailable.asStateFlow()
    // ------------------------------------------- Cursor chat-store gate (C) --

    /** One row's probe lifecycle: `onDisk == null && !failed` = in flight. */
    private data class CursorProbeEntry(
        val sessionId: String,
        val onDisk: Boolean? = null,
        val failed: Boolean = false,
        val startedAtMs: Long,
    )

    private val mutableCursorProbe = MutableStateFlow<CursorProbeEntry?>(null)

    /** Cursor reopen gate for the row whose actions sheet is open (null = none). */
    data class CursorReopenGateUi(
        val sessionId: String?,
        val gate: CursorReopenGate,
    )

    /**
     * List-level Cursor reopen gate — web `SessionList.tsx` probes on menu
     * open (`useCursorChatStoreStatus`, staleTime 5s) and gates the row menu
     * via `resolveCursorReopenGate`. Applicability is re-derived from the
     * live list, so a session that activates (or vanishes) clears the gate
     * even while its sheet is open.
     */
    val cursorReopenGate: StateFlow<CursorReopenGateUi> = combine(
        mutableCursorProbe,
        sessionStore.sessions,
    ) { entry, sessions ->
        if (entry == null) return@combine CursorReopenGateUi(null, CursorReopenGate(null, false))
        val summary = sessions.firstOrNull { it.id == entry.sessionId }
        val applicable = summary != null && isCursorChatStoreProbeApplicable(
            active = summary.active,
            flavor = summary.metadata?.flavor,
            cursorSessionId = summary.metadata?.agentSessionId,
            path = summary.metadata?.path,
        )
        CursorReopenGateUi(
            sessionId = entry.sessionId,
            gate = resolveCursorReopenGate(
                applicable = applicable,
                onDisk = entry.onDisk,
                probeFailed = entry.failed,
                isLoading = entry.onDisk == null && !entry.failed,
            ),
        )
    }.stateIn(
        scope,
        SharingStarted.Eagerly,
        CursorReopenGateUi(null, CursorReopenGate(null, false)),
    )

    /**
     * Long-press hook: seed the gate for the row about to open its sheet.
     * Non-applicable rows clear it; a fresh probe starts unless one settled
     * within the 5s staleness window (web `staleTime: 5_000`).
     */
    fun beginCursorReopenProbe(summary: SessionSummary) {
        val applicable = isCursorChatStoreProbeApplicable(
            active = summary.active,
            flavor = summary.metadata?.flavor,
            cursorSessionId = summary.metadata?.agentSessionId,
            path = summary.metadata?.path,
        )
        if (!applicable) {
            mutableCursorProbe.value = null
            return
        }
        val existing = mutableCursorProbe.value
        if (existing != null && existing.sessionId == summary.id &&
            nowMs() - existing.startedAtMs < CURSOR_PROBE_STALE_MS
        ) {
            return
        }
        val startedAtMs = nowMs()
        mutableCursorProbe.value = CursorProbeEntry(sessionId = summary.id, startedAtMs = startedAtMs)
        scope.launch {
            val settled = try {
                CursorProbeEntry(
                    sessionId = summary.id,
                    onDisk = cursorChatStoreProbe(summary.id).onDisk,
                    startedAtMs = startedAtMs,
                )
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                CursorProbeEntry(sessionId = summary.id, failed = true, startedAtMs = startedAtMs)
            }
            mutableCursorProbe.compareAndSet(
                CursorProbeEntry(sessionId = summary.id, startedAtMs = startedAtMs),
                settled,
            )
        }
    }

    private var refreshJob: Job? = null

    init {
        sessionForkApi?.let { api ->
            scope.launch {
                sessionStore.sessions.collect { sessions ->
                    val current = mutableSessionFork.value ?: return@collect
                    if (current.confirming || current.legacy) return@collect
                    val mode = sessions.firstOrNull { it.id == current.sessionId }?.listForkMode ?: return@collect
                    if (mode == current.mode) return@collect
                    val next = current.copy(mode = mode, loading = true, refusal = null, request = Any())
                    if (mutableSessionFork.compareAndSet(current, next)) {
                        launch { fetchSessionForkPreview(api, next) }
                    }
                }
            }
        }
        // Persisted display prefs drive the grouping toggle; local writes
        // echo through the DataStore flow with the same value (no fight).
        displayPrefs?.let { prefs ->
            scope.launch { prefs.grouped.collect { grouped.value = it } }
        }
        // Persisted view filters (web `hapi-session-list-status` /
        // `hapi-session-list-unread-only`): a store that reports them drives
        // the sheet conditions, local writes echo through the flow, and a
        // fresh ViewModel (process death) restores them. The transient
        // default (null emission) keeps the in-memory behavior of surfaces
        // that pass a bare order store (share picker, tests).
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            orderStore.status.distinctUntilChanged().collect { stored ->
                if (stored != null) statusFilter.value = stored
            }
        }
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            orderStore.unreadOnly.distinctUntilChanged().collect { stored ->
                if (stored != null) unreadOnly.value = stored
            }
        }
        // The list's REST fallback while the stream is down (P6s): one collector, gated on the screen, the
        // foreground and the length of the outage — so a list nobody is looking at never asks by itself.
        // The outage's start is stamped on this page's clock first (2026-12-12 audit, C), so the grace and the
        // reading it is measured against come from one clock.
        scope.launch { sseState.collect { state -> stampOutageOnThisClock(state) } }
        scope.launch { fallbackPoll() }
        // The machine pick (web `hapi-session-list-machine-filter`): restored
        // before the first list is built, so a list the operator narrowed
        // last time opens narrowed instead of flashing All. A pick no machine
        // answers falls back to All in the invalidator below.
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            orderStore.machineFilter.distinctUntilChanged().collect { stored ->
                if (stored != null) machineFilter.value = stored
            }
        }
        // A lens's temporary folds belong to that lens: the moment neither
        // lens is on, the saved folds are what the headers read again.
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            combine(statusFilter, unreadOnly) { status, unread -> status to unread }
                .distinctUntilChanged()
                .collect { (status, unread) ->
                    if (!isFilterForcingGroupsOpen(status, unread) && filterCollapseOverrides.value.isNotEmpty()) {
                        filterCollapseOverrides.value = emptyMap()
                    }
                }
        }
        // Display settings drive the list's three list preferences; tests and
        // previews construct without them and keep the defaults.
        // Undispatched, so that a first value is there before anything else
        // sets these (a test's `setPinInProgress`, say) — a later value still wins.
        if (pinInProgressModeFlow != null) {
            scope.launch(start = CoroutineStart.UNDISPATCHED) {
                pinInProgressModeFlow.distinctUntilChanged().collect { mode ->
                    pinInProgressMode.value = mode
                    pinInProgress.value = mode != PinInProgressMode.OFF
                }
            }
        } else {
            scope.launch(start = CoroutineStart.UNDISPATCHED) {
                pinInProgressSessions.distinctUntilChanged().collect { enabled ->
                    pinInProgress.value = enabled
                    pinInProgressMode.value = if (enabled) PinInProgressMode.ALL else PinInProgressMode.OFF
                }
            }
        }
        scope.launch(start = CoroutineStart.UNDISPATCHED) { keepUnreadSessionsVisibleFlow.distinctUntilChanged().collect { keepUnreadSessionsVisible.value = it } }
        scope.launch(start = CoroutineStart.UNDISPATCHED) { compactRowsFlow.distinctUntilChanged().collect { compactRows.value = it } }
        scope.launch(start = CoroutineStart.UNDISPATCHED) { showPresenceBadgeFlow.distinctUntilChanged().collect { showPresenceBadge.value = it } }
        scope.launch(start = CoroutineStart.UNDISPATCHED) { smoothIndicatorsFlow.distinctUntilChanged().collect { smoothIndicators.value = it } }
        scope.launch(start = CoroutineStart.UNDISPATCHED) { sessionPreviewLimit.distinctUntilChanged().collect { previewLimit.value = it } }
        scope.launch(start = CoroutineStart.UNDISPATCHED) { detailedStatus.distinctUntilChanged().collect { detailed.value = it } }
        // Only while a running job is on the list (web `listClockTick`): then a job goes stale — or its heartbeat comes back — between events.
        scope.launch {
            var ticker: Job? = null
            sessionStore.sessions
                .map { sessions -> sessions.any { it.runningAttachedJob != null } }
                .distinctUntilChanged()
                .collect { hasJobs ->
                    if (hasJobs && ticker == null) {
                        ticker = scope.launch {
                            while (true) {
                                delay(60_000)
                                clockTick.value = clockTick.value + 1
                            }
                        }
                    } else if (!hasJobs) {
                        ticker?.cancel()
                        ticker = null
                    }
                }
        }
        // Persisted collapse overrides drive the directory-group headers;
        // local writes echo through the DataStore flow with the same value.
        groupCollapsePrefs?.let { prefs ->
            scope.launch { prefs.overrides(hubKey).collect { collapseOverrides.value = it } }
        }
        // The two section folds ride the same store and the same account
        // scope; a stored `false` is a real choice (unfolded), so only the
        // folds that are actually collapsed are kept.
        groupCollapsePrefs?.let { prefs ->
            scope.launch {
                prefs.sections(hubKey).collect { stored ->
                    sectionFolds.value = SessionSectionFold.entries
                        .filter { stored[it.storedKey] == true }
                        .associateWith { true }
                }
            }
        }
        // The group's pin and renamed name (web `groupSettings`): local
        // writes echo through the store with the same value.
        groupDisplayPrefs?.let { prefs ->
            scope.launch { prefs.settings(hubKey).collect { groupDisplay.value = it } }
        }
        scope.launch {
            combine(sessionStore.sessions, machineFilter) { _, filter -> filter }.collect { selected ->
                // Validate against the current snapshot, not an older combined
                // emission that may have queued before the user selected a row.
                // An empty snapshot is "not loaded yet", never "the machine is
                // gone": a pick restored from the store must survive until
                // there is a list to answer it.
                val sessions = sessionStore.sessions.value
                if (sessions.isEmpty()) return@collect
                val ids = sessions.map { it.metadata?.machineId ?: UNKNOWN_MACHINE_ID }.toSet()
                if (selected != null && (ids.size < 2 || selected !in ids)) {
                    // A stale pick falls back to All — and stays that way: the
                    // store is told, so the next launch does not try it again.
                    setMachineFilter(null)
                }
            }
        }
        // Live SSE data is proof of connectivity: any list emission after a
        // failed refresh clears the stale offline banner (a device-observed
        // contradiction — active sessions updating under an "offline" banner).
        scope.launch {
            sessionStore.sessions.drop(1).collect { sessions ->
                if (isOffline.value) isOffline.value = false
                // Seed the unread baseline from SSE data too — when REST
                // refresh fails but the stream works, unseeded watermarks
                // would light every row's unread dot (once-per-scope inside
                // the store, so repeated calls are no-ops).
                if (sessions.isNotEmpty()) {
                    runCatching { lastSeenStore.initializeBaseline(hubKey, sessions) }
                }
            }
        }
        // Health capability once per scope (store caches across calls); the
        // dialog hides Suggest when the hub lacks the endpoint (web parity:
        // `App.tsx` gates on `capabilities.titleSuggestion`).
        scope.launch {
            runCatching { _titleSuggestionAvailable.value = sessionStore.titleSuggestionAvailable() }
        }
        // Message-content search — the web `SessionList.tsx` effect, ported.
        // Every input change settles the state at once (blank → Idle, under
        // the code-point floor → TooShort, empty scope → a local empty Ready,
        // valid scope → Loading for the whole debounce window so no previous
        // target stays clickable); then the debounce elapses and the request
        // fires. A newer input cancels the previous execution — its delay, or
        // the in-flight request (the gateway's socket closes) — and a settle
        // from a superseded generation is dropped; `stop()` cancels the
        // execution outright and refuses a racing answer, and [start]
        // re-runs a search that was interrupted that way.
        scope.launch {
            combine(_searchMode, searchQuery, contentSearchCandidateIds, contentSearchRestarts) { mode, query, candidates, _ ->
                ContentSearchInputs(mode, query, candidates)
            }
                // The bump rides the emission itself, before collectLatest
                // cancels the previous execution: a response that already
                // returned and is racing to settle finds itself superseded
                // even inside the cancel-and-join window.
                .onEach { beginContentSearchGeneration() }
                .collectLatest { inputs -> runContentSearch(inputs) }
        }
    }

    val uiState: StateFlow<SessionListUiState> = combine(
        // Web `useMachineLabels`: the live rows win, the cache covers a machine
        // that is gone (the hub lists online runners only) — a session on a
        // machine that went offline keeps its name instead of an id prefix.
        combine(sessionStore.sessions, machineStore.machines, machineStore.machineLabels, lastSeenStore.state) { sessions, machines, labels, lastSeen ->
            SessionListSources(sessions, machines, labels, lastSeen)
        },
        // Selection inputs (typed arity): machine filter + search + open row
        // + the content-search scope and its settled state, the display
        // lenses (group-collapse overrides, app-wide active-only), and the
        // upstream sheet conditions (status, unread-only).
        combine(
            combine(
                combine(_searchMode, _searchMatchMode) { mode, match -> mode to match },
                machineFilter, searchQuery, selectedSessionId, contentSearchState,
            ) { (mode, match), filter, query, selected, content ->
                SearchSelection(filter, query, selected, mode, content, match)
            },
            combine(
                combine(collapseOverrides, groupDisplay, filterCollapseOverrides, sectionFolds) { overrides, display, filter, folds ->
                    DisplaySnapshot(
                        overrides,
                        display,
                        activeSessionsOnly = false,
                        filterOverrides = filter,
                        sectionFolds = folds,
                    )
                },
                showActiveSessionsOnly,
            ) { display, displayActiveOnly ->
                display.copy(activeSessionsOnly = displayActiveOnly)
            },
            combine(statusFilter, unreadOnly) { status, unread ->
                status to unread
            },
        ) { search, display, (status, unread) ->
            SelectionSnapshot(
                search.machineFilter,
                search.query,
                search.selectedSessionId,
                display.overrides,
                display.groupDisplay,
                display.activeSessionsOnly,
                status,
                unread,
                search.searchMode,
                search.contentSearch,
                search.searchMatchMode,
                display.filterOverrides,
                display.sectionFolds,
            )
        },
        // Chrome quad carries the transient date-range lens alongside the
        // refresh/offline flags (batch13 C: web reads the unpersisted
        // `customStart`/`customEnd` state directly into the list build).
        // timeZone rides as a fifth source (ignored) so a zone refresh
        // re-emits the whole derived state (upstream TIME_CHANGED feature).
        combine(
            combine(isRefreshing, isOffline, hasRefreshedOnce, dateRange, timeZone) { refreshing, offline, loaded, range, _ ->
                ChromeState(refreshing, offline, loaded, range)
            },
            lastRefreshedAt,
            connectionStatus,
        ) { chrome, refreshedAt, status -> chrome.copy(lastRefreshedAt = refreshedAt, connectionStatus = status) },
        combine(showUnreadOnly, showActiveOnly, pinInProgressMode, grouped, _titleSuggestionAvailable) {
                unreadOnly, activeOnly, pinMode, groupedMode, titleSuggestion ->
                LensesSnapshot(
                    showUnreadOnly = unreadOnly,
                    showActiveOnly = activeOnly,
                    pinInProgress = pinMode != PinInProgressMode.OFF,
                    pinInProgressMode = pinMode,
                    grouped = groupedMode,
                    titleSuggestionAvailable = titleSuggestion,
                )
        }.combine(combine(previewLimit, detailed, features) { limit, isDetailed, hubFeatures ->
            Triple(limit, isDetailed, hubFeatures)
        }) { lenses, (limit, isDetailed, hubFeatures) ->
            lenses.copy(sessionPreviewLimit = limit, detailedStatus = isDetailed, features = hubFeatures)
        }.combine(combine(keepUnreadSessionsVisible, compactRows, showPresenceBadge) { keepUnread, compact, badge ->
            Triple(keepUnread, compact, badge)
        }) { lenses, (keepUnread, compact, badge) ->
            lenses.copy(
                keepUnreadSessionsVisible = keepUnread,
                compactRows = compact,
                showPresenceBadge = badge,
            )
        }.combine(smoothIndicators) { lenses, smooth ->
            lenses.copy(smoothIndicators = smooth)
        }.combine(
            combine(workingOnly, scratchlistOnly, scratchlistStatus, reopeningIds) { working, scratchOnly, scratchStates, reopening ->
                SheetSnapshot(working, scratchOnly, scratchStates, reopening)
            },
        ) { lenses, sheet -> lenses to sheet }
            .combine(clockTick) { pair, _ -> pair },
        // The persisted order and the bots list ride together as the fifth
        // source: the group menu's archive-all counts exclude the home chats
        // of bots that still live somewhere, and the bots list moves on its
        // own (SSE invalidation refreshes it) — so it is OBSERVED here, not
        // snapshotted, and a refresh alone re-derives the counts without
        // waiting for a session to move.
        combine(orderStore.order, botListState) { order, bots -> order to bots },
    ) { (sessions, machines, labels, lastSeen), selection, chrome, (lenses, sheet), (order, bots) ->
        val workingOnlyFlag = sheet.workingOnly
        val scratchOnlyFlag = sheet.scratchlistOnly
        val scratchStates = sheet.scratchlistStatus
        val botOwnedIds = liveBotHomeSessionIds(bots)
        val archivableCounts = buildArchivableGroupCounts(sessions, botOwnedIds)
        buildUiState(
            sessions = sessions,
            machines = machines,
            labelCache = labels,
            lastSeen = lastSeen,
            filter = selection.machineFilter,
            searchQuery = selection.searchQuery,
            selectedSessionId = selection.selectedSessionId,
            collapseOverrides = selection.overrides,
            groupDisplay = selection.groupDisplay,
            showActiveSessionsOnly = selection.activeSessionsOnly,
            isRefreshing = chrome.refreshing,
            isOffline = chrome.offline,
            hasLoaded = chrome.refreshedOnce || sessions.isNotEmpty(),
            showUnreadOnly = lenses.showUnreadOnly,
            showActiveOnly = lenses.showActiveOnly,
            pinInProgress = lenses.pinInProgress,
            pinInProgressMode = lenses.pinInProgressMode,
            grouped = lenses.grouped,
            titleSuggestionAvailable = lenses.titleSuggestionAvailable,
            dateRange = chrome.dateRange,
            statusFilter = selection.statusFilter,
            unreadOnly = selection.unreadOnly,
            workingOnly = workingOnlyFlag,
            scratchlistOnly = scratchOnlyFlag,
            scratchlistStatus = scratchStates,
            order = order,
            sessionPreviewLimit = lenses.sessionPreviewLimit,
            detailedStatus = lenses.detailedStatus,
            searchMode = selection.searchMode,
            searchMatchMode = selection.searchMatchMode,
            contentSearch = selection.contentSearch,
            smoothIndicators = lenses.smoothIndicators,
            filterOverrides = selection.filterOverrides,
            reopeningIds = sheet.reopeningIds,
            sectionFolds = selection.sectionFolds,
        ).copy(
            lastRefreshedAt = chrome.lastRefreshedAt,
            connectionStatus = chrome.connectionStatus,
            selectedSessionId = selection.selectedSessionId,
            githubPrAwarenessEnabled = lenses.features?.githubPrAwareness?.enabled == true,
            prChipDisplay = lenses.features?.prChipDisplay,
            keepUnreadSessionsVisible = lenses.keepUnreadSessionsVisible,
            compactRows = lenses.compactRows,
            showPresenceBadge = lenses.showPresenceBadge,
            workingOnly = workingOnlyFlag,
            scratchlistOnly = scratchOnlyFlag,
            archivableGroupCounts = archivableCounts,
        )
    }.stateIn(
        scope = scope,
        started = SharingStarted.Eagerly,
        initialValue = SessionListUiState(
            rows = emptyList(),
            machineFilters = emptyList(),
            activeMachineFilter = null,
            isRefreshing = false,
            hasLoaded = sessionStore.sessions.value.isNotEmpty(),
            isOffline = false,
        ),
    )

    // Web's auto-expand effect: opening a session — from a notification, a
    // deep link, the search results, any other screen — unfolds the directory
    // group it lives in, so the row is visible when the list is looked at
    // again. Read off the built state rather than a dedicated input, because
    // the group a session belongs to is a grouping decision `buildUiState` has
    // already made (machine label, pin sort, floats).
    init {
        scope.launch {
            uiState.collect { state -> autoExpandSelectedGroup(state) }
        }
    }

    /**
     * Screen entry. The global SSE pipe already runs at `HubGraph` scope;
     * this only kicks the explicit entry refresh (the snapshot may be stale
     * and a `resume: ok` handshake deliberately skips the REST resync).
     * Safe to call repeatedly.
     *
     * Silent: the screen is composed as soon as a predictive back gesture
     * starts previewing it, so an indicator here would flash a spinner on
     * every back swipe. The empty state covers a first load with no rows.
     */
    fun start() {
        screenActive.value = true
        refresh(showIndicator = false)
        // Re-entry after an interrupted content search re-runs it (web
        // remounts its effect); settled results survive screen exit, as the
        // web sidebar's do. The restart signal also cancels a request that
        // `stop()` left running (its settle was already rejected).
        if (isContentSearchActive(_searchMode.value, searchQuery.value) &&
            contentSearchState.value == ContentSearchState.Loading
        ) {
            contentSearchRestarts.value += 1
        }
    }

    /** Screen exit. The hub-lifetime global pipe stays up by design. */
    fun stop() {
        screenActive.value = false
        refreshJob?.cancel()
        synchronized(contentSearchGate) {
            contentSearchGeneration += 1
            // Web unmount aborts: cancel the execution outright — a delayed
            // request never fires, an in-flight one dies at its socket, and
            // the collector itself survives for the next entry (verified:
            // cancelling a collectLatest action coroutine from outside does
            // not cancel the collector). The generation bump still refuses
            // an answer that already returned and is racing to settle.
            contentSearchExecution?.cancel()
            contentSearchExecution = null
        }
    }

    /**
     * Pull-to-refresh / retry (indicator shown) or entry load (silent).
     * Coalesces concurrent calls; a user refresh joining a silent one in
     * flight still shows the indicator until it settles.
     */
    fun refresh(showIndicator: Boolean = true) {
        refreshTimeZone()
        onRefreshFeatures?.invoke()
        botStore?.refreshNow()
        // A pull re-reads the scratchlist lens too (web `triggerRefresh`), so a
        // failed or stale read is refreshed by the same gesture as the list.
        if (showIndicator) refreshScratchlistStatus()
        if (refreshJob?.isActive == true) {
            if (showIndicator) isRefreshing.value = true
            return
        }
        refreshJob = scope.launch {
            if (showIndicator) isRefreshing.value = true
            try {
                // Only a failed *sessions* fetch means "offline". Machines and
                // other stores are secondary: their failures must not
                // pin the offline banner over a perfectly live list (this
                // exact cascade shipped once — a machines decode error kept
                // the banner up while SSE streamed active sessions).
                sessionStore.refresh()
                isOffline.value = false
                lastRefreshedAt.value = nowMs()
                hasRefreshedOnce.value = true
                try {
                    machineStore.refresh()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Exception) {
                    _errors.tryEmit(SessionListError.MachinesRefreshFailed(error.message))
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                isOffline.value = true
            } finally {
                isRefreshing.value = false
            }
        }
    }

    /**
     * The machine chip (web `setMachineFilter`): narrows the list and — P6k —
     * persists the pick, so a reopened app lists the same machine (the web's
     * localStorage key). Null is All, stored as the absent key.
     */
    fun setMachineFilter(machineId: String?) {
        val next = machineId?.takeIf { it.isNotBlank() }
        machineFilter.value = next
        scope.launch { runCatching { orderStore.setMachineFilter(next) } }
    }

    /** Re-evaluate local dates on timezone broadcasts and foreground resume, even offline. */
    fun refreshTimeZone() {
        timeZone.value = zoneProvider()
    }

    /**
     * The process came back in front of the operator (the web's
     * `visibilitychange` resync): one silent read of the list, because the
     * stream is suspended while the page is hidden and the patches sent in the
     * meantime are not owed to it.
     */
    fun onForeground() {
        val resumed = !appForeground.value
        appForeground.value = true
        if (resumed) {
            foregroundResumedAt.value = nowMs()
            refresh(showIndicator = false)
        }
    }

    /** The process went behind something else: nothing of this page polls until it is back ([onForeground]). */
    fun onBackground() {
        appForeground.value = false
    }

    /**
     * Takes the outage's start on this page's own clock, once per outage: see [outageStartedHereMs].
     *
     * The engine's `outageStartedAtUptimeMs` is only read for *whether* there is an outage — is it non-null —
     * never for *when*: a number on another clock answers neither question about this one.
     */
    private fun stampOutageOnThisClock(state: ConnectionState) {
        val outage = state.phase != ConnectionState.Phase.Connected && state.outageStartedAtUptimeMs != null
        if (!outage) {
            outageStartedHereMs.value = null
            return
        }
        if (outageStartedHereMs.value == null) outageStartedHereMs.value = nowMs()
    }

    /**
     * The list's own polling while the SSE pipe is down — the one thing this
     * page asks for when no stream carries the answer ([SessionListFallbackPoll]).
     *
     * One collector over one gate: the stream comes back, the screen leaves, or
     * the process goes behind something, and the loop is cancelled where it
     * stands (`collectLatest`); a list with nothing under way waits longer than
     * one with a session connected or thinking. Nothing here touches the
     * indicator — a fallback read is not a pull-to-refresh, and a spinner that
     * appeared by itself every ten seconds would read as the list being broken.
     *
     * The outage's start is read from [outageStartedHereMs], **this page's** stamp, and never from the
     * engine's `outageStartedAtUptimeMs` (2026-12-12 audit, C): the engine's instant is measured on its
     * own monotonic clock (boot uptime, which is what a socket's staleness must be measured with), while
     * every clock in this method — the grace, the wake stamp, [nowMs] — is the page's (the hub's epoch
     * once it has a sample). The two subtracted give no duration at all: read as-is, the grace was
     * decades past, so the fallback asked the hub inside the 30 s blink it exists to wait out.
     */
    private suspend fun fallbackPoll() {
        data class Inputs(
            val active: Boolean,
            val foreground: Boolean,
            val connected: Boolean,
            /** When this page learned the outage began, on this page's clock; null while the stream is up. */
            val outageStartedAt: Long?,
            val resumedAt: Long,
        )
        combine(screenActive, appForeground, sseState, outageStartedHereMs, foregroundResumedAt) { active, foreground, connection, outageHere, resumedAt ->
            Inputs(active, foreground, connection.phase == ConnectionState.Phase.Connected, outageHere, resumedAt)
        }
            .distinctUntilChanged()
            .collectLatest { inputs ->
                val outageStartedAt = inputs.outageStartedAt
                if (outageStartedAt == null || !inputs.active || !inputs.foreground || inputs.connected) return@collectLatest
                // The grace counts from the wake as well: a page that comes back to a stream that has been down for
                // hours does not owe the hub a second read a moment after its own catch-up one.
                val startedAt = maxOf(outageStartedAt, inputs.resumedAt)
                // The outage has to outlive its grace before the first ask: a reconnect inside 30 s is not a fallback.
                val remaining = startedAt + SessionListFallbackPoll.LIST_FALLBACK_AFTER_MS - nowMs()
                if (remaining > 0) delay(remaining)
                while (SessionListFallbackPoll.shouldPoll(
                        screenActive = inputs.active,
                        foreground = inputs.foreground,
                        connected = inputs.connected,
                        outageStartedAtMs = startedAt,
                        nowMs = nowMs(),
                    )
                ) {
                    // The first ask lands as soon as the grace is over: the list has been stale for 30 s by then, and
                    // the interval is how often it is asked after that.
                    refresh(showIndicator = false)
                    delay(SessionListFallbackPoll.intervalFor(sessionStore.sessions.value))
                }
            }
    }

    /** Search-box input; blank disables filtering/ranking entirely. */
    fun setSearchQuery(query: String) {
        searchQuery.value = query
    }

    /**
     * Search-box scope toggle (web `setSearchMode`): keeps the query text,
     * so switching scope re-runs the other search on the same words.
     */
    fun setSearchMode(mode: SessionSearchMode) {
        _searchMode.value = mode
    }

    /**
     * Search match mode (web `setSearchMatchMode`): keep the rows the words
     * name, or every row but them. The query text and the scope stay.
     */
    fun setSearchMatchMode(mode: SessionSearchMatchMode) {
        _searchMatchMode.value = mode
    }

    /** Unread-lens toggle; transient — resets with the process like the web's. */
    fun setShowUnreadLens(enabled: Boolean) {
        showUnreadOnly.value = enabled
    }

    /** Active-only lens toggle; transient until the P2 Display settings screen persists it. */
    fun setActiveOnly(enabled: Boolean) {
        showActiveOnly.value = enabled
    }

    /**
     * Pin-in-progress toggle for this list. In the app Display settings drive
     * it (their flow overwrites this); tests set it directly.
     */
    fun setPinInProgress(enabled: Boolean) {
        pinInProgress.value = enabled
        pinInProgressMode.value = if (enabled) PinInProgressMode.ALL else PinInProgressMode.OFF
    }

    /**
     * Directory-grouped vs flat list. Persisted when [displayPrefs] is
     * wired (production); tests drive it without a store.
     */
    fun setGrouped(enabled: Boolean) {
        grouped.value = enabled
        val prefs = displayPrefs ?: return
        scope.launch { runCatching { prefs.setGrouped(enabled) } }
    }

    /**
     * Directory-group header tap (web `toggleGroup`): flips the group's
     * collapse state and persists the override. Rows always stay in
     * [SessionSectionUi.rows] — the screen just skips rendering them.
     */
    fun toggleDirectoryGroup(key: String) {
        val section = uiState.value.sections.firstOrNull {
            it.kind == SessionSectionKind.DIRECTORY && it.key == key
        } ?: return
        // A lens that forces the groups open (unread-only, Archived) owns its
        // own folds: they are what the header renders under that lens, and
        // they go with it — the saved folds are never written from here while
        // one is on, so leaving the lens restores what the operator had.
        val filterActive = isFilterForcingGroupsOpen(statusFilter.value, unreadOnly.value)
        val next = !isGroupCollapsed(
            key = key,
            rows = section.rows,
            selectedSessionId = selectedSessionId.value,
            // The same "a text query is active" the sections use — in either
            // scope, so a tap under a content search flips the same state the
            // header renders from.
            searching = uiState.value.searchQuery.isNotBlank(),
            overrides = collapseOverrides.value,
            filterActive = filterActive,
            filterOverrides = filterCollapseOverrides.value,
        )
        if (filterActive) {
            filterCollapseOverrides.value = filterCollapseOverrides.value + (key to next)
            return
        }
        collapseOverrides.value = collapseOverrides.value + (key to next)
        val prefs = groupCollapsePrefs ?: return
        scope.launch { runCatching { prefs.setOverride(hubKey, key, next) } }
    }

    /**
     * Web's auto-expand effect ([SessionListViewModel] note on
     * [autoExpandedSelectionKey]): the group holding the session the operator
     * just opened is unfolded so its row is in sight.
     *
     * Only a selected-session/group pair this page has not already handled is
     * considered — a live refresh of a running session would otherwise keep
     * re-opening a path the operator folded. And a move that is not navigation
     * (the selection did not change, the row merely re-grouped) leaves an
     * explicit fold alone. Unfolding is in memory only: it is the list's own
     * doing, not the operator's, so it never reaches the store (web
     * `setOverrides`).
     */
    private fun autoExpandSelectedGroup(state: SessionListUiState) {
        val selected = state.selectedSessionId
        if (selected == null) {
            autoExpandedSelectionKey = null
            previousSelection = null
            return
        }
        val group = state.sections.firstOrNull { section ->
            section.kind == SessionSectionKind.DIRECTORY && section.rows.any { it.id == selected }
        }
        if (group == null) {
            // The row floats in the pinned or in-progress bucket — it is in no
            // group to unfold — or it is not in this list at all (filtered
            // away, filtered out by a machine pick). Picking a row in a
            // floating bucket is still real navigation, so a later move of
            // that row must not count as one.
            if (state.rows.any { it.id == selected }) previousSelection = selected
            if (!state.isFiltering) autoExpandedSelectionKey = null
            return
        }
        val groupKey = group.key.orEmpty()
        val key = "$selected::$groupKey"
        if (autoExpandedSelectionKey == key) return
        autoExpandedSelectionKey = key

        val movedWithoutNavigation = previousSelection == selected
        previousSelection = selected
        // A fold the operator made (or one made under a lens) is not undone by
        // the row merely moving under it.
        if (movedWithoutNavigation && collapseOverrideFor(groupKey) == true) return
        expandGroup(groupKey)
    }

    /** The fold in force for [groupKey]: the lens's temporary one, else the saved one. */
    private fun collapseOverrideFor(groupKey: String): Boolean? =
        filterCollapseOverrides.value[groupKey] ?: collapseOverrides.value[groupKey]

    /**
     * Unfold [groupKey] in memory (web
     * `expandSelectedSessionCollapseOverrides`): an already-unfolded group is
     * left exactly as it is — including its saved fold, which is what comes
     * back when the list is rebuilt from the store.
     */
    private fun expandGroup(groupKey: String) {
        if (collapseOverrideFor(groupKey) == false) return
        if (isFilterForcingGroupsOpen(statusFilter.value, unreadOnly.value)) {
            filterCollapseOverrides.value = filterCollapseOverrides.value + (groupKey to false)
            return
        }
        collapseOverrides.value = collapseOverrides.value + (groupKey to false)
    }

    /**
     * A pinned / in-progress header tap: flip that section's saved fold. The
     * web keeps these two in `hapi.closed-sections.v1:<scope>` beside the
     * directory folds, and so does this — hub-scoped, so two accounts on one
     * phone keep their own.
     *
     * While any filter is on the list is forced open ([SessionListUiState.isFiltering]):
     * the header renders open under it, so a tap there is not an opinion about
     * the saved fold and records nothing — turning the filter off brings the
     * fold back exactly as the operator last left it.
     */
    fun setSectionCollapsed(kind: SessionSectionKind, collapsed: Boolean) {
        val fold = SessionSectionFold.of(kind) ?: return
        if (uiState.value.isFiltering) return
        sectionFolds.value = sectionFolds.value + (fold to collapsed)
        val prefs = groupCollapsePrefs ?: return
        scope.launch { runCatching { prefs.setSectionCollapsed(hubKey, fold, collapsed) } }
    }

    /**
     * A group's renamed display name (web `renameGroup`): its own name, or
     * null to go back to the directory's. Written locally first so the header
     * says it at once; the store's echo carries the same value.
     */
    fun renameDirectoryGroup(key: String, name: String?) {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() }
        val current = groupDisplay.value
        val names = current.names.toMutableMap()
        if (trimmed == null) names.remove(key) else names[key] = trimmed
        groupDisplay.value = current.copy(names = names)
        val prefs = groupDisplayPrefs ?: return
        scope.launch { runCatching { prefs.setName(hubKey, key, trimmed) } }
    }

    /** Float a directory group above the rest (web `sessions.group.pin`), or stop. */
    fun setDirectoryGroupPinned(key: String, pinned: Boolean) {
        val current = groupDisplay.value
        val pinnedKeys = current.pinned.toMutableSet()
        if (pinned) pinnedKeys += key else pinnedKeys -= key
        groupDisplay.value = current.copy(pinned = pinnedKeys)
        val prefs = groupDisplayPrefs ?: return
        scope.launch { runCatching { prefs.setPinned(hubKey, key, pinned) } }
    }

    /** Row action: park the watermark behind the current activity and pin the mark. */
    fun markSessionUnread(sessionId: String) {
        val summary = sessionStore.sessions.value.firstOrNull { it.id == sessionId } ?: return
        scope.launch {
            try {
                lastSeenStore.markUnread(sessionId, summary.readState)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Advisory only: the row reverts on the next server sync.
            }
        }
    }

    /** Toolbar action: clear the same sidebar-eligible unread sessions the badge counts. */
    fun markAllSessionsRead() {
        scope.launch {
            try {
                lastSeenStore.markAllSeen(SessionBadgeCounter.eligibleSessions(sessionStore.sessions.value))
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Advisory only: the rows revert on the next server sync.
            }
        }
    }

    /**
     * Sets the transient date-range lens. The two picks are normalized into
     * `[start, end]` — the web picker sorts its two clicks the same way. Not
     * persisted: a fresh ViewModel (process death, hub switch) starts clear,
     * matching the web's unpersisted `useState`.
     */
    fun setDateRange(startEpochDay: Long, endEpochDay: Long) {
        dateRange.value = SessionDateRange(
            startEpochDay = minOf(startEpochDay, endEpochDay),
            endEpochDay = maxOf(startEpochDay, endEpochDay),
        )
    }

    /** Clears the date-range lens (web: the picker footer `Clear` link). */
    fun clearDateRange() {
        dateRange.value = null
    }

    /** Web "Show" filter — persisted when the store reports it (web `hapi-session-list-status`). */
    fun setStatusFilter(status: SessionListStatus) {
        statusFilter.value = status
        scope.launch { runCatching { orderStore.setStatus(status) } }
    }

    /** Web "Unread only" lens — persisted when the store reports it (web `hapi-session-list-unread-only`). */
    fun setUnreadOnly(enabled: Boolean) {
        unreadOnly.value = enabled
        scope.launch { runCatching { orderStore.setUnreadOnly(enabled) } }
    }

    /** Web "Working only" lens (transient). */
    fun setWorkingOnly(enabled: Boolean) {
        workingOnly.value = enabled
    }

    /**
     * Web "Has scratchlist" lens (transient). Turning it on reads the hub
     * (`GET /api/sessions/scratchlist-status`); turning it off drops what was
     * read, so the next switch-on reads again — the lens is never filtered by
     * a stale answer. A new ViewModel (another hub) starts [ScratchlistStatus.Idle].
     */
    fun setScratchlistOnly(enabled: Boolean) {
        scratchlistOnly.value = enabled
        if (!enabled) {
            scratchlistJob?.cancel()
            scratchlistJob = null
            scratchlistStatus.value = ScratchlistStatus.Idle
            return
        }
        refreshScratchlistStatus()
    }

    /**
     * Web `refetchScratchlistSessionIds` — the lens's row of ids: [Loading]
     * while the hub is asked, [Ready] with its answer, [Failed] when the ask
     * fails (transport or decode). Safe to call while a read is in flight: the
     * newer read replaces the older one.
     */
    fun refreshScratchlistStatus() {
        if (!scratchlistOnly.value) return
        val fetch = fetchScratchlistSessionIds
        scratchlistJob?.cancel()
        if (fetch == null) {
            // No such read on this hub: the lens has nothing to filter by, and
            // saying "loading" forever would be a lie — it is simply empty.
            scratchlistStatus.value = ScratchlistStatus.Ready(emptySet())
            return
        }
        scratchlistStatus.value = ScratchlistStatus.Loading
        scratchlistJob = scope.launch {
            val next = try {
                ScratchlistStatus.Ready(fetch().toSet())
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                ScratchlistStatus.Failed
            }
            scratchlistStatus.value = next
        }
    }

    /** The failed read's "Retry" (web `sessions.filter.retry`). */
    fun retryScratchlistStatus() {
        refreshScratchlistStatus()
    }

    /** Persisted sort key (app-wide). */
    fun setSort(sort: SessionListSort) {
        scope.launch { orderStore.setSort(sort) }
    }

    /** Persisted Active first (app-wide). */
    fun setActiveFirst(enabled: Boolean) {
        scope.launch { orderStore.setActiveFirst(enabled) }
    }

    /** Reset the list's filter conditions without changing the search or the order. */
    fun clearFilters() {
        clearFilterState()
        scope.launch {
            runCatching {
                orderStore.replaceFilters(status = null, unreadOnly = false)
                orderStore.setMachineFilter(null)
            }
        }
    }

    private fun clearFilterState() {
        machineFilter.value = null
        dateRange.value = null
        statusFilter.value = SessionListStatus.All
        unreadOnly.value = false
        // "Active now" is a lens of the same menu: clearing the filters clears
        // it too (web `onReset` drops its `activeOnly` state with the rest).
        showActiveOnly.value = false
        workingOnly.value = false
        scratchlistOnly.value = false
        scratchlistJob?.cancel()
        scratchlistJob = null
        scratchlistStatus.value = ScratchlistStatus.Idle
    }

    /**
     * The sort and filter menu's "Reset to default" (web `onReset`): every
     * choice back to its default — the filters, then the order and the two
     * persisted view filters, which persist their reset (the web's
     * `updateSessionListView` removes the localStorage keys).
     */
    fun resetView() {
        clearFilterState()
        scope.launch {
            orderStore.setSort(SessionListOrder.Default.sort)
            orderStore.setActiveFirst(SessionListOrder.Default.activeFirst)
            runCatching {
                orderStore.replaceFilters(status = null, unreadOnly = false)
                orderStore.setMachineFilter(null)
            }
        }
    }

    /** Sync the selected row highlight without firing a read acknowledgement. */
    fun setSelectedSessionId(sessionId: String?) {
        selectedSessionId.value = sessionId
    }

    /** Keep the selected row visible under list filters; reading is acknowledged by the transcript. */
    fun onSessionOpened(sessionId: String) {
        selectedSessionId.value = sessionId
        // Stack semantic: opening a session stamps its read watermark (web
        // marks the observed head on chat open) so the unread lens drops it.
        val summary = sessionStore.sessions.value.firstOrNull { it.id == sessionId } ?: return
        scope.launch {
            try {
                lastSeenStore.markSeen(sessionId, summary.contentRevision ?: 0, summary.readState)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Advisory only: the unread lens reverts on the next sync.
            }
        }
    }

    /** Swipe action: mark the observed head of one session as read (iOS `markRead`). */
    fun markRead(sessionId: String) {
        val summary = sessionStore.sessions.value.firstOrNull { it.id == sessionId } ?: return
        scope.launch {
            try {
                lastSeenStore.markSeen(summary.id, summary.contentRevision ?: 0, summary.readState)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _errors.tryEmit(SessionListError.MarkReadFailed(sessionId, error.message))
            }
        }
    }

    /** `PUT /sessions/:id/pin` with optimistic re-sort; failures surface on [errors]. */
    fun setPinMode(sessionId: String, mode: PinMode) {
        scope.launch {
            try {
                sessionStore.setPinMode(sessionId, mode.wire)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _errors.tryEmit(SessionListError.PinFailed(sessionId, error.message))
            }
        }
    }

    /** `POST /sessions/:id/archive` for every live non-bot session in [groupKey] (web `ProjectGroupRow` Archive all). */
    fun archiveDirectoryGroup(groupKey: String) {
        // The same live-owner predicate the uiState combine observes — read at
        // execution time, so what runs is what the menu counted a moment ago.
        val botOwnedIds = liveBotHomeSessionIds(botListState.value)
        val targets = sessionStore.sessions.value.filter { summary ->
            SessionDirectoryGroups.keyOf(summary) == groupKey &&
                isSessionArchivable(summary) &&
                summary.id !in botOwnedIds
        }
        if (targets.isEmpty()) return
        scope.launch {
            // Every row of the group is being archived at once (web's
            // `Promise.allSettled` over per-session mutation keys): each is in
            // flight for its own delete prompt until its own answer lands.
            val marks = targets.map { markArchiving(it.id) }
            try {
                var firstFailure: Throwable? = null
                var succeeded = 0
                targets.forEach { summary ->
                    try {
                        sessionStore.archiveSession(summary.id)
                        succeeded += 1
                        _archived.tryEmit(ArchivedSession(summary.id, sessionTitle(summary)))
                    } catch (c: CancellationException) {
                        throw c
                    } catch (error: Exception) {
                        if (firstFailure == null) firstFailure = error
                    }
                }
                val failed = targets.size - succeeded
                if (failed > 0 && firstFailure != null) {
                    val err = firstFailure as Exception
                    // Web `dialog.archiveAll.failed`: the failure dialog says how
                    // many of how many the hub did not confirm — the rows already
                    // read as archived, so one hub sentence would speak for one
                    // row of several.
                    _errors.tryEmit(
                        SessionListError.ArchiveAllFailed(
                            targets.first().id,
                            failed = failed,
                            total = targets.size,
                            message = formatArchiveError(err),
                            neverAnswered = hubNeverAnswered(err),
                        ),
                    )
                }
            } finally {
                marks.forEach { it.close() }
            }
        }
    }

    /**
     * Home chats of the bots that still live somewhere (web `botOwningSession`
     * over a bots list): a failed or archived bot no longer lives anywhere,
     * so what was its conversation counts as an ordinary session again —
     * the group's archive-all targets it like any other row (web
     * `ProjectGroupRow` filters on `botOwningSession`). The one predicate
     * both readers share: the uiState combine feeds it the bots list it
     * observes, [archiveDirectoryGroup] the store's current value.
     */
    private fun liveBotHomeSessionIds(state: BotListState): Set<String> =
        (state as? BotListState.Loaded)
            ?.bots
            ?.filter { it.state != "failed" && it.state != "archived" }
            ?.mapNotNull { it.homeChatSessionId }
            ?.toSet()
            .orEmpty()

    private fun buildArchivableGroupCounts(
        sessions: List<SessionSummary>,
        botOwnedIds: Set<String>,
    ): Map<String, Int> {
        val counts = HashMap<String, Int>()
        sessions.forEach { summary ->
            if (isSessionArchivable(summary) && summary.id !in botOwnedIds) {
                val key = SessionDirectoryGroups.keyOf(summary)
                counts[key] = (counts[key] ?: 0) + 1
            }
        }
        return counts
    }

    // ---------------------------------------- content search (2a) body --

    /**
     * The candidate scope, with the same lenses the list body uses (web
     * `contentSearchCandidateSessions`): dedup + stub hiding, the app-wide
     * active-only lens, date range, the transient active-only lens, machine,
     * status, unread, working, scratchlist — each keeping the open session,
     * as the list's lenses do. [zone] is the live zone, so a timezone
     * broadcast re-derives the date-range scope.
     */
    private fun contentSearchCandidateSessionIds(
        corpus: CandidateCorpus,
        statusFilter: SessionListStatus,
        dateRange: SessionDateRange?,
        unreadOnly: Boolean,
        lenses: CandidateLenses,
        appActiveSessionsOnly: Boolean,
        zone: ZoneId,
    ): List<String> {
        val prepared = SessionListFilters.prepareSidebarSessions(corpus.sessions, corpus.selectedSessionId, nowMs())
        // The app-wide lens is the same "active" question the view's own lens
        // asks, job exception included — a row that drives a job while idle is
        // in scope for a search as much as it is on the list.
        val appActiveLensed = if (appActiveSessionsOnly) {
            SessionListFilters.filterActiveSessionsOnly(prepared, corpus.selectedSessionId, nowMs())
        } else {
            prepared
        }
        val timeScoped = if (dateRange == null) {
            appActiveLensed
        } else {
            appActiveLensed.filter { SessionDateRangeFilter.matches(it.updatedAt, dateRange, zone) }
        }
        // The transient active-only lens narrows the REQUEST scope too (web
        // applies `filterActiveSessionsOnly` to the candidates): filtering
        // it only at display time would spend the request limit on sessions
        // the list then hides.
        val activeOnlyScoped = if (lenses.activeOnly) {
            SessionListFilters.filterActiveSessionsOnly(timeScoped, corpus.selectedSessionId, nowMs())
        } else {
            timeScoped
        }
        val machineScoped = if (corpus.machineFilter == null) {
            activeOnlyScoped
        } else {
            activeOnlyScoped.filter { (it.metadata?.machineId ?: UNKNOWN_MACHINE_ID) == corpus.machineFilter }
        }
        // The scratchlist lens narrows the request too, and until its read
        // settles the scope is empty rather than "everything" — a request must
        // never carry rows the lens is about to hide.
        if (lenses.scratchlistOnly && lenses.scratchlist.isPending) return emptyList()
        val scratchlistIds = lenses.scratchlist.ids
        // The working lens narrows the REQUEST scope by the same predicate the list shows a row by
        // ([SessionBuckets.hasAgentForegroundWork], web `filterWorkingSessionsOnly`): a request must not carry
        // sessions the lens is about to hide — nor skip the ones it keeps (a turn under way, a background task).
        val visible = machineScoped.filter { summary ->
            summary.id == corpus.selectedSessionId || (
                statusFilter.includes(summary) &&
                    (!unreadOnly || LastSeenStore.isUnread(summary, corpus.lastSeen)) &&
                    (!lenses.workingOnly || SessionBuckets.hasAgentForegroundWork(summary)) &&
                    (!lenses.scratchlistOnly || summary.id in scratchlistIds)
                )
        }
        return visible.map { it.id }
    }

    /**
     * One content-search execution — the web effect body, as a
     * `collectLatest` action. The immediate settles (Idle, TooShort, the
     * local empty Ready, Loading) run before the first suspension, exactly
     * where the web effect body runs before arming its timer; a newer input
     * cancels this execution at its suspension point — the debounce delay,
     * or the in-flight request, whose socket then closes. [stop] cancels
     * this same coroutine from outside (safe for the collector) and bumps
     * the generation: an answer that already returned and is racing to
     * settle is refused, not just awaited.
     */
    private suspend fun runContentSearch(inputs: ContentSearchInputs) {
        val gateway = contentSearchGateway
        val normalized = normalizeContentSearchQuery(inputs.query)
        val execution = currentCoroutineContext()[Job]
        val generation = synchronized(contentSearchGate) {
            contentSearchExecution = execution
            contentSearchGeneration
        }
        when {
            gateway == null || !isContentSearchActive(inputs.mode, normalized) ->
                settleContentSearch(generation, ContentSearchState.Idle)
            normalized.codePoints().count() < CONTENT_SEARCH_MIN_QUERY_CODE_POINTS ->
                settleContentSearch(generation, ContentSearchState.TooShort)
            inputs.candidates.isEmpty() ->
                // An empty scope answers locally: no request, zero results.
                settleContentSearch(generation, ContentSearchState.Ready(emptyList(), hasPotentiallyIncompleteResults = false, query = normalized))
            else -> {
                // Clear the previous query's targets for the whole debounce
                // window (web resets the response before arming the timer):
                // nothing stays clickable while the new query settles.
                settleContentSearch(generation, ContentSearchState.Loading)
                delay(contentSearchDebounceMs)
                val response = try {
                    gateway.search(normalized, contentSearchLimit(inputs.candidates.size), inputs.candidates)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    // Transport failure ≠ zero results; the next debounce
                    // window retries, as on web.
                    settleContentSearch(generation, ContentSearchState.Error)
                    return
                }
                settleContentSearch(
                    generation,
                    ContentSearchState.Ready(response.results, response.hasPotentiallyIncompleteResults, normalized),
                )
            }
        }
    }

    /** Bumps the generation; every settle from an older one is dropped. */
    private fun beginContentSearchGeneration(): Int = synchronized(contentSearchGate) {
        contentSearchGeneration += 1
        contentSearchGeneration
    }

    /** Writes [state] only while [generation] is still the current one. */
    private fun settleContentSearch(generation: Int, state: ContentSearchState) {
        synchronized(contentSearchGate) {
            if (generation == contentSearchGeneration) contentSearchState.value = state
        }
    }

    /**
     * `POST /sessions/:id/archive` with optimistic removal — the one-click
     * archive of a conversation NOBODY lives in (web `handleQuickArchive`
     * under `archiveNeedsConfirmation === false`); failures surface on
     * [errors] (web `formatArchiveError`). This path never takes a bot with
     * it: the bot that lived in a conversation goes only through its own
     * confirmation ([archiveSessionConfirmed]), so a bot whose list lands
     * between the list's gate and this call is left for its own row — the
     * hub then lists it failed, and its row offers the archive. No bot is
     * re-looked-up here for the same reason: what the operator did not see
     * named does not go.
     */
    fun archiveSession(sessionId: String) {
        val title = sessionStore.sessions.value.firstOrNull { it.id == sessionId }?.let(::sessionTitle)
        scope.launch {
            // The delete prompt of this row (anywhere in the app) waits on it.
            val archiving = markArchiving(sessionId)
            try {
                sessionStore.archiveSession(sessionId)
                _archived.tryEmit(ArchivedSession(sessionId, title ?: sessionId))
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _errors.tryEmit(SessionListError.ArchiveFailed(sessionId, formatArchiveError(error), hubNeverAnswered(error)))
                // The row's optimistic restore may be stale: the hub may have
                // archived the session even though its answer never came back
                // (web `useSessionActions` invalidates the sessions query on
                // error). Best-effort refetch — one that fails says nothing
                // new; the failure dialog already spoke.
                try {
                    sessionStore.refresh()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                }
            } finally {
                archiving.close()
            }
        }
    }

    /**
     * `POST /sessions/:id/archive` for the confirmation a bot's home chat
     * opens (web `ArchiveSessionDialog`): suspending through BOTH the
     * conversation's archive and the bot's that lived in it, so the dialog
     * holds its confirm until the whole thing is done — and runs on [scope]
     * so it settles even when the dialog leaves composition mid-flight. A
     * refusal of the conversation surfaces on [errors] (the failure dialog,
     * as the one-click archive's does) and the call returns normally; the
     * bot's surfaces on [notices] only. Nothing is said of the success: the
     * dialog simply closes — no archived toast offering to reopen what a bot
     * lived in (the web's dialog path has no toast either).
     */
    suspend fun archiveSessionConfirmed(sessionId: String) {
        archiveSessionConfirmed(sessionId, botHomeChat.owningBot(sessionId))
    }

    /**
     * As [archiveSessionConfirmed], with the bot the confirmation actually
     * named — captured when it opened, as the web's hook closure holds it.
     * Null means the confirmation said nobody lives in that conversation,
     * and then nothing is cascaded, even if the bot list lands a linked bot
     * in between: what the operator did not see named does not go.
     */
    suspend fun archiveSessionConfirmed(sessionId: String, linkedBot: BotSummary?) {
        runOnScope(scope) {
            // One confirmation, one mark: the archive's refusal still clears it
            // (the `finally`), which is what lets a delete be confirmed after it.
            val archiving = markArchiving(sessionId)
            try {
                sessionStore.archiveSession(sessionId)
                archiveBotAfterSessionRemoval(linkedBot)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _errors.tryEmit(SessionListError.ArchiveFailed(sessionId, formatArchiveError(error), hubNeverAnswered(error)))
                // The hub may have archived the session even though its answer
                // never came back: reconcile the list with server truth
                // (web `useSessionActions` invalidates on error), best-effort.
                try {
                    sessionStore.refresh()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                }
            } finally {
                archiving.close()
            }
        }
    }

    /**
     * Best-effort archive of the bot that lived in a removed conversation
     * (web `archiveBotAfterRemoval`): a refusal is only said — as
     * [SessionListNotice.BotArchiveFailed], a toast naming the bot — and
     * never turns the removal that already succeeded into a failure. The
     * hub then lists the bot as failed, and its row offers the archive.
     */
    private suspend fun archiveBotAfterSessionRemoval(bot: BotSummary?) {
        when (val outcome = botHomeChat.archiveAfterRemoval(bot)) {
            is BotArchiveAfterRemoval.Refused -> _notices.tryEmit(SessionListNotice.BotArchiveFailed(outcome.bot.name))
            BotArchiveAfterRemoval.NotLinked, BotArchiveAfterRemoval.Archived -> Unit
        }
    }

    /**
     * `PATCH /sessions/:id` rename with optimistic `metadata.name` — suspending
     * so the rename dialog stays open until the hub answers and shows a refusal
     * inline (web `RenameSessionDialog`). Runs on [scope] so the store settles
     * even if the dialog leaves composition mid-flight. A blank name is no
     * request (the dialog never hands one); `null` is the dialog's cleared
     * field on a custom-named session: the name goes, the hub unlocks, and the
     * conversation's own auto title shows again (web `onRename(null, false)`).
     */
    suspend fun renameSession(sessionId: String, name: String?, titleLocked: Boolean? = null) {
        val trimmed = name?.trim()
        // A blank name is no request (the dialog never hands one); `null` is the cleared field.
        if (trimmed != null && trimmed.isEmpty()) return
        runOnScope(scope) { sessionStore.renameSession(sessionId, trimmed, titleLocked) }
    }

    /**
     * `PATCH /sessions/:id {titleLocked}` — the rename dialog's padlock while
     * the name was left alone (web `onRename(undefined, titleLocked)`), with the
     * optimistic `metadata.titleLocked` the list reads the padlock off.
     */
    suspend fun setSessionTitleLock(sessionId: String, titleLocked: Boolean) {
        runOnScope(scope) { sessionStore.setSessionTitleLock(sessionId, titleLocked) }
    }

    /**
     * `PATCH /sessions/:id/summary` with optimistic `metadata.summary` —
     * suspending for the rename dialog's generated-title save path, with the
     * padlock's state when the dialog sent it.
     */
    suspend fun updateSessionSummary(sessionId: String, text: String, titleLocked: Boolean? = null) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        runOnScope(scope) { sessionStore.updateSessionSummary(sessionId, trimmed, titleLocked) }
    }

    /**
     * `POST /sessions/:id/title-suggestion` — suspending (the rename dialog
     * awaits it inline); failures propagate to the caller's catch → dialog error.
     */
    suspend fun suggestSessionTitle(sessionId: String): String =
        sessionStore.suggestSessionTitle(sessionId)

    /** `POST /sessions/:id/external-refs/upsert` — links or updates the primary GitHub PR. */
    suspend fun upsertExternalRef(sessionId: String, ref: GithubPrExternalRef) {
        runOnScope(scope) { sessionStore.upsertExternalRef(sessionId, ref) }
    }

    /** `POST /sessions/:id/external-refs/remove-primary` — unlinks the primary GitHub PR. */
    suspend fun removePrimaryExternalRef(sessionId: String) {
        runOnScope(scope) { sessionStore.removePrimaryExternalRef(sessionId) }
    }

    fun refreshBots() {
        botStore?.refreshNow()
    }

    suspend fun archiveBot(botId: String) {
        botStore?.archiveBot(botId) ?: error("bots not wired")
    }

    suspend fun createBot(request: CreateBotRequest): BotSummary =
        botStore?.createBot(request) ?: error("bots not wired")

    suspend fun checkBotAgentAvailability(machineId: String): AgentAvailabilityResponse =
        botAgentAvailability?.invoke(machineId) ?: error("agent availability not wired")

    /**
     * `DELETE /sessions/:id` with optimistic removal — suspending so the delete
     * dialog stays open until the hub answers and shows a refusal inline (web
     * `DeleteSessionDialog`). Runs on [scope] so the store settles even if the
     * dialog leaves composition mid-flight. A bot that lives in that
     * conversation is archived with it, best-effort, after the delete
     * succeeded: a refusal of the bot's is said on [notices] and never fails
     * the delete that already succeeded.
     */
    suspend fun deleteSession(sessionId: String) {
        deleteSession(sessionId, botHomeChat.owningBot(sessionId))
    }

    /**
     * As [deleteSession], with the bot the confirmation actually named —
     * captured when it opened, as the web's hook closure holds it. Null means
     * the confirmation said nobody lives in that conversation, and then
     * nothing is cascaded, even if the bot list lands a linked bot in between.
     */
    suspend fun deleteSession(sessionId: String, linkedBot: BotSummary?) {
        deleteSession(sessionId, linkedBot, clearAttachedJobs = false)
    }

    /**
     * As [deleteSession], with the job-record clearing the row asked for
     * (tiann/hapi#1404): `clearAttachedJobs` is true when the row still holds
     * a `running` attached job. The store erases only the records that stopped
     * reporting (a live meter is the hub's to refuse, 2026-12-11 audit); false
     * — the web's "just delete" — lists nothing and lets the 409 flow say so.
     */
    suspend fun deleteSession(sessionId: String, linkedBot: BotSummary?, clearAttachedJobs: Boolean) {
        runOnScope(scope) {
            // The conversation first; only once it is gone does the bot that
            // lived in it go with it. A delete refusal still propagates to the
            // dialog, and then the bot is left alone (web).
            sessionStore.deleteSession(sessionId, clearAttachedJobs)
            archiveBotAfterSessionRemoval(linkedBot)
        }
    }

    fun syncCodexSession(summary: SessionSummary) {
        val syncCall = onSyncCodex ?: return
        val codexId = summary.metadata?.agentSessionId?.takeIf { it.isNotBlank() } ?: return
        if (summary.active || summary.metadata?.flavor != "codex") return
        scope.launch {
            try {
                val res = syncCall(
                    app.hapi.protocol.wire.CodexDesktopSyncRequest(
                        sessionIds = listOf(codexId),
                        cwd = summary.metadata?.path,
                        machineId = summary.metadata?.machineId,
                    ),
                )
                if (!res.success) {
                    _notices.tryEmit(SessionListNotice.SyncFailed(res.error))
                    return@launch
                }
                sessionStore.refresh()
                _notices.tryEmit(SessionListNotice.CodexSynced((res.syncedCount ?: 1).toLong()))
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                _notices.tryEmit(SessionListNotice.SyncFailed(e.message))
            }
        }
    }

    fun syncPiSession(summary: SessionSummary) {
        val syncCall = onSyncPi ?: return
        val piId = summary.metadata?.agentSessionId?.takeIf { it.isNotBlank() } ?: return
        if (summary.active || summary.metadata?.flavor != "pi") return
        scope.launch {
            try {
                val res = syncCall(
                    app.hapi.protocol.wire.PiImportSessionsRequest(
                        sessionIds = listOf(piId),
                        cwd = summary.metadata?.path,
                        machineId = summary.metadata?.machineId,
                    ),
                )
                val imported = res.results.firstOrNull { it.piSessionId == piId }
                val err = imported?.error
                if (err != null) {
                    when (err.code) {
                        "transcript_diverged" -> _notices.tryEmit(SessionListNotice.SyncPiDiverged)
                        "session_active" -> _notices.tryEmit(SessionListNotice.SyncPiActive)
                        else -> _notices.tryEmit(SessionListNotice.SyncFailed(err.message))
                    }
                    return@launch
                }
                if (imported == null) {
                    _notices.tryEmit(SessionListNotice.SyncFailed(res.error))
                    return@launch
                }
                sessionStore.refresh()
                _notices.tryEmit(SessionListNotice.PiSynced(imported.appended ?: 0L))
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                _notices.tryEmit(SessionListNotice.SyncFailed(e.message))
            }
        }
    }

    /**
     * `POST /sessions/:id/reopen` — success emits the (possibly superseding)
     * id on [reopened] so the screen navigates into it; 422 missing-metadata
     * and other failures surface on [errors] via [formatReopenError].
     */
    fun reopenSession(sessionId: String) {
        // A second tap while the hub is still answering is not a second
        // request (web `isSessionReopening`): the row spins, its menu waits.
        if (!reopeningIds.compareAndSetToAdd(sessionId)) return
        scope.launch {
            try {
                _reopened.tryEmit(sessionStore.reopenSession(sessionId).sessionId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _errors.tryEmit(SessionListError.ReopenFailed(sessionId, formatReopenError(error), hubNeverAnswered(error)))
            } finally {
                // The id the reopen was started with, not the one the hub may
                // answer with: a superseding id was never a key here.
                reopeningIds.update { it - sessionId }
            }
        }
    }

    /** Adds [sessionId] unless it is already in flight; false when it was (the caller sends nothing). */
    private fun MutableStateFlow<Set<String>>.compareAndSetToAdd(sessionId: String): Boolean {
        while (true) {
            val current = value
            if (sessionId in current) return false
            if (compareAndSet(current, current + sessionId)) return true
        }
    }

    // ------------------------------------------------------------ mapping --

    /** The four high-traffic sources: sessions, the live machine rows, the machine-name cache, read state. */
    private data class SessionListSources(
        val sessions: List<SessionSummary>,
        val machines: List<Machine>,
        val labels: Map<String, String>,
        val lastSeen: LastSeenState,
    )

    private fun buildUiState(
        sessions: List<SessionSummary>,
        machines: List<Machine>,
        lastSeen: LastSeenState,
        filter: String?,
        searchQuery: String,
        selectedSessionId: String?,
        /** Persisted machine id → name ([app.hapi.data.store.MachineLabelStore]); live rows still win. */
        labelCache: Map<String, String> = emptyMap(),
        collapseOverrides: Map<String, Boolean> = emptyMap(),
        groupDisplay: GroupDisplaySettings = GroupDisplaySettings(),
        showActiveSessionsOnly: Boolean = false,
        isRefreshing: Boolean,
        isOffline: Boolean,
        hasLoaded: Boolean,
        showUnreadOnly: Boolean,
        showActiveOnly: Boolean = false,
        pinInProgress: Boolean = false,
        pinInProgressMode: PinInProgressMode = if (pinInProgress) PinInProgressMode.ALL else PinInProgressMode.OFF,
        grouped: Boolean = SessionDisplayPrefs.DEFAULT_GROUPED,
        titleSuggestionAvailable: Boolean = false,
        dateRange: SessionDateRange? = null,
        statusFilter: SessionListStatus = SessionListStatus.All,
        unreadOnly: Boolean = false,
        workingOnly: Boolean = false,
        scratchlistOnly: Boolean = false,
        scratchlistStatus: ScratchlistStatus = ScratchlistStatus.Idle,
        order: SessionListOrder = SessionListOrder.Base,
        sessionPreviewLimit: Int = DisplaySettings.DEFAULT_SESSION_PREVIEW_LIMIT,
        detailedStatus: Boolean = false,
        searchMode: SessionSearchMode = SessionSearchMode.METADATA,
        searchMatchMode: SessionSearchMatchMode = SessionSearchMatchMode.DEFAULT,
        contentSearch: ContentSearchState = ContentSearchState.Idle,
        smoothIndicators: Boolean = true,
        filterOverrides: Map<String, Boolean> = emptyMap(),
        reopeningIds: Set<String> = emptySet(),
        sectionFolds: Map<SessionSectionFold, Boolean> = emptyMap(),
    ): SessionListUiState {
        // The web's `isFiltering`, over the whole page: with any lens or query
        // on, nothing folds — sections and groups are forced open, and a tap
        // on a header belongs to the lens, never to the saved fold.
        val filtering = isFiltering(
            status = statusFilter,
            unreadOnly = unreadOnly,
            searchQuery = searchQuery,
            dateRange = dateRange,
            scratchlistOnly = scratchlistOnly,
            showActiveOnly = showActiveOnly,
            workingOnly = workingOnly,
        )
        // Live names win over the cache (web `useMachineLabels`), so a rename
        // lands the moment the refreshed row does; the cache is what a machine
        // that is gone keeps, and what stops the label from falling back to an
        // id prefix.
        val names = mergeMachineLabels(machines, labelCache)
        val sessionMachineIds = sessions.map { it.metadata?.machineId ?: UNKNOWN_MACHINE_ID }.toSet()
        val nameCounts = names.filterKeys { it in sessionMachineIds }.values.groupingBy { it.lowercase(java.util.Locale.ROOT) }.eachCount()
        val shortIds = sessionMachineIds.associateWith { id ->
            var length = minOf(8, id.length)
            while (length < id.length && sessionMachineIds.any { it != id && it.take(length) == id.take(length) }) length++
            id.take(length)
        }

        // Derive choices before filtering so the selection cannot hide alternatives.
        val machinesById = machines.associateBy { it.id }
        // A machine's name, disambiguated by a short id when two machines are
        // called the same; an unlisted machine goes by its id (web
        // `resolveMachineLabel`).
        fun machineLabel(id: String): String {
            val name = names[id] ?: return shortIds[id] ?: id.take(8)
            val counted = nameCounts[name.lowercase(java.util.Locale.ROOT)] ?: 0
            return if (counted > 1) "$name · ${shortIds[id] ?: id.take(8)}" else name
        }
        val filters = sessions
            .groupBy { it.metadata?.machineId ?: UNKNOWN_MACHINE_ID }
            .map { (id, group) ->
                MachineFilterUi(
                    id = id,
                    label = machineLabel(id),
                    sessionCount = group.size,
                    unnamed = id !in names,
                    health = machinesById[id]?.let { machine ->
                        MachineHealthUi.present(machine.health, machine.metadata?.platform)
                    },
                )
            }
            .sortedWith(compareBy<MachineFilterUi> {
                when { it.id == UNKNOWN_MACHINE_ID -> 2; it.unnamed -> 1; else -> 0 }
            }.thenBy { it.label.lowercase(java.util.Locale.ROOT) }.thenBy { it.id })

        // The single machine's summary row (web `singleMachineItem`): one
        // machine means nothing to filter, but its name, count and health still
        // belong on the list. A machine whose sessions are all gone — a fresh
        // pair, or a lens that hid them — is read off the machines list and
        // counted 0, so its health stays visible (#1259).
        val machineSummary = when {
            filters.size == 1 -> filters[0]
            filters.isEmpty() && machines.size == 1 -> machines[0].let { machine ->
                MachineFilterUi(
                    id = machine.id,
                    label = machineLabel(machine.id),
                    sessionCount = 0,
                    unnamed = machine.id !in names,
                    health = MachineHealthUi.present(machine.health, machine.metadata?.platform),
                )
            }
            else -> null
        }

        // Match the selection invalidator while its collector catches up.
        val activeFilter = filter
            ?.takeIf { filters.size >= 2 && filters.any { chip -> chip.id == it } }

        // Choose the canonical agent-session views before applying filters,
        // so excluding a winner cannot resurrect an older duplicate. Restore
        // pinned/active order after dedup regroups the rows.
        val preparedEarly = sortSessionSummaries(
            SessionListFilters.prepareSidebarSessions(sessions, selectedSessionId, nowMs()),
        )

        // "Active sessions only" lens (web `filterActiveSessionsOnly`): hide
        // inactive sessions, but never the one the operator currently has
        // open — toggling the lens must not yank the selection out from
        // under them. Idle rows driving a job stay visible too (the lens's own
        // rule, `hasLiveUnarchivedJob`); order-preserving, so the sort above
        // survives.
        val corpus = if (showActiveSessionsOnly) {
            SessionListFilters.filterActiveSessionsOnly(preparedEarly, selectedSessionId, nowMs())
        } else {
            preparedEarly
        }

        // Content search (web `visibleSessions`' content branch): the rows
        // are the response's sessions, prepared like any corpus — then the
        // whole regular pipeline below re-applies (status, unread, date,
        // machine, active-only, the unread lens) and regroups them; the
        // hits never render as a global flat list. The machine chips and
        // the calendar hints keep deriving from the full corpus above, as
        // on web.
        val contentActive = isContentSearchActive(searchMode, searchQuery)
        val contentReady = if (contentActive) contentSearch as? ContentSearchState.Ready else null
        val contentResults = contentReady?.results ?: emptyList()
        val contentHits = if (contentActive) contentResults.associateBy { it.session.id } else emptyMap()

        // Web pipeline order (`SessionList.tsx`): the activity-day set and the
        // date-range lens both apply BEFORE the machine scope — the picker
        // keeps marking days that the date range or the machine filter would
        // hide, and the machine chips keep their full counts. Calendar hints
        // derive from the lensed corpus (web derives `sessionActivityDates`
        // from `allSessions` — post active-only, pre the other lenses).
        val activityDays = corpus
            .map { SessionDateRangeFilter.activityEpochDay(it.updatedAt, timeZone.value) }
            .toSet()
        val searchedCorpus = if (contentActive) {
            sortSessionSummaries(
                SessionListFilters.prepareSidebarSessions(contentResults.map { it.session }, selectedSessionId, nowMs()),
            )
        } else {
            corpus
        }
        val timeScoped = if (dateRange == null) {
            searchedCorpus
        } else {
            searchedCorpus.filter { SessionDateRangeFilter.matches(it.updatedAt, dateRange, timeZone.value) }
        }

        val machineScoped = if (activeFilter == null) {
            timeScoped
        } else {
            timeScoped.filter { (it.metadata?.machineId ?: UNKNOWN_MACHINE_ID) == activeFilter }
        }

        // Status and unread lenses never hide the open session (web). The
        // scratchlist lens is different: until its read settles there are no
        // ids to test against, so the web answers with no rows at all — the
        // list says why above the (empty) body instead of claiming a match
        // set it never looked at.
        val scratchlistIds = scratchlistStatus.ids
        val visible = if (scratchlistOnly && scratchlistStatus.isPending) {
            emptyList()
        } else {
            machineScoped.filter { summary ->
                summary.id == selectedSessionId || (
                    statusFilter.includes(summary) &&
                        (!unreadOnly || LastSeenStore.isUnread(summary, lastSeen)) &&
                        // Display side of the working lens: the running bucket's own predicate, so the two cannot
                        // disagree about what "working" means (web `filterWorkingSessionsOnly`).
                        (!workingOnly || SessionBuckets.hasAgentForegroundWork(summary)) &&
                        (!scratchlistOnly || summary.id in scratchlistIds)
                    )
            }
        }

        // Sidebar list body, matching the web list: collapse duplicate
        // agent-session views (resume/reopen chains) and hide fresh "new
        // session" stubs, then re-apply the canonical order — dedup regroups
        // rows and must not leave the store's pinned/active ordering behind.
        val prepared = sortSessionSummaries(
            SessionListFilters.prepareSidebarSessions(visible, selectedSessionId, nowMs()),
        )

        // Active-only lens, on the prepared list BEFORE search like the
        // reference — the search box only narrows further.
        val activeLensed = if (!showActiveOnly) {
            prepared
        } else {
            SessionListFilters.filterActiveSessionsOnly(prepared, selectedSessionId, nowMs())
        }

        // Text search: relevance ranking over the already-prepared corpus,
        // pins kept contiguous ahead of ordinary rows, base-order ties (web
        // keeps the default order while a query is active). The content
        // scope is not ranked by the box's text — its rows are the response,
        // kept in the persisted order like a query-less list (web passes its
        // `listView` comparator there, and its `hasTextQuery` is false).
        val searched = if (contentActive || searchQuery.isBlank()) {
            if (order == SessionListOrder.Base) activeLensed else sortSessionSummaries(activeLensed, order)
        } else if (searchMatchMode == SessionSearchMatchMode.EXCLUDE) {
            // Exclusion is a plain negation of the metadata match — the web
            // builds no relevance index for it, so the rows keep the list's
            // own order (pins still ahead, as the sort above left them).
            val labels = filters.associate { it.id to it.label }
            activeLensed.filter { summary ->
                SessionListFilters.sessionMatchesSearchMode(
                    session = summary,
                    query = searchQuery,
                    machineLabel = labels[summary.metadata?.machineId ?: UNKNOWN_MACHINE_ID] ?: "",
                    mode = SessionSearchMatchMode.EXCLUDE,
                )
            }
        } else {
            val machineLabels = filters.associate { it.id to it.label }
            val index = SessionListSearch.buildSessionSearchScoreIndex(activeLensed, searchQuery) { machineId ->
                machineLabels[machineId ?: UNKNOWN_MACHINE_ID] ?: ""
            }
            SessionListSearch.sortSessionsBySearchRelevancePreservingPins(
                activeLensed.filter { it.id in index.matchedIds },
                index,
            )
        }

        // Unread lens, after search like the web list: drop already-seen rows,
        // keep the open session. Not applied to the machine-filter choices or
        // the unread count below — both stay derived from the full list.
        val lensed = if (!showUnreadOnly) {
            searched
        } else {
            SessionListFilters.filterUnreadSessionsOnly(searched, selectedSessionId, lastSeen)
        }

        // With one machine — or a machine filter active — every visible row
        // shares the machine, so repeating it per row is noise.
        val showMachine = filters.size >= 2 && activeFilter == null

        // Multi-machine unfiltered view: directory-group headers carry the
        // machine label; the grouped rows' own meta line is not rendered.
        val machineLabels = if (showMachine) filters.associate { it.id to it.label } else emptyMap()

        val rows = lensed.map { summary ->
            val hit = if (contentActive) contentHits[summary.id] else null
            SessionRowUi(
                summary = summary,
                title = sessionTitle(summary),
                projectLabel = projectLabel(summary),
                worktreeLabel = worktreeLabel(summary),
                flavor = summary.metadata?.flavor,
                unread = LastSeenStore.isUnread(summary, lastSeen),
                machine = if (showMachine) filters.find { it.id == (summary.metadata?.machineId ?: UNKNOWN_MACHINE_ID) } else null,
                contentHit = hit?.let { result ->
                    ContentHitUi(
                        messageId = result.match.messageId,
                        // The Ready's own query, not the live box text: the
                        // two are independent hot flows, and while a new
                        // query is settling the uiState can meet the stale
                        // Ready for one emission — the hit must carry the
                        // query its snippets actually answer.
                        messageQuery = contentReady?.query ?: normalizeContentSearchQuery(searchQuery),
                        snippet = result.match.snippet,
                        truncated = result.match.truncated,
                    )
                },
                reopening = reopeningIds.isNotEmpty() && summary.id in reopeningIds,
            )
        }

        return SessionListUiState(
            rows = rows,
            sections = buildSessionSections(
                rows = rows,
                pinInProgressMode = pinInProgressMode,
                grouped = grouped,
                isSearching = searchQuery.isNotBlank(),
                searchOrdered = searchQuery.isNotBlank() && !contentActive,
                selectedSessionId = selectedSessionId,
                collapseOverrides = collapseOverrides,
                groupDisplay = groupDisplay,
                machineLabels = machineLabels,
                order = order,
                filterActive = isFilterForcingGroupsOpen(statusFilter, unreadOnly),
                filterOverrides = filterOverrides,
                openingSessionIds = reopeningIds,
                sectionFolds = sectionFolds,
                filtering = filtering,
                // Only the in-progress buckets read it, and they only *claim*: the hub's
                // clock, or none at all (`HubClock.hubNowMs`).
                nowMs = hubNowMs,
            ),
            groupPinnedKeys = groupDisplay.pinned,
            machineFilters = filters,
            activeMachineFilter = activeFilter,
            machineSummary = machineSummary,
            searchQuery = searchQuery,
            searchMode = searchMode,
            searchMatchMode = searchMatchMode,
            contentSearch = contentSearch,
            scratchlistStatus = scratchlistStatus,
            smoothIndicators = smoothIndicators,
            showUnreadOnly = showUnreadOnly,
            showActiveOnly = showActiveOnly,
            pinInProgress = pinInProgressMode != PinInProgressMode.OFF,
            pinInProgressMode = pinInProgressMode,
            grouped = grouped,
            isFiltering = filtering,
            unreadCount = SessionBadgeCounter.count(sessions, lastSeen),
            titleSuggestionAvailable = titleSuggestionAvailable,
            isRefreshing = isRefreshing,
            hasLoaded = hasLoaded,
            isOffline = isOffline,
            dateRange = dateRange,
            dateActivityEpochDays = activityDays,
            statusFilter = statusFilter,
            unreadOnly = unreadOnly,
            order = order,
        )
    }

    /**
     * Group the rendered rows into screen sections. Ungrouped (Android's flat
     * list; the web has none) the plain body keeps its old look. Grouped — the
     * web's list: a pinned section, the in-progress section, then directory
     * groups, in pinned-group → active-group → latest-updated order, or
     * search-relevance (first-encounter) order while the metadata search
     * orders rows; the content scope groups with the regular order (web
     * passes its `listView` comparator there).
     *
     * [isSearching] is "any text query is active" (either scope) — it keeps
     * groups open while filtering, like the web's `ephemeralFilter`.
     * [searchOrdered] additionally says the rows carry relevance order.
     * [filterActive] is a lens that forces the groups open (unread-only,
     * Archived), [filterOverrides] the folds made while it was on, and
     * [openingSessionIds] the reopens the hub is still answering.
     */
    private fun buildSessionSections(
        rows: List<SessionRowUi>,
        pinInProgressMode: PinInProgressMode,
        grouped: Boolean,
        isSearching: Boolean,
        searchOrdered: Boolean,
        selectedSessionId: String?,
        collapseOverrides: Map<String, Boolean> = emptyMap(),
        groupDisplay: GroupDisplaySettings = GroupDisplaySettings(),
        machineLabels: Map<String, String> = emptyMap(),
        order: SessionListOrder = SessionListOrder.Default,
        filterActive: Boolean = false,
        filterOverrides: Map<String, Boolean> = emptyMap(),
        openingSessionIds: Set<String> = emptySet(),
        /** The saved pinned / in-progress folds, absent = open. */
        sectionFolds: Map<SessionSectionFold, Boolean> = emptyMap(),
        /** Any lens or query is on: every section is forced open (web `isFiltering`). */
        filtering: Boolean = false,
        nowMs: () -> Long?,
    ): List<SessionSectionUi> {
        if (grouped) {
            return buildGroupedSections(
                rows = rows,
                pinInProgressMode = pinInProgressMode,
                isSearching = isSearching,
                searchOrdered = searchOrdered,
                selectedSessionId = selectedSessionId,
                collapseOverrides = collapseOverrides,
                groupDisplay = groupDisplay,
                machineLabels = machineLabels,
                order = order,
                filterActive = filterActive,
                filterOverrides = filterOverrides,
                openingSessionIds = openingSessionIds,
                sectionFolds = sectionFolds,
                filtering = filtering,
                nowMs = nowMs,
            )
        }
        val buckets = SessionBuckets.bucketSessionRows(rows, nowMs)
        val floatedRows = floatedRowsFor(buckets, pinInProgressMode)
        val body = rows.drop(buckets.pinned.size)
        return buildList {
            if (buckets.pinned.isNotEmpty()) {
                add(
                    SessionSectionUi(
                        kind = SessionSectionKind.PINNED,
                        rows = buckets.pinned,
                        collapsed = sectionCollapsed(SessionSectionFold.PINNED, sectionFolds, filtering),
                    ),
                )
            }
            if (pinInProgressMode != PinInProgressMode.OFF) {
                inProgressSection(buckets, pinInProgressMode, sectionFolds, filtering)?.let { add(it) }
                val unpinnedRest = body - floatedRows.toSet()
                if (unpinnedRest.isNotEmpty()) add(SessionSectionUi(SessionSectionKind.RECENT, unpinnedRest))
            } else if (body.isNotEmpty()) {
                // Off, nothing floats and the body is the list itself, in its order.
                add(SessionSectionUi(SessionSectionKind.RECENT, body))
            }
        }
    }

    private fun floatedRowsFor(buckets: SessionBucketsUi, mode: PinInProgressMode): List<SessionRowUi> = when (mode) {
        PinInProgressMode.OFF -> emptyList()
        PinInProgressMode.JOBS -> buckets.jobs
        PinInProgressMode.ALL -> buckets.jobs + buckets.working + buckets.pending
    }

    /** The In-progress section over [buckets] according to [mode] — null when nothing floats. */
    private fun inProgressSection(
        buckets: SessionBucketsUi,
        mode: PinInProgressMode,
        sectionFolds: Map<SessionSectionFold, Boolean> = emptyMap(),
        filtering: Boolean = false,
    ): SessionSectionUi? {
        val parts = when (mode) {
            PinInProgressMode.OFF -> emptyList()
            PinInProgressMode.JOBS -> listOf(SessionBucketUi(RunningBucket.JOBS, buckets.jobs))
            PinInProgressMode.ALL -> listOf(
                SessionBucketUi(RunningBucket.JOBS, buckets.jobs),
                SessionBucketUi(RunningBucket.WORKING, buckets.working),
                SessionBucketUi(RunningBucket.PENDING, buckets.pending),
            )
        }.filter { it.rows.isNotEmpty() }
        if (parts.isEmpty()) return null
        return SessionSectionUi(
            kind = SessionSectionKind.IN_PROGRESS,
            rows = parts.flatMap { it.rows },
            buckets = parts,
            collapsed = sectionCollapsed(SessionSectionFold.IN_PROGRESS, sectionFolds, filtering),
        )
    }

    /**
     * Web-list layout: global-pinned rows first (project pins stay in their
     * directory group, sorted first), then the in-progress section when the
     * preference floats work there, then the directory groups over everything
     * left.
     */
    private fun buildGroupedSections(
        rows: List<SessionRowUi>,
        pinInProgressMode: PinInProgressMode,
        isSearching: Boolean,
        searchOrdered: Boolean,
        selectedSessionId: String?,
        collapseOverrides: Map<String, Boolean>,
        groupDisplay: GroupDisplaySettings,
        machineLabels: Map<String, String>,
        order: SessionListOrder,
        filterActive: Boolean,
        filterOverrides: Map<String, Boolean>,
        openingSessionIds: Set<String>,
        sectionFolds: Map<SessionSectionFold, Boolean>,
        filtering: Boolean,
        nowMs: () -> Long?,
    ): List<SessionSectionUi> {
        val globalPinned = rows.filter { it.summary.globalPinned == true }
        val buckets = if (pinInProgressMode != PinInProgressMode.OFF) {
            SessionBuckets.bucketSessionRows(rows - globalPinned.toSet(), nowMs)
        } else {
            null
        }
        val floated = buckets?.let { floatedRowsFor(it, pinInProgressMode) }.orEmpty()
        val remaining = rows - globalPinned.toSet() - floated.toSet()

        val groups = if (searchOrdered) {
            // Metadata search: rows carry relevance order; groups keep first-encounter order.
            SessionDirectoryGroups.groupRowsInEncounterOrder(remaining)
        } else {
            // Otherwise — no query, or the content scope — the stable order:
            // content rows are response order re-sorted by the persisted
            // order, and groups follow it (web `hasTextQuery ? relevance : listView`).
            SessionDirectoryGroups.groupRows(remaining, order)
        }
        // Web `applyGroupDisplayNames` + `sortPinnedGroupsFirst`: a renamed
        // group says its name, a pinned one floats to the top, both keeping
        // the order they already have (the sort is stable).
        val titled = groups.map { group ->
            val custom = groupDisplay.names[group.key]
            if (custom.isNullOrBlank()) group else group.copy(title = custom)
        }
        val ordered = if (groupDisplay.pinned.isEmpty()) titled else {
            titled.sortedBy { if (it.key in groupDisplay.pinned) 0 else 1 }
        }

        // Directories whose every session floated into the pinned sections
        // still keep a header (web `actionOnlyGroups`), so copying the path and
        // starting a session in that directory stay one tap away. Nothing
        // appears while the pin-in-progress view is off — nothing floated — and
        // a search shows only what it matched.
        val actionOnly = if (pinInProgressMode == PinInProgressMode.OFF || isSearching) {
            emptyList()
        } else {
            val allGroups = if (searchOrdered) {
                SessionDirectoryGroups.groupRowsInEncounterOrder(rows - globalPinned.toSet())
            } else {
                SessionDirectoryGroups.groupRows(rows - globalPinned.toSet(), order)
            }
            SessionBuckets.actionOnlyGroups(allGroups, ordered.map { it.key }.toSet())
        }

        fun groupTitle(group: SessionDirectoryGroups.GroupUi): String {
            // Multi-machine unfiltered view: disambiguate same-named
            // directories across machines by suffixing the machine label
            // (web `groupTitle`); single-machine, unknown, or blank labels
            // stay bare.
            val machineLabel = machineLabels[group.key.substringBefore("::")]
            return if (!machineLabel.isNullOrBlank()) "${group.title} · $machineLabel" else group.title
        }

        return buildList {
            if (globalPinned.isNotEmpty()) {
                add(
                    SessionSectionUi(
                        kind = SessionSectionKind.PINNED,
                        rows = globalPinned,
                        collapsed = sectionCollapsed(SessionSectionFold.PINNED, sectionFolds, filtering),
                    ),
                )
            }
            buckets?.let { inProgressSection(it, pinInProgressMode, sectionFolds, filtering)?.let { add(it) } }
            ordered.forEach { group ->
                add(
                    SessionSectionUi(
                        kind = SessionSectionKind.DIRECTORY,
                        rows = group.rows,
                        title = groupTitle(group),
                        displayName = group.title,
                        key = group.key,
                        collapsed = isGroupCollapsed(
                            key = group.key,
                            rows = group.rows,
                            selectedSessionId = selectedSessionId,
                            searching = isSearching,
                            overrides = collapseOverrides,
                            filterActive = filterActive,
                            filterOverrides = filterOverrides,
                            openingSessionIds = openingSessionIds,
                        ),
                    ),
                )
            }
            // The action-only headers come last, as on web: they had rows
            // before those floated, so they are not above the groups that still
            // have some. Their name keeps the renamed display name.
            actionOnly.forEach { group ->
                val custom = groupDisplay.names[group.key]?.takeIf { it.isNotBlank() }
                val named = if (custom == null) group else group.copy(title = custom)
                add(
                    SessionSectionUi(
                        kind = SessionSectionKind.ACTION_ONLY,
                        rows = emptyList(),
                        title = groupTitle(named),
                        displayName = named.title,
                        key = named.key,
                    ),
                )
            }
        }
    }

    /** Aggregated non-session inputs so [combine] stays within its typed arity. */
    private data class ChromeState(
        val refreshing: Boolean,
        val offline: Boolean,
        val refreshedOnce: Boolean,
        val dateRange: SessionDateRange?,
        val lastRefreshedAt: Long? = null,
        val connectionStatus: HomeConnectionStatus? = null,
    )

    /**
     * Maps transport phases to quiet statuses, revealed only after the
     * outage has lasted [CONNECTION_REVEAL_MS]. The clock starts at the first
     * non-connected phase, so Connecting → Backoff does not restart it.
     * `Idle` means no subscription (not an outage) and shows nothing.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    private fun delayedConnectionStatus(source: Flow<ConnectionState>): Flow<HomeConnectionStatus?> {
        var outageSince: Long? = null
        return source
            .map {
                when (it.phase) {
                    ConnectionState.Phase.Connecting -> HomeConnectionStatus.Connecting
                    ConnectionState.Phase.Backoff -> HomeConnectionStatus.Reconnecting
                    ConnectionState.Phase.Suspended -> HomeConnectionStatus.Paused
                    ConnectionState.Phase.Connected, ConnectionState.Phase.Idle -> null
                }
            }
            .distinctUntilChanged()
            .transformLatest { status ->
                if (status == null) {
                    outageSince = null
                    emit(null)
                    return@transformLatest
                }
                val since = outageSince ?: nowMs().also { outageSince = it }
                val remaining = since + CONNECTION_REVEAL_MS - nowMs()
                if (remaining > 0) {
                    emit(null)
                    delay(remaining)
                }
                emit(status)
            }
    }

    companion object {
        /**
         * The web's `isFiltering`, over every condition this page has: a text
         * query in either scope, a date range, or one of the four row lenses —
         * plus the unread-only lens and the Archived status, which the web
         * spells as `listView.unreadOnly` and `isGroupCollapsed`'s archived
         * term. When it is on, nothing folds: sections and groups are forced
         * open, and a header tap belongs to the filter rather than to the
         * saved fold.
         *
         * The machine pick is deliberately not one of them: choosing a machine
         * is how the list is scoped, not a lens over the rows (the web does
         * not count it either), so the saved folds still answer under it.
         */
        fun isFiltering(
            status: SessionListStatus,
            unreadOnly: Boolean,
            searchQuery: String,
            dateRange: SessionDateRange?,
            scratchlistOnly: Boolean,
            showActiveOnly: Boolean,
            workingOnly: Boolean,
        ): Boolean =
            searchQuery.isNotBlank() ||
                dateRange != null ||
                scratchlistOnly ||
                showActiveOnly ||
                workingOnly ||
                unreadOnly ||
                status == SessionListStatus.Archived

        /**
         * A pinned / in-progress section's fold: forced open under any filter
         * ([filtering]), otherwise the saved fold — absent = open, which is
         * where a fresh account begins.
         */
        fun sectionCollapsed(
            fold: SessionSectionFold,
            folds: Map<SessionSectionFold, Boolean>,
            filtering: Boolean = false,
        ): Boolean = !filtering && folds[fold] == true

        /**
         * A lens that would hide what it was turned on for if the groups kept
         * their default fold (web `isGroupCollapsed`'s archived/unread terms):
         * Archived-only leaves every group without an active row — so all of
         * them would fold — and unread-only folds unread rows into quiet
         * groups. Both force the groups open; neither is persisted.
         */
        fun isFilterForcingGroupsOpen(status: SessionListStatus, unreadOnly: Boolean): Boolean =
            unreadOnly || status == SessionListStatus.Archived

        /**
         * Web collapse default (`SessionList.tsx` `isGroupCollapsed` tail): a
         * quiet group — no active, no pinned, not holding the open session —
         * starts collapsed; anything live starts expanded. A lens forcing the
         * groups open ([filterActive]) wins over that fold, and a row whose
         * reopen the hub is still answering keeps its group open so the
         * spinner is seen (web `reopeningSessionIds`).
         */
        fun defaultGroupCollapsed(
            rows: List<SessionRowUi>,
            selectedSessionId: String?,
            filterActive: Boolean = false,
            openingSessionIds: Set<String> = emptySet(),
        ): Boolean {
            // Archived-only would otherwise collapse every group; unread-only
            // would fold the very rows it kept.
            if (filterActive) return false
            // A row a reopen is in flight for stays in sight, wherever the
            // reopen was started (the row's menu, the archived toast, the
            // conversation view): group folding under it would hide the wait.
            if (openingSessionIds.isNotEmpty() && rows.any { it.id in openingSessionIds }) return false
            return rows.none { it.summary.active || it.summary.pinned == true } && rows.none { it.id == selectedSessionId }
        }

        /**
         * Group collapse state (web `isGroupCollapsed`): a fold made while a
         * lens is on (temporary, [filterOverrides]) beats everything; a text
         * query opens everything; an explicit saved fold wins over a lens; a
         * lens then keeps the rest open; otherwise the [defaultGroupCollapsed]
         * heuristic.
         */
        fun isGroupCollapsed(
            key: String,
            rows: List<SessionRowUi>,
            selectedSessionId: String?,
            searching: Boolean,
            overrides: Map<String, Boolean>,
            filterActive: Boolean = false,
            filterOverrides: Map<String, Boolean> = emptyMap(),
            openingSessionIds: Set<String> = emptySet(),
        ): Boolean {
            filterOverrides[key]?.let { return it }
            if (searching) return false
            // Web returns before `savedFolds`: a lens owns the fold, and the
            // saved one is what comes back when the lens is turned off.
            if (filterActive) return false
            overrides[key]?.let { return it }
            return defaultGroupCollapsed(rows, selectedSessionId, filterActive, openingSessionIds)
        }

        /** Web `useCursorChatStoreStatus` staleness window — re-probe after this. */
        const val CURSOR_PROBE_STALE_MS: Long = 5_000

        /** `getSessionTitle` (`web/src/lib/sessionTitle.ts`): name → summary → prompt title → path tail → id prefix. */
        fun sessionTitle(summary: SessionSummary): String {
            val metadata = summary.metadata
            metadata?.name?.takeIf { it.isNotEmpty() }?.let { return it }
            metadata?.summary?.text?.takeIf { it.isNotEmpty() }?.let { return it }
            // The hub's own title from the session's first prompt, ahead of what the path says.
            metadata?.promptTitle?.takeIf { it.isNotEmpty() }?.let { return it }
            metadata?.path?.let { path ->
                val tail = path.split('/').lastOrNull { it.isNotEmpty() }
                if (tail != null) return tail
            }
            return summary.id.take(8)
        }

        /**
         * Project identity: last two segments of the worktree base path,
         * session path fallback — `getSessionProjectLabel(getSessionProjectPath(…))`,
         * which the web's directory headers and rows share.
         */
        fun projectLabel(summary: SessionSummary): String? = projectLabel(summary.metadata?.worktree?.basePath ?: summary.metadata?.path)

        /** The same for a project path taken from wherever it is known (a session's detail, its summary). */
        fun projectLabel(path: String?): String? {
            if (path.isNullOrEmpty()) return null
            val parts = path.split('/', '\\').filter { it.isNotEmpty() }
            return when {
                parts.isEmpty() -> path
                parts.size == 1 -> parts[0]
                else -> "${parts[parts.size - 2]}/${parts[parts.size - 1]}"
            }
        }

        /**
         * `getWorktreeSessionLabel`: the worktree's name, else the last
         * segment of the worktree's path (the session's as fallback).
         */
        fun worktreeLabel(summary: SessionSummary): String? {
            val worktree = summary.metadata?.worktree ?: return null
            worktree.name.trim().takeIf { it.isNotEmpty() }?.let { return it }
            val path = (worktree.worktreePath ?: summary.metadata?.path ?: "").trimEnd('/', '\\')
            return path.split('/', '\\').filter { it.isNotEmpty() }.lastOrNull()
        }
    }
}

/** `PUT /sessions/:id/pin` modes. */
enum class PinMode(val wire: String) {
    None("none"),
    Project("project"),
    Global("global"),
}

/** A session the hub archived, and what its row was called (web `getSessionTitle` at the time). */
data class ArchivedSession(val id: String, val title: String)

sealed interface SessionListNotice {
    data class CodexSynced(val count: Long) : SessionListNotice
    data class PiSynced(val count: Long) : SessionListNotice
    data object SyncPiDiverged : SessionListNotice
    data object SyncPiActive : SessionListNotice
    data class SyncFailed(val detail: String?) : SessionListNotice

    /**
     * A bot whose conversation was archived or deleted could not be archived
     * with it (web `bots.ledger.archiveFailed`): said as a toast naming it —
     * [botName] — and never as a failure of the removal that already
     * succeeded. The hub then lists the bot as failed, and its row offers
     * the archive.
     */
    data class BotArchiveFailed(val botName: String) : SessionListNotice
}

sealed interface SessionListError {
    val sessionId: String
    val message: String?

    data class PinFailed(override val sessionId: String, override val message: String?) : SessionListError

    /** [message] is the hub's sentence when it gave one (web `formatArchiveError`); [neverAnswered] when the request did not get through at all. */
    data class ArchiveFailed(override val sessionId: String, override val message: String?, val neverAnswered: Boolean = false) : SessionListError

    /**
     * A group's Archive all only partly landed (web `ProjectGroupRow`'s
     * `Promise.allSettled`): [failed] of [total] sessions the hub did not
     * confirm, said as the web's `dialog.archiveAll.failed` — "n of M
     * sessions not archived" — rather than one row's refusal standing in for
     * the rest. [sessionId] is the first target, as the one-click archive's is.
     */
    data class ArchiveAllFailed(
        override val sessionId: String,
        val failed: Int,
        val total: Int,
        override val message: String? = null,
        val neverAnswered: Boolean = false,
    ) : SessionListError

    /** [message] is the hub's sentence when it gave one ([formatReopenError]); [neverAnswered] when the request did not get through at all. */
    data class ReopenFailed(override val sessionId: String, override val message: String?, val neverAnswered: Boolean = false) : SessionListError

    data class MarkReadFailed(override val sessionId: String, override val message: String?) : SessionListError

    /** Machines list refresh failed — advisory only, never the offline banner. */
    data class MachinesRefreshFailed(override val message: String?) : SessionListError {
        override val sessionId: String get() = ""
    }
}
