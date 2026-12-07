package app.hapi.companion.feature.sessions

import app.hapi.data.api.ApiError
import app.hapi.data.sse.ConnectionState
import app.hapi.data.store.LastSeenState
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.CursorChatStoreStatus
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.sortSessionSummaries
import java.time.ZoneId
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** Sessions whose metadata carries no machine id group under this filter id. */
const val UNKNOWN_MACHINE_ID: String = "__unknown__"

/** One rendered list row: the summary plus everything derived for display. */
data class SessionRowUi(
    val summary: SessionSummary,
    /** `getSessionTitle` port: name → summary text → path tail → id prefix. */
    val title: String,
    /** Secondary line: summary text, only when it is not already the title. */
    val subtitle: String?,
    /**
     * Single meta line, `project · worktree · machine`: project is the last
     * two segments of the worktree base path (session path fallback, the web
     * sidebar's group-name rule); the machine label is disambiguation only —
     * present only when several machines are known and no machine filter is
     * active. Full paths never render in the list (title tooltip territory
     * on web; here the session detail owns them).
     */
    val meta: String?,
    /** Raw flavor id (`claude`, `codex`, …); resolve labels via the catalog. */
    val flavor: String?,
    val unread: Boolean,
    val machine: MachineFilterUi? = null,
) {
    val id: String get() = summary.id
    val presence: SessionPresence get() = SessionPresence.of(summary)

    /** Only a running job is shown; finished ones leave no trace on the row. */
    val runningJob: AttachedJob? get() = summary.runningAttachedJob
}

/** Work that outlives the agent (tiann/hapi#1404); web `hasRunningAttachedJob`. */
val SessionSummary.runningAttachedJob: AttachedJob?
    get() = attachedJob?.takeIf { it.isRunning }

private val SessionSummary.hasUnarchivedJob: Boolean
    get() = runningAttachedJob != null && metadata?.lifecycleState != "archived"

/**
 * The agent icon's presence badge (web `SessionRowSummary`, #2296). Every
 * state has its own mark, so none is shown by the absence of one: solid and
 * pulsing while working (blue when only background tasks run), a ring when
 * connected and waiting, a power mark when stopped or archived. A running
 * attached job counts as working even when the agent is idle or gone.
 */
enum class SessionPresence {
    Working,
    Background,
    Waiting,
    Stopped;

    val pulses: Boolean get() = this == Working || this == Background

    companion object {
        /** Same precedence as web: background-only before an attached job. */
        fun of(summary: SessionSummary): SessionPresence = when {
            summary.active && !summary.thinking && summary.backgroundTaskCount > 0 -> Background
            (summary.active && summary.thinking) || summary.hasUnarchivedJob -> Working
            summary.active -> Waiting
            else -> Stopped
        }
    }
}

/**
 * Web "Show" filter. Archived means not connected: closed sessions and ones
 * whose CLI went away. A running attached job keeps an idle session under
 * Active and out of Archived (web #1404 exception).
 */
enum class SessionListStatus {
    All,
    Active,
    Archived;

    fun includes(summary: SessionSummary): Boolean {
        val live = summary.active || summary.hasUnarchivedJob
        return when (this) {
            All -> true
            Active -> live
            Archived -> !live
        }
    }
}

data class MachineFilterUi(
    /** Machine id or [UNKNOWN_MACHINE_ID]. */
    val id: String,
    val label: String,
    val sessionCount: Int,
    val unnamed: Boolean = false,
)

data class SessionListUiState(
    val rows: List<SessionRowUi>,
    /** Choices for the filter sheet, derived from all sessions. */
    val machineFilters: List<MachineFilterUi>,
    /** `null` = All. Always one of [machineFilters] ids (stale picks fall back). */
    val activeMachineFilter: String?,
    val isRefreshing: Boolean,
    /** True once either the snapshot or a refresh produced a list. */
    val hasLoaded: Boolean,
    /** Last refresh failed — show the offline banner over snapshot data. */
    val isOffline: Boolean,
    /** Transient date-range lens (web `customStart`/`customEnd` `useState`); null = off, never persisted. */
    val dateRange: SessionDateRange? = null,
    /** Transient "Show" filter; the open session always stays listed. */
    val statusFilter: SessionListStatus = SessionListStatus.All,
    /** Transient unread lens; the open session always stays listed. */
    val unreadOnly: Boolean = false,
    /**
     * Persisted sort key + Active first (ignored while searching). Defaults to
     * the uncustomized order so the toolbar dot never flashes before prefs load.
     */
    val order: SessionListOrder = SessionListOrder.Default,
    val grouped: Boolean = true,
    /**
     * Local epoch-days that carry any session activity — the picker's
     * activity hint, derived before any list filtering (web
     * `sessionActivityDates`, which keeps marking all days while a filter is
     * active). Duplicate views and hidden empty stubs are excluded first.
     */
    val dateActivityEpochDays: Set<Long> = emptySet(),
    /** Live search-box text; blank = no filtering/ranking. */
    val searchQuery: String = "",
    /** Last successful sessions fetch (epoch ms), for "Offline · updated …". */
    val lastRefreshedAt: Long? = null,
    /**
     * Transient global-SSE status, already delayed by [CONNECTION_REVEAL_MS]
     * so routine foreground reconnects never flash; null while connected.
     */
    val connectionStatus: HomeConnectionStatus? = null,
    /** Hub advertises the AI title-suggestion endpoint (health capability). */
    val titleSuggestionAvailable: Boolean = false,
) {
    val hasMachineFilters: Boolean get() = machineFilters.size >= 2
    val hasActiveFilters: Boolean
        get() = activeMachineFilter != null || dateRange != null || statusFilter != SessionListStatus.All || unreadOnly

    /** Filters or a non-default order: the toolbar button carries a dot (web). */
    val isCustomized: Boolean get() = hasActiveFilters || !order.isDefault || !grouped
    val isSearching: Boolean get() = searchQuery.isNotBlank()
}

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
class SessionListViewModel(
    private val sessionStore: SessionListStore,
    private val machineStore: MachineListStore,
    private val lastSeenStore: LastSeenStore,
    private val scope: CoroutineScope,
    /** Hub scope shared by the last-seen baseline and saved Home state. */
    internal val hubKey: String = "default",
    /** Current clock zone; resolved for every date derivation, including after resume. */
    private val zoneProvider: () -> ZoneId = ZoneId::systemDefault,
    /** Global SSE transport state (`SseEngine.connectionState(Global)`); none in tests by default. */
    connectionState: Flow<ConnectionState> = emptyFlow(),
    private val nowMs: () -> Long = System::currentTimeMillis,
    /**
     * Sort key + Active first. Home passes the persisted prefs; the default is
     * Home's unpersisted default, and the share picker passes the base order.
     */
    private val orderStore: SessionListOrderStore = InMemorySessionListOrderStore(),
    /**
     * Cursor chat-store probe (`GET /api/sessions/:id/cursor-chat-store`).
     * Fail-loud default: an unwired probe throws, which the gate catches as
     * "unknown" → soft-allow reopen + unverified hint (tiann/hapi#1084).
     * Navigation wires it to the hub API.
     */
    private val cursorChatStoreProbe: suspend (String) -> CursorChatStoreStatus = {
        error("cursor chat-store probe not wired")
    },
) {
    private val machineFilter = MutableStateFlow<String?>(null)
    private val statusFilter = MutableStateFlow(SessionListStatus.All)
    private val unreadOnly = MutableStateFlow(false)
    private val searchQuery = MutableStateFlow("")
    private val selectedSessionId = MutableStateFlow<String?>(null)
    private val isRefreshing = MutableStateFlow(false)
    private val isOffline = MutableStateFlow(false)
    private val hasRefreshedOnce = MutableStateFlow(false)
    private val lastRefreshedAt = MutableStateFlow<Long?>(null)
    private val connectionStatus = delayedConnectionStatus(connectionState)
        .stateIn(scope, SharingStarted.Eagerly, null)

    /** Transient date-range lens; null = no date filtering (web: unpersisted `useState`). */
    private val dateRange = MutableStateFlow<SessionDateRange?>(null)
    private val timeZone = MutableStateFlow(zoneProvider())

    private val _errors = MutableSharedFlow<SessionListError>(extraBufferCapacity = 8)

    /** Transient action failures (pin/archive/rename/delete/reopen) for a snackbar. */
    val errors: SharedFlow<SessionListError> = _errors.asSharedFlow()

    private val _reopened = MutableSharedFlow<String>(extraBufferCapacity = 4)

    /** Reopen succeeded — navigate into this (possibly superseding) session id. */
    val reopened: SharedFlow<String> = _reopened.asSharedFlow()

    /**
     * Hub capability `titleSuggestion` (drives the rename dialog's Suggest
     * button; web parity: `App.tsx` gates on `capabilities.titleSuggestion`).
     */
    private val _titleSuggestionAvailable = MutableStateFlow(false)

    // ------------------------------------------- Cursor chat-store gate (C) --

    /**
     * One row's probe lifecycle: `onDisk == null && !failed` = no settled
     * verdict yet. [refreshing] marks a re-probe in flight over a settled
     * verdict — web React Query keeps serving the cached `data` while it
     * refetches, so it never feeds the gate.
     */
    private data class CursorProbeEntry(
        val sessionId: String,
        val onDisk: Boolean? = null,
        val failed: Boolean = false,
        /** Set once a failed probe has been retried while its machine is online — stops list-SSE churn from re-probing in a loop. */
        val retriedOnMachineOnline: Boolean = false,
        val refreshing: Boolean = false,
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
     * within the 5s staleness window (web `staleTime: 5_000`). A re-probe
     * over a settled verdict keeps that verdict on screen while it runs
     * (web serves the cached query data during a background refetch): a
     * hung runner must not flip Reopen back to "Checking" for the hub's
     * whole RPC timeout.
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
        val initial = existing
            ?.takeIf { it.sessionId == summary.id && (it.onDisk != null || it.failed) }
            // Keep the settled verdict (and the machine-online retry cap);
            // only the staleness clock restarts.
            ?.copy(refreshing = true, startedAtMs = nowMs())
            ?: CursorProbeEntry(sessionId = summary.id, startedAtMs = nowMs())
        mutableCursorProbe.value = initial
        launchCursorProbe(initial)
    }

    /**
     * Runs one probe for [initial]'s row and CASes the settled entry over it
     * (the CAS drops the result if the row's sheet closed or re-probed in
     * between — never resurrect a closed gate).
     */
    private fun launchCursorProbe(initial: CursorProbeEntry) {
        scope.launch {
            val settled = try {
                initial.copy(onDisk = cursorChatStoreProbe(initial.sessionId).onDisk, failed = false, refreshing = false)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                initial.copy(onDisk = null, failed = true, refreshing = false)
            }
            mutableCursorProbe.compareAndSet(initial, settled)
        }
    }

    private var refreshJob: Job? = null

    init {
        // Failed-probe retry (#1084): the hub 503s the probe while the
        // row's machine is stopped (`no_machine_online`), so a failed probe
        // often just means "machine stopped". While the open sheet's row
        // holds a failed verdict and its machine is online, re-probe once so
        // a definitive verdict can replace the failure — bypassing the 5s
        // staleness window, which would otherwise keep serving the failed
        // verdict. This is level-triggered, not an edge: a probe that fails
        // while the machine is already online is retried at once (one extra
        // request per failure, harmless). The `retriedOnMachineOnline` flag
        // caps it at one retry per failure so session-list SSE churn cannot
        // re-probe in a loop while the machine stays online. A re-probe
        // already in flight (`refreshing`) is left to settle on its own.
        scope.launch {
            combine(
                mutableCursorProbe,
                sessionStore.sessions,
                machineStore.machines,
            ) { entry, sessions, machines -> Triple(entry, sessions, machines) }
                .collect { (entry, sessions, machines) ->
                    if (entry?.failed != true || entry.retriedOnMachineOnline) return@collect
                    if (entry.refreshing) return@collect
                    val machineId = sessions.firstOrNull { it.id == entry.sessionId }
                        ?.metadata?.machineId ?: return@collect
                    if (machines.none { it.id == machineId && it.active }) return@collect
                    val retried = entry.copy(
                        retriedOnMachineOnline = true,
                        refreshing = true,
                        startedAtMs = nowMs(),
                    )
                    if (!mutableCursorProbe.compareAndSet(entry, retried)) return@collect
                    launchCursorProbe(retried)
                }
        }
        scope.launch {
            combine(sessionStore.sessions, machineFilter) { _, filter -> filter }.collect { selected ->
                // Validate against the current snapshot, not an older combined
                // emission that may have queued before the user selected a row.
                val ids = sessionStore.sessions.value.map { it.metadata?.machineId ?: UNKNOWN_MACHINE_ID }.toSet()
                if (selected != null && (ids.size < 2 || selected !in ids)) {
                    machineFilter.compareAndSet(selected, null)
                }
            }
        }
        // Live SSE data is proof of connectivity: any list emission after a
        // failed refresh clears the stale offline banner (a device-observed
        // contradiction — active sessions updating under an "offline" banner).
        scope.launch {
            sessionStore.sessions.drop(1).collect { sessions ->
                if (isOffline.value) isOffline.value = false

            }
        }
        probeTitleSuggestion()
    }

    val uiState: StateFlow<SessionListUiState> = combine(
        combine(sessionStore.sessions, machineStore.machines, lastSeenStore.state) { sessions, machines, lastSeen ->
            Triple(sessions, machines, lastSeen)
        },
        combine(machineFilter, searchQuery, selectedSessionId, statusFilter, unreadOnly) { filter, query, selected, status, unread ->
            ListInputs(filter, query, selected, status, unread)
        },
        combine(
            combine(isRefreshing, isOffline, hasRefreshedOnce, dateRange, timeZone) { refreshing, offline, loaded, range, _ ->
                ChromeState(refreshing, offline, loaded, range)
            },
            lastRefreshedAt,
            connectionStatus,
            _titleSuggestionAvailable,
        ) { chrome, refreshedAt, status, titleSuggestion ->
            chrome.copy(lastRefreshedAt = refreshedAt, connectionStatus = status, titleSuggestionAvailable = titleSuggestion)
        },
        orderStore.order,
        orderStore.grouped,
    ) { (sessions, machines, lastSeen), inputs, chrome, order, grouped ->
        buildUiState(
            sessions = sessions,
            machines = machines,
            lastSeen = lastSeen,
            filter = inputs.machineFilter,
            searchQuery = inputs.searchQuery,
            selectedSessionId = inputs.selectedSessionId,
            isRefreshing = chrome.refreshing,
            isOffline = chrome.offline,
            hasLoaded = chrome.refreshedOnce || sessions.isNotEmpty(),
            dateRange = chrome.dateRange,
            statusFilter = inputs.statusFilter,
            unreadOnly = inputs.unreadOnly,
            order = order,
        ).copy(
            grouped = grouped,
            lastRefreshedAt = chrome.lastRefreshedAt,
            connectionStatus = chrome.connectionStatus,
            titleSuggestionAvailable = chrome.titleSuggestionAvailable,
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
        refresh(showIndicator = false)
        probeTitleSuggestion()
    }

    /** Screen exit. The hub-lifetime global pipe stays up by design. */
    fun stop() {
        refreshJob?.cancel()
    }

    /**
     * Pull-to-refresh / retry (indicator shown) or entry load (silent).
     * Coalesces concurrent calls; a user refresh joining a silent one in
     * flight still shows the indicator until it settles.
     */
    fun refresh(showIndicator: Boolean = true) {
        refreshTimeZone()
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
                // A list that just loaded proves the hub is reachable: recover
                // a capability probe that failed while it was not.
                if (!_titleSuggestionAvailable.value) probeTitleSuggestion()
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
     * Reads the hub's `titleSuggestion` capability into [_titleSuggestionAvailable].
     * The store caches a successful answer (including `false`), so repeated
     * probes are network-free once known; a probe that failed — the hub was
     * unreachable at start — is retried on the next screen entry and after the
     * next successful refresh, so Generate does not stay hidden for the
     * retained ViewModel's lifetime.
     */
    private fun probeTitleSuggestion() {
        scope.launch {
            try {
                _titleSuggestionAvailable.value = sessionStore.titleSuggestionAvailable()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Unreachable: stays off until the next probe.
            }
        }
    }

    fun setMachineFilter(machineId: String?) {
        machineFilter.value = machineId
    }

    /** Re-evaluate local dates on timezone broadcasts and foreground resume, even offline. */
    fun refreshTimeZone() {
        timeZone.value = zoneProvider()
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

    /** Web "Show" filter (transient, like the other sheet conditions). */
    fun setStatusFilter(status: SessionListStatus) {
        statusFilter.value = status
    }

    /** Web "Unread only" lens (transient). */
    fun setUnreadOnly(enabled: Boolean) {
        unreadOnly.value = enabled
    }

    /** Persisted sort key (app-wide). */
    fun setGrouped(enabled: Boolean) {
        scope.launch { orderStore.setGrouped(enabled) }
    }

    fun setSort(sort: SessionListSort) {
        scope.launch { orderStore.setSort(sort) }
    }

    /** Persisted Active first (app-wide). */
    fun setActiveFirst(enabled: Boolean) {
        scope.launch { orderStore.setActiveFirst(enabled) }
    }

    /** Reset the consolidated sheet's conditions without changing the search or the order. */
    fun clearFilters() {
        machineFilter.value = null
        dateRange.value = null
        statusFilter.value = SessionListStatus.All
        unreadOnly.value = false
    }

    /** Search-box input; blank disables filtering/ranking entirely. */
    fun setSearchQuery(query: String) {
        searchQuery.value = query
    }

    /** Keep the selected row visible under list filters; reading is acknowledged by the transcript. */
    fun onSessionOpened(sessionId: String) {
        selectedSessionId.value = sessionId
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

    /** `POST /sessions/:id/archive` with optimistic removal; failures surface on [errors]. */
    fun archiveSession(sessionId: String) {
        scope.launch {
            try {
                sessionStore.archiveSession(sessionId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _errors.tryEmit(SessionListError.ArchiveFailed(sessionId, error.message))
            }
        }
    }

    /** `PATCH /sessions/:id` rename with optimistic `metadata.name`; failures surface on [errors]. */
    fun renameSession(sessionId: String, name: String) {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return
        scope.launch {
            try {
                sessionStore.renameSession(sessionId, trimmed)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _errors.tryEmit(SessionListError.RenameFailed(sessionId, error.message))
            }
        }
    }

    /** `PATCH /sessions/:id/summary` with optimistic `metadata.summary`; failures surface on [errors]. */
    fun updateSessionSummary(sessionId: String, text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        scope.launch {
            try {
                sessionStore.updateSessionSummary(sessionId, trimmed)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _errors.tryEmit(SessionListError.SummaryFailed(sessionId, error.message))
            }
        }
    }

    /**
     * `POST /sessions/:id/title-suggestion` — suspending (the rename dialog
     * awaits it inline); failures propagate to the caller's catch → dialog error.
     */
    suspend fun suggestSessionTitle(sessionId: String): String =
        sessionStore.suggestSessionTitle(sessionId)

    /** `DELETE /sessions/:id` with optimistic removal; 409 while active gets explicit wording (in the UI). */
    fun deleteSession(sessionId: String) {
        scope.launch {
            try {
                sessionStore.deleteSession(sessionId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                val stillActive = error is ApiError && error.status == 409
                _errors.tryEmit(
                    SessionListError.DeleteFailed(
                        sessionId = sessionId,
                        message = if (stillActive) null else error.message,
                        stillActive = stillActive,
                    ),
                )
            }
        }
    }

    /**
     * `POST /sessions/:id/reopen` — success emits the (possibly superseding)
     * id on [reopened] so the screen navigates into it; 422 missing-metadata
     * and other failures surface on [errors] via [formatReopenError].
     */
    fun reopenSession(sessionId: String) {
        scope.launch {
            try {
                _reopened.tryEmit(sessionStore.reopenSession(sessionId).sessionId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _errors.tryEmit(SessionListError.ReopenFailed(sessionId, formatReopenError(error)))
            }
        }
    }

    // ------------------------------------------------------------ mapping --

    private fun buildUiState(
        sessions: List<SessionSummary>,
        machines: List<Machine>,
        lastSeen: LastSeenState,
        filter: String?,
        searchQuery: String,
        selectedSessionId: String?,
        isRefreshing: Boolean,
        isOffline: Boolean,
        hasLoaded: Boolean,
        dateRange: SessionDateRange? = null,
        statusFilter: SessionListStatus = SessionListStatus.All,
        unreadOnly: Boolean = false,
        order: SessionListOrder = SessionListOrder.Base,
    ): SessionListUiState {
        // Use one current zone for both filtering and the calendar activity marks.
        val zone = zoneProvider()
        val names = machines.mapNotNull { machine ->
            val metadata = machine.metadata ?: return@mapNotNull null
            val name = metadata.displayName?.trim()?.takeIf { it.isNotEmpty() }
                ?: metadata.host.trim().takeIf { it.isNotEmpty() }
            name?.let { machine.id to it }
        }.toMap()
        val sessionMachineIds = sessions.map { it.metadata?.machineId ?: UNKNOWN_MACHINE_ID }.toSet()
        val nameCounts = names.filterKeys { it in sessionMachineIds }.values.groupingBy { it.lowercase(java.util.Locale.ROOT) }.eachCount()
        val shortIds = sessionMachineIds.associateWith { id ->
            var length = minOf(8, id.length)
            while (length < id.length && sessionMachineIds.any { it != id && it.take(length) == id.take(length) }) length++
            id.take(length)
        }

        // Derive choices before filtering so the selection cannot hide alternatives.
        val filters = sessions
            .groupBy { it.metadata?.machineId ?: UNKNOWN_MACHINE_ID }
            .map { (id, group) ->
                MachineFilterUi(
                    id = id,
                    label = names[id]?.let { name ->
                        if (nameCounts[name.lowercase(java.util.Locale.ROOT)]!! > 1) "$name · ${shortIds.getValue(id)}" else name
                    } ?: shortIds.getValue(id),
                    sessionCount = group.size,
                    unnamed = id !in names,
                )
            }
            .sortedWith(compareBy<MachineFilterUi> {
                when { it.id == UNKNOWN_MACHINE_ID -> 2; it.unnamed -> 1; else -> 0 }
            }.thenBy { it.label.lowercase(java.util.Locale.ROOT) }.thenBy { it.id })

        // Match the selection invalidator while its collector catches up.
        val activeFilter = filter
            ?.takeIf { filters.size >= 2 && filters.any { chip -> chip.id == it } }

        // Choose the canonical agent-session views before applying filters,
        // so excluding a winner cannot resurrect an older duplicate. Restore
        // pinned/active order after dedup regroups the rows.
        val prepared = sortSessionSummaries(
            SessionListFilters.prepareSidebarSessions(sessions, selectedSessionId),
        )

        // Calendar hints derive from the full sidebar corpus, before date,
        // machine, or search filtering (web `sessionActivityDates`). Machine
        // choices above retain their full source-snapshot counts.
        val activityDays = prepared
            .map { SessionDateRangeFilter.activityEpochDay(it.updatedAt, zone) }
            .toSet()
        val timeScoped = if (dateRange == null) {
            prepared
        } else {
            prepared.filter { SessionDateRangeFilter.matches(it.updatedAt, dateRange, zone) }
        }

        val machineScoped = if (activeFilter == null) {
            timeScoped
        } else {
            timeScoped.filter { (it.metadata?.machineId ?: UNKNOWN_MACHINE_ID) == activeFilter }
        }

        // Status and unread lenses never hide the open session (web).
        val visible = machineScoped.filter { summary ->
            summary.id == selectedSessionId || (
                statusFilter.includes(summary) &&
                    (!unreadOnly || LastSeenStore.isUnread(summary, lastSeen))
                )
        }

        // Text search: relevance ranking over the already-prepared corpus,
        // pins kept contiguous ahead of ordinary rows, base-order ties (web
        // keeps the default order while a query is active).
        val searched = if (searchQuery.isBlank()) {
            if (order == SessionListOrder.Base) visible else sortSessionSummaries(visible, order)
        } else {
            val machineLabels = filters.associate { it.id to it.label }
            val index = SessionListSearch.buildSessionSearchScoreIndex(visible, searchQuery) { machineId ->
                machineLabels[machineId ?: UNKNOWN_MACHINE_ID] ?: ""
            }
            SessionListSearch.sortSessionsBySearchRelevancePreservingPins(
                visible.filter { it.id in index.matchedIds },
                index,
            )
        }

        // With one machine — or a machine filter active — every visible row
        // shares the machine, so repeating it per row is noise.
        val showMachine = filters.size >= 2 && activeFilter == null

        val rows = searched.map { summary ->
            val title = sessionTitle(summary)
            val summaryText = summary.metadata?.summary?.text?.takeIf { it.isNotBlank() }
            SessionRowUi(
                summary = summary,
                title = title,
                subtitle = summaryText?.takeIf { it != title },
                meta = buildList {
                    projectLabel(summary)?.let(::add)
                    summary.metadata?.worktree?.let { add(it.name.ifBlank { it.branch }) }
                }.takeIf { it.isNotEmpty() }?.joinToString(" · "),
                flavor = summary.metadata?.flavor,
                unread = LastSeenStore.isUnread(summary, lastSeen),
                machine = if (showMachine) filters.find { it.id == (summary.metadata?.machineId ?: UNKNOWN_MACHINE_ID) } else null,
            )
        }

        return SessionListUiState(
            rows = rows,
            machineFilters = filters,
            activeMachineFilter = activeFilter,
            searchQuery = searchQuery,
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

    /** Row-selection inputs, aggregated so [combine] stays within its typed arity. */
    private data class ListInputs(
        val machineFilter: String?,
        val searchQuery: String,
        val selectedSessionId: String?,
        val statusFilter: SessionListStatus,
        val unreadOnly: Boolean,
    )

    /** Aggregated non-session inputs so [combine] stays within its typed arity. */
    private data class ChromeState(
        val refreshing: Boolean,
        val offline: Boolean,
        val refreshedOnce: Boolean,
        val dateRange: SessionDateRange?,
        val lastRefreshedAt: Long? = null,
        val connectionStatus: HomeConnectionStatus? = null,
        val titleSuggestionAvailable: Boolean = false,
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
        /** Web `useCursorChatStoreStatus` staleness window — re-probe after this. */
        const val CURSOR_PROBE_STALE_MS: Long = 5_000

        /** `getSessionTitle` (`web/src/lib/sessionTitle.ts`). */
        fun sessionTitle(summary: SessionSummary): String {
            val metadata = summary.metadata
            metadata?.name?.takeIf { it.isNotEmpty() }?.let { return it }
            metadata?.summary?.text?.takeIf { it.isNotEmpty() }?.let { return it }
            metadata?.path?.let { path ->
                val tail = path.split('/').lastOrNull { it.isNotEmpty() }
                if (tail != null) return tail
            }
            return summary.id.take(8)
        }

        /**
         * Project identity for the meta line: last two segments of the
         * worktree base path, session path fallback — mirrors the web
         * sidebar's `getGroupDisplayName` rule (`SessionList.tsx`).
         */
        fun projectLabel(summary: SessionSummary): String? {
            val path = summary.metadata?.worktree?.basePath ?: summary.metadata?.path
            if (path.isNullOrEmpty()) return null
            val parts = path.split('/', '\\').filter { it.isNotEmpty() }
            return when {
                parts.isEmpty() -> path
                parts.size == 1 -> parts[0]
                else -> "${parts[parts.size - 2]}/${parts[parts.size - 1]}"
            }
        }
    }
}

/** `PUT /sessions/:id/pin` modes. */
enum class PinMode(val wire: String) {
    None("none"),
    Project("project"),
    Global("global"),
}

sealed interface SessionListError {
    val sessionId: String
    val message: String?

    data class PinFailed(override val sessionId: String, override val message: String?) : SessionListError
    data class ArchiveFailed(override val sessionId: String, override val message: String?) : SessionListError
    data class RenameFailed(override val sessionId: String, override val message: String?) : SessionListError
    data class SummaryFailed(override val sessionId: String, override val message: String?) : SessionListError
    data class DeleteFailed(
        override val sessionId: String,
        override val message: String?,
        /** `DELETE` answered 409 — session still active; UI shows the archive-first wording. */
        val stillActive: Boolean = false,
    ) : SessionListError
    data class ReopenFailed(override val sessionId: String, override val message: String?) : SessionListError

    data class MarkReadFailed(override val sessionId: String, override val message: String?) : SessionListError

    /** Machines list refresh failed — advisory only, never the offline banner. */
    data class MachinesRefreshFailed(override val message: String?) : SessionListError {
        override val sessionId: String get() = ""
    }
}
