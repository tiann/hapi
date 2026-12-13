package app.hapi.companion.feature.sessions

import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.text.format.DateUtils
import android.widget.Toast
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListItemInfo
import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Surface
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.TooltipState
import androidx.compose.material3.rememberTooltipState
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.mapSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.State
import androidx.compose.runtime.withFrameNanos
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import app.hapi.companion.R
import app.hapi.companion.ui.components.AgentFlavorIcon
import app.hapi.companion.ui.components.HapiActionMenuAt
import app.hapi.companion.ui.components.HapiActionMenuGap
import app.hapi.companion.ui.components.HapiActionMenuHeading
import app.hapi.companion.ui.components.HapiActionMenuItem
import app.hapi.companion.ui.components.rememberLoopFraction
import app.hapi.companion.ui.components.rememberPulseAlpha
import app.hapi.companion.ui.components.rememberSpinnerTurns
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiToastAction
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.ui.components.HapiMenuAnchor
import app.hapi.companion.ui.components.shape
import app.hapi.companion.ui.components.spec
import app.hapi.companion.ui.components.webIcon
import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokenSet
import app.hapi.companion.ui.theme.LocalHapiExtendedColors
import app.hapi.companion.ui.theme.LocalHapiTokens
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.store.BotListState
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.AttachedJobPrimaryState
import app.hapi.protocol.wire.botOwningSession
import app.hapi.protocol.wire.PrChipDisplayProfile
import app.hapi.protocol.wire.getPrimaryGithubPrRef
import app.hapi.protocol.wire.PendingRequest
import app.hapi.protocol.wire.SessionListForkMode
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.listForkMode
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SummaryPatching
import app.hapi.protocol.wire.SummaryText
import app.hapi.protocol.wire.TodoProgress
import app.hapi.protocol.wire.formatCompactElapsed
import app.hapi.protocol.wire.formatJobQuantity
import app.hapi.protocol.wire.jobClaim
import java.text.DateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt
import app.hapi.companion.feature.settings.RestartSessionDialog
import app.hapi.companion.feature.settings.SingleRestartState
import app.hapi.companion.feature.settings.SingleSessionRestart
import app.hapi.companion.feature.settings.SingleSessionRestartGateway
import app.hapi.companion.feature.settings.restartMenuDisabledReason
import app.hapi.companion.feature.chat.trace.SessionOpenTraceDialog
import app.hapi.protocol.wire.SessionRestartOutcomes
import app.hapi.protocol.wire.SessionRestartResponse
import app.hapi.protocol.wire.SessionRestartRun
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch



/**
 * The session list (B-M2b) — standalone screen: navigation and app graph stay
 * outside; taps surface through [onOpenSession].
 *
 * Inventory (the web's `SessionList.tsx` and `SessionRowSummary.tsx`):
 * - offline banner over snapshot data, amber "Offline · updated …" notice
 *   with Retry (only a failed refresh; transient SSE states surface as a
 *   quiet top-bar subtitle after 2s), search box (relevance-ranked, port of
 *   the web sidebar search), pull-to-refresh, empty state + no-search-results
 *   + no-unread + no-active states. The filters live in the header's
 *   sort-and-filter menu ([SessionViewMenu]) and "mark all as read" in the
 *   header: between the toolbar and the rows there is nothing, as on web;
 * - duplicate agent-session views are collapsed and fresh "new session"
 *   stubs hidden (ViewModel pipeline, web sidebar parity);
 * - sections, as the web lays them out (`pl-1.5 pr-2 pb-2 gap-1`): sessions
 *   pinned everywhere under a header of their own; with "pin in progress"
 *   on, an "In progress" section — jobs, working, pending — over the
 *   directories; then the directory groups, each a sticky header and its
 *   rows 16px in, 2px apart, folded past the preview limit behind an
 *   "Expand n" button. Ungrouped (Android's flat list; the web has none) the
 *   plain body keeps its old look. Rows follow the persisted order (Active
 *   first and the sort key within the pin tiers), except while searching;
 * - per row, 40px tall: a 24px flavor icon whose presence mark gives every
 *   state its own look (working: solid and breathing / waiting: a ring /
 *   stopped: a power mark), then the title — half strength when the session
 *   is not connected, semibold when unread and at rest — with a model error,
 *   a request, a scheduled message and a task as marks after it, and the
 *   time ("10分钟前", `2026/11/16` past a week) at the end beside todos, a
 *   pending count, and a spinner while work runs or else an 8px unread dot;
 *   under it a running attached job's line (what is left or the percent, the
 *   elapsed time, amber and "stale" after 15 minutes without a heartbeat, a
 *   64×4 bar) and the line that names the project and the machine — or, in
 *   a directory, the worktree;
 * - no swipe: the left/right swipe affordances (pin, archive, delete) are
 *   gone — the row is not a card to be brushed aside, and a touch that has
 *   travelled is not a tap, so a sideways drag opens nothing either;
 * - long-press → the web's action menu, at the finger: mark read (unread rows), mark unread
 *   (watermark parked behind the activity), pin (none/project/global),
 *   rename (dialog), export (stack feature),
 *   reopen (inactive rows; navigates into the possibly-superseding id),
 *   archive, delete (confirm; 409 while active) — optimistic store updates.
 * - what comes of them, as on the web: a pin that failed, a session archived
 *   and an export saved are toasts (the app's strip); an archive or a reopen
 *   that failed is the failure dialog ([SessionActionFailureDialog]); a rename
 *   or a delete that failed is said in the dialog that asked, which waits for
 *   the answer; of a mark-read or a machines refresh that failed nothing is said.
 *
 * The host (`HomeScreen` via Navigation) constructs the ViewModel from the
 * active `HubGraph` and routes [onOpenSession] to the chat screen. This
 * screen starts/stops the ViewModel — and with it the global SSE
 * subscription — with its composition.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionListScreen(
    viewModel: SessionListViewModel,
    onOpenSession: (sessionId: String, target: ChatOpenTarget?) -> Unit,
    modifier: Modifier = Modifier,
    /** null ⇒ no export entry in the actions sheet (tests / previews). */
    sessionExport: SessionExportSupport? = null,
    /** null ⇒ no "New session here" entry in directory group menu. */
    onNewSessionInGroup: ((machineId: String?, directory: String) -> Unit)? = null,
    /** Web `sessions.empty.startSession`: the empty state's primary button; null hides it. */
    onNewSession: (() -> Unit)? = null,
    /** Web `sessions.empty.browse`: the empty state's outline button; null hides it alone. */
    onBrowse: (() -> Unit)? = null,
    /**
     * Web `onForkSession`: forks the row's conversation through a preview
     * (the ViewModel's history API). Null hides the Fork row — the web hides
     * it too unless the history supports a fork.
     */
    onForkSession: ((row: SessionRowUi) -> Unit)? = null,
    /**
     * `POST /api/sessions/:id/restart` (web `api.restartSession`): an active
     * row's process ended and the session opened again on the build its
     * machine's runner starts now. Null ⇒ no restart row — a page without the
     * hub's routes (tests, previews).
     */
    restartSession: (suspend (String) -> SessionRestartResponse)? = null,
    /**
     * `GET /api/maintenance/sessions/restart-all`: the run of the moment here.
     * The restart row stands down while one is going — the hub refuses a second
     * run, and a single restart would race the run's own end→resume of the row.
     */
    currentRestartRun: (suspend () -> SessionRestartRun?)? = null,
) {
    val state by viewModel.uiState.collectAsState()
    val botListState by viewModel.botListState.collectAsState()
    // The content search is on (web `contentSearchActive`): content scope
    // with a non-blank query — the state whose banners and empty state this
    // screen draws. The bots' shortcut hides under any text query, either
    // scope (web `isFiltering` includes the query).
    val contentSearchActive = isContentSearchActive(state.searchMode, state.searchQuery)
    val showBotsSection = !state.isTextQueryActive && !state.hasActiveFilters && state.activeMachineFilter == null
    val cursorGate by viewModel.cursorReopenGate.collectAsState()
    // Rows whose archive is on its way (web `quickArchivePending`): the row-end button waits on it.
    val archivingSessions by viewModel.archivingSessionIds.collectAsState()
    // One session onto the build its machine's runner starts now (web `useSessionRestart`), kept per page: the row menu
    // opens the question and the one dialog says what came of it. A page without the hub's routes has no machine and
    // so no row.
    val restartScope = rememberCoroutineScope()
    val restartMachine = remember(restartSession, currentRestartRun) {
        if (restartSession == null || currentRestartRun == null) {
            null
        } else {
            SingleSessionRestart(
                gateway = object : SingleSessionRestartGateway {
                    override suspend fun restart(sessionId: String): SessionRestartResponse =
                        restartSession.invoke(sessionId)

                    override suspend fun currentRun(): SessionRestartRun? = currentRestartRun.invoke()
                },
                scope = restartScope,
            )
        }
    }
    val restartFlow = remember(restartMachine) { restartMachine?.state ?: MutableStateFlow(SingleRestartState()) }
    val restartState by restartFlow.collectAsState()
    // Said into the app's toasts, as the web's are (web `addToast`); what the web reports to its
    // failure dialog — an archive or a reopen that failed — goes to the app's one queue of those.
    val toasts = LocalHapiToasts.current
    val failures = LocalSessionActionFailures.current
    val clipboard = LocalClipboardManager.current
    /** The row whose action menu is open, and the point it was long-pressed at (window pixels). */
    var sheetRow by remember { mutableStateOf<SessionRowUi?>(null) }
    var menuAt by remember { mutableStateOf<Offset?>(null) }
    var renameRow by remember { mutableStateOf<SessionRowUi?>(null) }
    /** The row whose "Open timing" dialog is up (P6r): the trace dialog, with no trace of a list click in hand. */
    var openTraceRow by remember { mutableStateOf<SessionRowUi?>(null) }
    var linkPrRow by remember { mutableStateOf<SessionRowUi?>(null) }
    var archiveRow by remember { mutableStateOf<SessionRowUi?>(null) }
    var deleteRow by remember { mutableStateOf<SessionRowUi?>(null) }
    var exportRow by remember { mutableStateOf<SessionRowUi?>(null) }
    /** The group whose actions menu is open (web `groupMenu`), where it was long-pressed, and its name as shown. */
    var groupMenu by remember { mutableStateOf<GroupMenuTarget?>(null) }
    var groupMenuAt by remember { mutableStateOf<Offset?>(null) }
    /** The group whose rename dialog is open (web `renameGroupTarget`). */
    var renameGroupRow by remember { mutableStateOf<GroupMenuTarget?>(null) }
    var archiveAllGroupTarget by remember { mutableStateOf<GroupMenuTarget?>(null) }

    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(viewModel, context, lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                // P6s: the list polls by itself only while the process is in front of the operator, and coming
                // back is the one moment worth a silent catch-up read (web's `visibilitychange` resync).
                Lifecycle.Event.ON_RESUME -> {
                    viewModel.refreshTimeZone()
                    viewModel.onForeground()
                }
                Lifecycle.Event.ON_STOP -> viewModel.onBackground()
                else -> Unit
            }
        }
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                if (intent?.action == Intent.ACTION_TIMEZONE_CHANGED) viewModel.refreshTimeZone()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        ContextCompat.registerReceiver(
            context, receiver, IntentFilter(Intent.ACTION_TIMEZONE_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        viewModel.start()
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            context.unregisterReceiver(receiver)
            viewModel.stop()
        }
    }

    LaunchedEffect(viewModel, context) {
        // A failure's words: what went wrong when there is something to say of it, else that the
        // operation did (web `error instanceof Error ? error.message : t('dialog.error.default')`).
        fun failed(titleRes: Int, message: String?): HapiToastWords =
            HapiToastWords(title = context.getString(titleRes), body = message?.takeIf { it.isNotBlank() } ?: context.getString(R.string.dialog_error_default))
        viewModel.errors.collect { error ->
            when (error) {
                // A toast, with the session under its title (web `handleSetPinMode`).
                is SessionListError.PinFailed -> toasts.show(failed(R.string.sessions_pin_failed, error.message))
                // Reported for the failure dialog rather than a toast: the row that started it may be gone by now.
                is SessionListError.ArchiveFailed ->
                    failures.report(SessionActionFailure.Archive(error.sessionId, error.message, error.neverAnswered))
                // Web `ProjectGroupRow`: a group's Archive all says how many of
                // how many the hub did not confirm ("2 of 3 sessions not archived").
                is SessionListError.ArchiveAllFailed ->
                    failures.report(
                        SessionActionFailure.Archive(error.sessionId, null, error.neverAnswered, error.failed, error.total),
                    )
                is SessionListError.ReopenFailed ->
                    failures.report(SessionActionFailure.Reopen(error.sessionId, error.message, error.neverAnswered))
                // The web says nothing of these: the next refresh, or the row's own dot, tells.
                is SessionListError.MarkReadFailed, is SessionListError.MachinesRefreshFailed -> Unit
            }
        }
    }

    // Archived: the web's toast names the session and offers to reopen it (`handleQuickArchive`).
    LaunchedEffect(viewModel, context) {
        viewModel.archived.collect { archived ->
            toasts.show(
                HapiToastWords(
                    title = context.getString(R.string.sessions_archived_title),
                    body = archived.title,
                    action = HapiToastAction(context.getString(R.string.sessions_action_reopen)) { viewModel.reopenSession(archived.id) },
                ),
            )
        }
    }

    LaunchedEffect(viewModel, context) {
        viewModel.notices.collect { notice ->
            val words = when (notice) {
                is SessionListNotice.CodexSynced -> HapiToastWords(
                    title = if (notice.count <= 0L) context.getString(R.string.chat_sync_no_new)
                    else context.getString(R.string.chat_sync_codex_done, notice.count),
                )
                is SessionListNotice.PiSynced -> HapiToastWords(
                    title = if (notice.count <= 0L) context.getString(R.string.chat_sync_no_new)
                    else context.getString(R.string.chat_sync_pi_done, notice.count),
                )
                SessionListNotice.SyncPiDiverged -> HapiToastWords(title = context.getString(R.string.chat_sync_pi_diverged))
                SessionListNotice.SyncPiActive -> HapiToastWords(title = context.getString(R.string.chat_sync_pi_active))
                is SessionListNotice.SyncFailed -> HapiToastWords(
                    title = context.getString(R.string.chat_sync_failed),
                    body = notice.detail?.takeIf { it.isNotBlank() } ?: context.getString(R.string.dialog_error_default),
                )
                is SessionListNotice.BotArchiveFailed -> HapiToastWords(
                    title = context.getString(R.string.sessions_bot_home_archive_failed),
                    body = notice.botName,
                )
            }
            toasts.show(words)
        }
    }

    // Reopen may hand back a superseding id — open whatever the hub returned.
    LaunchedEffect(viewModel) {
        viewModel.reopened.collect { sessionId ->
            viewModel.onSessionOpened(sessionId)
            onOpenSession(sessionId, null)
        }
    }

    Box(modifier = modifier.fillMaxSize()) {
        Column(modifier = Modifier.fillMaxSize()) {
            if (state.isOffline) {
                OfflineNotice(lastRefreshedAt = state.lastRefreshedAt, onRetry = viewModel::refresh)
            }
            // Machines above the rows, as the web sidebar has them (web
            // `SessionList.tsx:3769-3777`): chips to filter by, or the one
            // machine's name, count and health. A phone shows neither — its
            // sort & filter menu carries the pick.
            MachineStrip(state = state, onSelectMachine = viewModel::setMachineFilter)
            // The web's list has nothing between its header and its rows: the
            // filters live in the header's menu, and it marks the button while
            // any differs from its default.
            PullToRefreshBox(
                isRefreshing = state.isRefreshing,
                onRefresh = viewModel::refresh,
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
            ) {
                Column(modifier = Modifier.fillMaxSize()) {
                    // The content-search status, between the toolbar and the
                    // rows (web `SessionList.tsx:3843–3868`), rendered whatever
                    // the rows are: a quiet line while it searches or when it
                    // failed, and the rounded card when the index is
                    // incomplete. Loading and Error never replace the list —
                    // the web keeps showing rows (or the filtered remainder)
                    // under the line, and so does this. Gated on the store
                    // having sessions at all, as the web's
                    // `sessions.length > 0` is (a hub with nothing needs no
                    // "no results" over its plain empty state).
                    if (state.hasLoaded) {
                        val contentSearch = state.contentSearch
                        if (contentSearchActive) {
                            when (contentSearch) {
                                ContentSearchState.Loading -> ContentSearchNotice(
                                    text = stringResource(R.string.sessions_search_content_loading),
                                    tag = "session-content-search-loading",
                                )
                                ContentSearchState.Error -> ContentSearchNotice(
                                    text = stringResource(R.string.sessions_search_content_error),
                                    tag = "session-content-search-error",
                                )
                                is ContentSearchState.Ready -> if (contentSearch.hasPotentiallyIncompleteResults) {
                                    ContentSearchIncompleteBanner(contentSearch.results.isNotEmpty())
                                } else {
                                    Unit
                                }
                                ContentSearchState.Idle, ContentSearchState.TooShort -> Unit
                            }
                        }
                    }
                    // The scratchlist lens's read, said where the web says it
                    // (`SessionList.tsx:3826–3841`, between the toolbar and the
                    // rows): a quiet line while it loads, and the failure with
                    // its retry. Both only while the lens is on — and while
                    // neither shows does the lens filter by its ids.
                    if (state.hasLoaded && state.scratchlistPending) {
                        when (state.scratchlistStatus) {
                            ScratchlistStatus.Loading -> ScratchlistNotice(
                                text = stringResource(R.string.sessions_filter_loading_scratchlist),
                                tag = "session-scratchlist-loading",
                            )
                            ScratchlistStatus.Failed -> ScratchlistNotice(
                                text = stringResource(R.string.sessions_filter_error_scratchlist),
                                tag = "session-scratchlist-error",
                                onRetry = viewModel::retryScratchlistStatus,
                            )
                            is ScratchlistStatus.Ready, ScratchlistStatus.Idle -> Unit
                        }
                    }
                    if (state.rows.isEmpty()) {
                        Column(modifier = Modifier.fillMaxSize()) {
                            if (showBotsSection) {
                                BotsSection(
                                    state = botListState,
                                    onOpenSession = { sessionId ->
                                        viewModel.onSessionOpened(sessionId)
                                        onOpenSession(sessionId, null)
                                    },
                                    onArchiveBot = viewModel::archiveBot,
                                    onRetry = viewModel::refreshBots,
                                    modifier = Modifier.padding(horizontal = 6.dp),
                                )
                            }
                            Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                                val contentSearch = state.contentSearch
                                val showContentEmpty = contentSearchActive && (
                                    contentSearch is ContentSearchState.TooShort ||
                                        (
                                            contentSearch is ContentSearchState.Ready &&
                                                !contentSearch.hasPotentiallyIncompleteResults
                                            )
                                    )
                                when {
                                    // The lens is still reading (or failed): the line above
                                    // says so, and "nothing matches" would be a guess about
                                    // ids it has not read yet (web guards the same way).
                                    state.scratchlistPending -> Box(Modifier)
                                    state.isSearching -> SearchEmptyState(
                                        query = state.searchQuery,
                                        excluding = state.isExcluding,
                                    )
                                    contentSearchActive -> if (showContentEmpty) {
                                        ContentSearchEmptyState(contentSearch)
                                    } else {
                                        // Loading/error/incomplete already have their
                                        // banner above; the web shows no empty text there.
                                        Box(Modifier)
                                    }
                                    state.showUnreadOnly -> UnreadEmptyState()
                                    state.showActiveOnly -> ActiveEmptyState()
                                    else -> EmptyState(
                                        hasLoaded = state.hasLoaded,
                                        isOffline = state.isOffline,
                                        hasDateFilter = state.dateRange != null,
                                        hasFilters = state.hasActiveFilters,
                                        onNewSession = onNewSession,
                                        onBrowse = onBrowse,
                                    )
                                }
                            }
                        }
                    } else {
                        SessionRows(
                            sections = state.sections,
                            previewLimit = state.sessionPreviewLimit,
                            selectedSessionId = state.selectedSessionId,
                            detailedStatus = state.detailedStatus,
                            // Anything filtering — a text query in either
                            // scope, a date range, or a lens — unfolds what
                            // folds (web `isFiltering`, as the state computed
                            // it): content mode too, since `isSearching` is
                            // metadata-only now.
                            searching = state.isFiltering,
                            // Only a query trades the touched-time for the
                            // stopped-time (web `showStoppedTime`).
                            textQueryActive = state.isTextQueryActive,
                            smoothIndicators = state.smoothIndicators,
                            activeFirst = state.order.activeFirst,
                            showPrChip = state.githubPrAwarenessEnabled,
                            prChipDisplay = state.prChipDisplay,
                            keepUnreadSessionsVisible = state.keepUnreadSessionsVisible,
                            compactRows = state.compactRows,
                            showPresenceBadge = state.showPresenceBadge,
                            // The hub's clock, not the phone's: every "3m ago" and every stale job on these rows.
                            clockNow = viewModel::nowMillis,
                            claimClockNow = viewModel::hubNowMillis,
                            botsHeader = if (showBotsSection) {
                                {
                                    BotsSection(
                                        state = botListState,
                                        onOpenSession = { sessionId ->
                                            viewModel.onSessionOpened(sessionId)
                                            onOpenSession(sessionId, null)
                                        },
                                        onArchiveBot = viewModel::archiveBot,
                                        onRetry = viewModel::refreshBots,
                                    )
                                }
                            } else {
                                null
                            },
                            onOpen = { sessionId, target ->
                                viewModel.onSessionOpened(sessionId)
                                onOpenSession(sessionId, target)
                            },
                            onLongPress = { row, at ->
                                // Seed the Cursor reopen gate before the menu
                                // opens (web probes on menu open).
                                viewModel.beginCursorReopenProbe(row.summary)
                                // And the restart gate: a run of every session
                                // going here is why the restart row is not offered.
                                restartMachine?.probeRun()
                                menuAt = at.takeIf { it != Offset.Unspecified }
                                sheetRow = row
                            },
                            // The row's end (web hover archive / quick unpin). A conversation a bot lives in is
                            // never archived behind its back, and one that is replying, waiting on an approval or
                            // running background work is still stopped by archiving: both take the same
                            // confirmation the menu opens (web `archiveNeedsConfirmation`, P6z).
                            onQuickArchive = { target ->
                                if (sessionArchiveNeedsConfirmation(target.summary) ||
                                    viewModel.botOwningSession(target.id) != null
                                ) {
                                    archiveRow = target
                                } else {
                                    viewModel.archiveSession(target.id)
                                }
                            },
                            onQuickUnpin = { target -> viewModel.setPinMode(target.id, PinMode.None) },
                            archivingSessionIds = archivingSessions,
                            onToggleGroup = viewModel::toggleDirectoryGroup,
                            onToggleSection = viewModel::setSectionCollapsed,
                            onGroupLongPress = { key, title, directory, at ->
                                groupMenuAt = at.takeIf { it != Offset.Unspecified }
                                groupMenu = GroupMenuTarget(key = key, title = title, directory = directory)
                            },
                            // A directory whose sessions all floated away keeps its
                            // header: its path and a new session here stay one tap off.
                            // The clipboard holds the directory itself (web
                            // `handleCopyPath`); the button marks the copy with a check.
                            onCopyGroupPath = { directory -> clipboard.setText(AnnotatedString(directory)) },
                            onNewSessionInGroup = onNewSessionInGroup,
                        )
                    }
                }
            }
        }
    }

    sheetRow?.let { row ->
        val context = LocalContext.current
        // Gate only the probed row's Reopen entry (web: one menu at a time).
        val gateUi = cursorGate.takeIf { it.sessionId == row.id }?.gate
        val reopenDisabledReason = when (gateUi?.disabledReason) {
            CursorReopenGateReason.Missing -> stringResource(R.string.sessions_reopen_cursor_missing)
            CursorReopenGateReason.Checking -> stringResource(R.string.sessions_reopen_cursor_checking)
            null -> null
        }
        // The menu names the wait when this row's reopen is already in flight
        // (web `restoring ? t('session.restoring') : …`): a second tap sends
        // nothing, and the entry says why instead of failing silently.
        val rowReopening = state.rows.firstOrNull { it.id == row.id }?.reopening == true
        val restoringLabel = stringResource(R.string.sessions_reopen_restoring)
        val disabledReason = if (rowReopening) restoringLabel else reopenDisabledReason
        val reopenHint =
            if (gateUi?.probeUnverified == true) stringResource(R.string.sessions_reopen_cursor_unverified) else null
        // The web's row menu: centered on the point that was long-pressed.
        HapiActionMenuAt(
            expanded = true,
            onDismissRequest = { sheetRow = null },
            anchor = menuAt?.let { HapiMenuAnchor.Point(it.x.roundToInt(), it.y.roundToInt()) } ?: HapiMenuAnchor.Point(206, 300),
        ) {
            val close = { sheetRow = null }
            if (state.githubPrAwarenessEnabled) {
                linkedPrMenuInfo(row.summary.metadata?.externalRefs, state.prChipDisplay)?.let { info ->
                    LinkedPrMenuSection(info = info, onOpen = close)
                }
            }
            HapiActionMenuHeading()
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_rename),
                icon = HapiIcons.Edit,
                onClick = {
                    renameRow = row
                    close()
                },
            )
            HapiActionMenuGap()
            if (state.githubPrAwarenessEnabled) {
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_menu_link_pr),
                    icon = HapiIcons.Edit,
                    modifier = Modifier.testTag("session-menu-link-pr"),
                    onClick = {
                        linkPrRow = row
                        close()
                    },
                )
                HapiActionMenuGap()
            }
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_copy_reference),
                icon = HapiIcons.Copy,
                onClick = {
                    // Web's Copy-reference: hub-path prose + steer suffix, never a share link.
                    val text = SessionReference.buildSessionReferenceText(row.title, row.id)
                    context.getSystemService(ClipboardManager::class.java)
                        .setPrimaryClip(ClipData.newPlainText("HAPI", text))
                    Toast.makeText(context, R.string.sessions_reference_copied, Toast.LENGTH_SHORT).show()
                    close()
                },
            )
            HapiActionMenuGap()
            val summary = row.summary
            // Web shows Fork right after Copy reference, including a disabled
            // reason when turn state is the only reason it cannot run yet.
            val forkMode = summary.listForkMode
            if (onForkSession != null && forkMode != SessionListForkMode.Hidden) {
                val forkHint = when (forkMode) {
                    SessionListForkMode.Running -> stringResource(R.string.sessions_action_fork_running)
                    SessionListForkMode.NoCompleted -> stringResource(R.string.sessions_action_fork_no_completed)
                    else -> null
                }
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_action_fork),
                    icon = HapiIcons.Fork,
                    modifier = Modifier.testTag("session-menu-fork"),
                    enabled = forkHint == null,
                    hint = forkHint,
                    onClick = {
                        close()
                        onForkSession(row)
                    },
                )
                HapiActionMenuGap()
            }
            HapiActionMenuGap()
            // Web's `ReadAction`: what the row is not, is what it offers.
            if (row.unread) {
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_action_mark_read),
                    icon = HapiIcons.Check,
                    onClick = {
                        viewModel.markRead(row.id)
                        close()
                    },
                )
                HapiActionMenuGap()
            } else {
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_action_mark_unread),
                    icon = HapiIcons.Unread,
                    onClick = {
                        viewModel.markSessionUnread(row.id)
                        close()
                    },
                )
                HapiActionMenuGap()
            }
            // Web's pin rows: one for the project, one for everywhere; each turns into its own "unpin".
            HapiActionMenuItem(
                text = stringResource(if (summary.pinned == true) R.string.sessions_action_unpin_project else R.string.sessions_action_pin_project),
                icon = if (summary.pinned == true) HapiIcons.PinFilled else HapiIcons.Pin,
                onClick = {
                    viewModel.setPinMode(row.id, if (summary.pinned == true) PinMode.None else PinMode.Project)
                    close()
                },
            )
            HapiActionMenuGap()
            HapiActionMenuItem(
                text = stringResource(if (summary.globalPinned == true) R.string.sessions_action_unpin_global else R.string.sessions_action_pin_global),
                icon = if (summary.globalPinned == true) HapiIcons.PinFilled else HapiIcons.Pin,
                onClick = {
                    viewModel.setPinMode(row.id, if (summary.globalPinned == true) PinMode.None else PinMode.Global)
                    close()
                },
            )
            HapiActionMenuGap()
            // Web gates the entry on having the api; null support (tests /
            // previews without a hub) keeps the entry off rather than a dead tap.
            if (sessionExport != null) {
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_action_export),
                    icon = HapiIcons.Download,
                    onClick = {
                        exportRow = row
                        close()
                    },
                )
                HapiActionMenuGap()
            }
            // P6r: the conversation's open timing, as the chat header's ⋮ menu has it (web `session.action.openTrace`,
            // `SessionOpenTraceDialog`). The list itself opens no conversation, so there is no trace of its own to
            // show: the dialog says so in its empty state rather than inventing numbers.
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_open_trace),
                icon = HapiIcons.Schedule,
                modifier = Modifier.testTag("session-menu-open-timing"),
                onClick = {
                    openTraceRow = row
                    close()
                },
            )
            HapiActionMenuGap()
            if (!summary.active && !summary.metadata?.agentSessionId.isNullOrBlank()) {
                when (summary.metadata?.flavor) {
                    "codex" -> {
                        HapiActionMenuItem(
                            text = stringResource(R.string.chat_sync_codex),
                            icon = HapiIcons.Sync,
                            modifier = Modifier.testTag("session-menu-sync-codex"),
                            onClick = {
                                viewModel.syncCodexSession(summary)
                                close()
                            },
                        )
                        HapiActionMenuGap()
                    }
                    "pi" -> {
                        HapiActionMenuItem(
                            text = stringResource(R.string.chat_sync_pi),
                            icon = HapiIcons.Sync,
                            modifier = Modifier.testTag("session-menu-sync-pi"),
                            onClick = {
                                viewModel.syncPiSession(summary)
                                close()
                            },
                        )
                        HapiActionMenuGap()
                    }
                }
            }
            // Web `SessionActionMenu:611-626` beside Archive: an active row onto the build its machine's runner starts
            // now. A run of every session going here disables it with the reason instead of hiding it.
            if (summary.active && restartMachine != null) {
                val reason = restartMenuDisabledReason(restartState)
                HapiActionMenuItem(
                    text = stringResource(R.string.restart_one_menu),
                    icon = HapiIcons.Refresh,
                    enabled = reason == null,
                    hint = reason,
                    modifier = Modifier.testTag("session-menu-restart"),
                    onClick = {
                        restartMachine.ask(row.id)
                        close()
                    },
                )
                HapiActionMenuGap()
            }
            // Like the web, a CLI-owned session can still be archived while its connection is down.
            val lifecycle = summary.metadata?.lifecycleState
            if (summary.active || lifecycle == "running" || lifecycle == "idle") {
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_action_archive),
                    icon = HapiIcons.Archive,
                    destructive = true,
                    onClick = {
                        if (viewModel.botOwningSession(row.id) != null) {
                            archiveRow = row
                        } else {
                            viewModel.archiveSession(row.id)
                        }
                        close()
                    },
                )
                if (!summary.active) HapiActionMenuGap()
            }
            if (!summary.active) {
                // Cursor rows: the chat-store gate may disable Reopen with a
                // reason (store missing / still probing) or soften it with an
                // unverified hint (probe failed → soft-allow, #1084).
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_action_reopen),
                    icon = HapiIcons.Reopen,
                    enabled = disabledReason == null,
                    hint = disabledReason ?: reopenHint,
                    onClick = {
                        // The ViewModel refuses a second request for the same
                        // row; the click here is the operator's one intent.
                        viewModel.reopenSession(row.id)
                        close()
                    },
                )
                HapiActionMenuGap()
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_action_delete),
                    icon = HapiIcons.Trash,
                    destructive = true,
                    onClick = {
                        deleteRow = row
                        close()
                    },
                )
            }
        }
    }
    if (restartMachine != null) {
        // The question the restart row asked, and what the hub said came of it (web `RestartSessionDialog`: the same
        // dialog on the conversation's own page).
        val restartName = state.rows.firstOrNull { it.id == restartState.sessionId }?.title
            ?: restartState.sessionId.takeLast(6)
        RestartSessionDialog(
            state = restartState,
            sessionName = restartName,
            onConfirm = {
                restartScope.launch {
                    val answer = restartMachine.start() ?: return@launch
                    // The row now says a different process: ask the hub for the list rather than wait for the next poll
                    // (web `invalidateQueries(sessions)`), and leave the indicator to the operator's own pulls.
                    if (answer.outcome == SessionRestartOutcomes.RESTARTED) viewModel.refresh(showIndicator = false)
                }
            },
            onDismiss = restartMachine::dismiss,
        )
    }
    // The web's group actions menu (`GroupActionMenu`), on a long-press of the header.
    groupMenu?.let { target ->
        val pinned = state.groupPinnedKeys.contains(target.key)
        HapiActionMenuAt(
            expanded = true,
            onDismissRequest = { groupMenu = null },
            anchor = groupMenuAt?.let { HapiMenuAnchor.Point(it.x.roundToInt(), it.y.roundToInt()) } ?: HapiMenuAnchor.Point(206, 300),
        ) {
            HapiActionMenuHeading(text = stringResource(R.string.sessions_group_more))
            val close = { groupMenu = null }
            HapiActionMenuItem(
                text = stringResource(if (pinned) R.string.sessions_group_unpin else R.string.sessions_group_pin),
                icon = if (pinned) HapiIcons.PinFilled else HapiIcons.Pin,
                modifier = Modifier.testTag("group-menu-item-pin"),
                onClick = {
                    viewModel.setDirectoryGroupPinned(target.key, !pinned)
                    close()
                },
            )
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_group_rename),
                icon = HapiIcons.Edit,
                modifier = Modifier.testTag("group-menu-item-rename"),
                onClick = {
                    renameGroupRow = target
                    close()
                },
            )
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_group_copy_path),
                icon = HapiIcons.Copy,
                modifier = Modifier.testTag("group-menu-item-copy-path"),
                onClick = {
                    // Web `handleCopyPath`: the clipboard holds the directory itself.
                    clipboard.setText(AnnotatedString(target.directory))
                    close()
                },
            )
            if (onNewSessionInGroup != null && target.directory != "Other") {
                val machineId = target.key.substringBefore("::").takeIf { it != UNKNOWN_MACHINE_ID && it.isNotBlank() }
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_group_new),
                    icon = HapiIcons.Plus,
                    modifier = Modifier.testTag("group-menu-item-new-session"),
                    onClick = {
                        onNewSessionInGroup(machineId, target.directory)
                        close()
                    },
                )
            }
            val archivableCount = state.archivableGroupCounts[target.key] ?: 0
            if (archivableCount > 0) {
                HapiActionMenuItem(
                    text = stringResource(R.string.sessions_group_archive_all),
                    icon = HapiIcons.Archive,
                    destructive = true,
                    modifier = Modifier.testTag("group-menu-item-archive-all"),
                    onClick = {
                        archiveAllGroupTarget = target
                        close()
                    },
                )
            }
        }
    }
    archiveAllGroupTarget?.let { target ->
        val archivableCount = state.archivableGroupCounts[target.key] ?: 0
        app.hapi.companion.ui.components.HapiAlertDialog(
            onDismissRequest = { archiveAllGroupTarget = null },
            title = { Text(stringResource(R.string.sessions_group_archive_all)) },
            text = {
                Text(stringResource(R.string.sessions_group_archive_all_desc, archivableCount, target.title))
            },
            confirmButton = {
                app.hapi.companion.ui.components.HapiDialogConfirmButton(
                    label = stringResource(R.string.sessions_action_archive),
                    variant = app.hapi.companion.ui.components.HapiButtonVariant.Destructive,
                    enabled = archivableCount > 0,
                    onClick = {
                        viewModel.archiveDirectoryGroup(target.key)
                        archiveAllGroupTarget = null
                    },
                )
            },
            dismissButton = {
                app.hapi.companion.ui.components.HapiDialogDismissButton(
                    label = stringResource(R.string.home_cancel),
                    onClick = { archiveAllGroupTarget = null },
                )
            },
        )
    }
    renameGroupRow?.let { target ->
        RenameGroupDialog(
            currentName = target.title,
            directory = target.directory,
            onConfirm = { name -> viewModel.renameDirectoryGroup(target.key, name) },
            onDismiss = { renameGroupRow = null },
        )
    }
    renameRow?.let { row ->
        // Web SessionList: the padlock and the custom-name fact come off the row's metadata.
        RenameSessionDialog(
            initialName = row.summary.metadata?.name ?: row.title,
            initialTitleLocked = row.summary.metadata?.titleLocked == true,
            hasCustomName = !row.summary.metadata?.name.isNullOrEmpty(),
            onConfirm = { name, titleLocked -> viewModel.renameSession(row.id, name, titleLocked) },
            onLockChange = { locked -> viewModel.setSessionTitleLock(row.id, locked) },
            onDismiss = { renameRow = null },
            onSuggestTitle = if (state.titleSuggestionAvailable) {
                { viewModel.suggestSessionTitle(row.id) }
            } else {
                null
            },
            onConfirmGenerated = { text, titleLocked -> viewModel.updateSessionSummary(row.id, text, titleLocked) },
        )
    }
    linkPrRow?.let { row ->
        val primaryPr = getPrimaryGithubPrRef(row.summary.metadata?.externalRefs)
        LinkPrDialog(
            currentPrimaryLabel = primaryPr?.let { "${it.repo}#${it.number}" },
            onUpsert = { ref -> viewModel.upsertExternalRef(row.id, ref) },
            onRemovePrimary = if (primaryPr != null) {
                { viewModel.removePrimaryExternalRef(row.id) }
            } else {
                null
            },
            onDismiss = { linkPrRow = null },
        )
    }
    // Read ownership at the dialog, independently of whether the Bots block is visible under filters.
    val bots = (botListState as? BotListState.Loaded)?.bots.orEmpty()
    if (openTraceRow != null) {
        // The trace dialog itself (P6r, reused from the conversation's header): a list click has no open
        // trace of its own to report, and the dialog's own empty state says just that.
        SessionOpenTraceDialog(
            trace = null,
            onDismiss = { openTraceRow = null },
        )
    }
    archiveRow?.let { row ->
        val homeBot = botOwningSession(bots, row.id)
        ArchiveSessionDialog(
            sessionTitle = row.title,
            active = state.rows.firstOrNull { it.id == row.id }?.summary?.active ?: row.summary.active,
            botName = homeBot?.name,
            onConfirm = { viewModel.archiveSessionConfirmed(row.id, homeBot) },
            onDismiss = { archiveRow = null },
        )
    }
    deleteRow?.let { target ->
        // Like the web sidebar, keep the target if its row leaves the list, but read fresh job state while it is present.
        val summaries by viewModel.sessionSummaries.collectAsState()
        val summary = summaries.firstOrNull { it.id == target.id } ?: target.summary
        // Two questions, two answers (2026-12-11 audit): the copy warns about the job the hub will
        // refuse over (`SessionSummary.jobState`, the row's own verdict), while the clearing the
        // confirm may ask for is a separate read of the hub — `GET /sessions/:id/jobs`'s
        // `primaryState` — taken at the moment it clears, never a local guess about which rows
        // stopped reporting. The list's answer is a rendering answer: it says what the row looks
        // like, and it is never used to erase (see `SessionStore.clearStaleAttachedJobs`).
        val hasRunningAttachedJob = summary.attachedJob?.isRunning == true
        // The hub's clock, not the phone's (A): this is the answer the copy's "still reporting"
        // reads, and a laptop 20 minutes fast would name a live meter as a leftover. With no
        // sample there is no claim at all (`HubClock.hubNowMs`), so the copy simply omits it —
        // the hub's own 409 still refuses a delete it would rather not make.
        val jobClaimMs by produceState(viewModel.hubNowMillis(), target.id) {
            while (true) {
                delay(60_000)
                value = viewModel.hubNowMillis()
            }
        }
        val hasLiveAttachedJob = summary.jobClaim(jobClaimMs) == AttachedJobPrimaryState.LIVE
        val homeBot = botOwningSession(bots, target.id)
        // Web `useIsMutating` over this session's archive key: a delete cannot be
        // confirmed while the row's own archive is still on its way.
        val archiving by viewModel.archivingSessionIds.collectAsState()
        DeleteSessionDialog(
            sessionTitle = SessionListViewModel.sessionTitle(summary),
            botName = homeBot?.name,
            hasLiveAttachedJob = hasLiveAttachedJob,
            onConfirm = { viewModel.deleteSession(target.id, homeBot, clearAttachedJobs = hasRunningAttachedJob) },
            onDismiss = { deleteRow = null },
            sessionId = target.id,
            archiveInFlight = archiving,
        )
    }
    if (exportRow != null && sessionExport != null) {
        SessionExportDialog(
            sessionId = exportRow?.id.orEmpty(),
            support = sessionExport,
            onDismiss = { exportRow = null },
            onSaved = { filename ->
                // Web `session.export.toast.success.*`.
                toasts.show(
                    HapiToastWords(
                        title = context.getString(R.string.chat_export_toast_title),
                        body = context.getString(R.string.chat_export_toast_body, filename),
                    ),
                )
            },
        )
    }
}

/** A directory group the actions menu named (web `groupMenu`): its key, the name it shows, its directory. */
private data class GroupMenuTarget(val key: String, val title: String, val directory: String)

/**
 * The empty state's box glyph (web `SessionsEmptyState`'s 44px svg): a
 * filled-less rect with a header rule and two lines of "writing", stroked
 * at 1.5 with round caps, drawn in the hint colour at 60% by its caller.
 */
private val SessionsEmptyGlyph: ImageVector by lazy {
    webIcon(
        spec(
            "SessionsEmpty", stroke = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M5 4H19A2 2 0 0 1 21 6V18A2 2 0 0 1 19 20H5A2 2 0 0 1 3 18V6A2 2 0 0 1 5 4Z"),
                shape("M3 9H21"),
                shape("M8 14H16"),
                shape("M8 17H13"),
            ),
        ),
    )
}

// --------------------------------------------------------- machine strip --

/**
 * The width the machine strip appears at (web `max-md:hidden` on
 * `MachineFilterBar`, 768px of sidebar). Narrower than that — a phone — the
 * machine pick stays where it already is: the header's sort & filter menu.
 */
internal const val MACHINE_STRIP_MIN_WIDTH_DP: Int = 768

/** What the list draws for machines at a given width: nothing, the filter chips, or the single machine's row. */
internal enum class MachineStrip { NONE, CHIPS, SUMMARY }

/**
 * Web `SessionList.tsx:3769-3777`: several machines get the chip bar, a single
 * one gets its summary row instead (there is nothing to filter), and none gets
 * neither. Both live at the top of the list, and only from
 * [MACHINE_STRIP_MIN_WIDTH_DP] — a phone opens the menu for this.
 */
internal fun machineStripFor(widthDp: Int, state: SessionListUiState): MachineStrip = when {
    widthDp < MACHINE_STRIP_MIN_WIDTH_DP -> MachineStrip.NONE
    state.hasMachineFilters -> MachineStrip.CHIPS
    state.machineSummary != null -> MachineStrip.SUMMARY
    else -> MachineStrip.NONE
}

/**
 * Web `MachineFilterBar` (≥ 768dp): "All" and every machine, each with the
 * sessions it holds, the chosen one marked. "All" counts the whole list, so a
 * filtered view still says how much it is hiding.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MachineFilterChips(state: SessionListUiState, onSelect: (String?) -> Unit) {
    FlowRow(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 8.dp, end = 8.dp, bottom = 8.dp)
            .testTag("machine-filter-bar"),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        MachineChip(
            label = stringResource(R.string.sessions_filter_all),
            count = state.machineFilterTotal,
            selected = state.activeMachineFilter == null,
            tag = "machine-chip-all",
            onClick = { onSelect(null) },
        )
        state.machineFilters.forEach { filter ->
            MachineChip(
                label = machineFilterLabel(filter),
                count = filter.sessionCount,
                selected = filter.id == state.activeMachineFilter,
                tag = "machine-chip-${filter.id}",
                onClick = { onSelect(filter.id) },
            )
        }
    }
}

/** One chip (web `chipBaseClass`): a 28px pill, its name then `(n)` — chosen: link text on the subtle fill. */
@Composable
private fun MachineChip(label: String, count: Int, selected: Boolean, tag: String, onClick: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = Modifier
            .height(28.dp)
            .clip(CircleShape)
            .background(if (selected) tokens.subtleBg else Color.Transparent)
            .border(1.dp, if (selected) tokens.link else tokens.border, CircleShape)
            .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
            .testTag(tag)
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall,
            fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
            color = if (selected) tokens.link else tokens.hint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = 128.dp),
        )
        Text(
            text = "($count)",
            style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
            color = if (selected) tokens.link else tokens.hint,
            maxLines = 1,
        )
    }
}

/**
 * Web `formatMachineHealthInline` (`lib/machineHealth.ts`): the CPU/RAM
 * percents, then the home filesystem — `CPU 12% · Mem 45% · Disk 162 GB / 512 GB`.
 * Empty when the runner reports nothing to say.
 */
internal fun machineHealthInline(presentation: MachineHealthUi.Presentation, diskLabel: String): String = buildList {
    if (presentation.label.isNotEmpty()) add(presentation.label)
    presentation.disk?.let { disk ->
        add("$diskLabel ${MachineHealthUi.formatStorageBytes(disk.usedBytes)} / ${MachineHealthUi.formatStorageBytes(disk.totalBytes)}")
    }
}.joinToString(" · ")

/**
 * Web `MachineSummaryRow` (≥ 768dp): one machine is nothing to filter, but its
 * name, its session count and the health it reports still belong on the list.
 * Not interactive — there is no other machine to choose; its metrics are inline
 * so a touch layout needs no hover.
 *
 * P7b: the web's `HoverTooltip` around that line (`MachineHealthTooltipBody`)
 * has an Android counterpart now — the row is a tooltip anchor, so the full
 * reading (the status word, the percents with their load average, the home
 * filesystem or the uptime) is one long press or one focus away instead of
 * being cut off by the line's own truncation.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MachineSummaryRow(summary: MachineFilterUi) {
    val health = summary.health?.takeIf { it.hasDetail }
    val tooltip = rememberTooltipState()
    // The anchor is the row itself (the test tag and the focus target sit on
    // the same node): a keyboard reaching the machine's line opens its bubble.
    val anchor = Modifier.testTag("machine-summary").then(
        if (health == null) Modifier else Modifier.tooltipOnFocus(tooltip),
    )
    if (health == null) {
        Box(anchor) { MachineSummaryLine(summary, health) }
    } else {
        TooltipBox(
            positionProvider = TooltipDefaults.rememberPlainTooltipPositionProvider(),
            tooltip = { PlainTooltip { MachineHealthTooltip(health) } },
            state = tooltip,
        ) {
            Box(anchor) { MachineSummaryLine(summary, health) }
        }
    }
}

/** The line itself: the machine's name, `(n)`, then what it reports. */
@Composable
private fun MachineSummaryLine(summary: MachineFilterUi, health: MachineHealthUi.Presentation?) {
    val tokens = MaterialTheme.hapiTokens
    val inline = health
        ?.let { machineHealthInline(it, stringResource(R.string.sessions_machine_health_disk_inline)) }
        .orEmpty()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 8.dp, end = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = summary.label,
            style = MaterialTheme.typography.bodySmall,
            color = tokens.fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = 128.dp),
        )
        Text(
            text = "(${summary.sessionCount})",
            style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
            color = tokens.hint,
            maxLines = 1,
        )
        if (inline.isNotEmpty()) {
            Text(
                text = inline,
                style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                color = tokens.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
        }
    }
}

/**
 * Web `MachineHealthTooltipBody` (`MachineHealthIndicator.tsx`): the status
 * word the row cannot say in one truncated line, then the percents with the
 * 1-minute load average against the cores, then the home filesystem's `df` —
 * or the uptime, when the runner sent no disk read. Every part is optional and
 * absent parts take no room, exactly as in the row.
 */
@Composable
private fun MachineHealthTooltip(health: MachineHealthUi.Presentation) {
    val tone = healthToneColor(health.tone)
    val status = stringResource(
        when (health.status) {
            MachineHealthUi.Status.HEALTHY -> R.string.sessions_machine_health_status_healthy
            MachineHealthUi.Status.ELEVATED -> R.string.sessions_machine_health_status_elevated
            MachineHealthUi.Status.HIGH -> R.string.sessions_machine_health_status_high
            MachineHealthUi.Status.UNKNOWN -> R.string.sessions_machine_health_status_unknown
        },
    )
    Column(
        modifier = Modifier.testTag("machine-health-tooltip"),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = status,
            style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
            color = tone,
        )
        val metrics = listOfNotNull(
            health.label.takeIf { it.isNotEmpty() },
            health.loadDetail?.let { stringResource(R.string.sessions_machine_health_load, it) },
        ).joinToString(" · ")
        if (metrics.isNotEmpty()) {
            Text(text = metrics, style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"), color = tone)
        }
        val disk = health.disk
        if (disk != null) {
            Text(
                text = stringResource(
                    R.string.sessions_machine_health_disk,
                    MachineHealthUi.formatStorageBytes(disk.usedBytes),
                    MachineHealthUi.formatStorageBytes(disk.totalBytes),
                    disk.percent,
                ),
                style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                color = healthToneColor(disk.tone),
            )
        } else {
            health.uptimeDetail?.let { uptime ->
                Text(
                    text = stringResource(R.string.sessions_machine_health_uptime, uptime),
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalContentColor.current,
                )
            }
        }
    }
}

/**
 * The strip itself, told the width it is drawn at: the chips with several
 * machines, the summary with one, nothing with none — and nothing at all below
 * [MACHINE_STRIP_MIN_WIDTH_DP], where the menu carries the pick.
 */
@Composable
internal fun MachineStrip(state: SessionListUiState, onSelectMachine: (String?) -> Unit) {
    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        when (machineStripFor(maxWidth.value.toInt(), state)) {
            MachineStrip.CHIPS -> MachineFilterChips(state, onSelectMachine)
            MachineStrip.SUMMARY -> state.machineSummary?.let { MachineSummaryRow(it) }
            MachineStrip.NONE -> Unit
        }
    }
}

// ------------------------------------------------------------------ list --

/**
 * The list's clock, ticked once a minute: every row's time and job line read it (web
 * `useMinuteTick`). [clockNow] is the hub's own clock (A) — a row's age is arithmetic over
 * timestamps the hub wrote, and the phone's wall clock is the third, wrong number.
 */
@Composable
private fun rememberMinuteNow(clockNow: () -> Long = System::currentTimeMillis): State<Long> =
    produceState(clockNow()) {
        while (true) {
            delay(60_000)
            value = clockNow()
        }
    }

/** How far each directory is unfolded, by group key: absent = the preview limit. */
private val UnfoldedSaver = mapSaver(
    save = { unfolded -> unfolded.mapValues { (_, count) -> count.toString() } },
    restore = { saved -> saved.mapValues { (_, count) -> count.toString().toIntOrNull() ?: 0 } },
)

private const val ROW = "session-row"
private const val HEADER = "section-header"
private const val SPACER = "spacer"
private const val DIVIDER = "divider"
private const val FOLD = "fold"

/**
 * The viewport's rows as they were before the list changed (web
 * `SessionListScrollAnchor`'s snapshot): each item's key, and where its top
 * sat relative to the viewport's top.
 */
internal data class ListAnchorSnapshot(val anchors: List<Pair<Any, Int>>)

/** Takes the snapshot from the layout as it stands (web `getSnapshotBeforeUpdate`). */
internal fun anchorSnapshot(info: LazyListLayoutInfo): ListAnchorSnapshot =
    ListAnchorSnapshot(info.visibleItemsInfo.map { it.key to it.offset })

/**
 * Web `componentDidUpdate`'s choice, in LazyColumn terms: of the rows the
 * viewport held before the change, the survivor that now sits nearest to
 * where it was — the least-reordered one, not a row just sent to the top or
 * the bottom (a pinned or an archived one). Returns how far to scroll so it
 * lands where it was, or null when no old row is in view any more, which
 * leaves the list where Compose put it.
 */
internal fun anchorScrollCorrection(anchors: List<Pair<Any, Int>>, visible: List<LazyListItemInfo>): Float? {
    if (anchors.isEmpty()) return null
    val byKey = visible.associateBy { it.key }
    var best: Int? = null
    for ((key, wasAt) in anchors) {
        val now = byKey[key]?.offset ?: continue
        val delta = now - wasAt
        val reigning = best
        if (reigning == null || abs(delta) < abs(reigning)) best = delta
    }
    return best?.toFloat()
}

private data class DirectoryPreview(
    val visibleRows: List<SessionRowUi>,
    val collapseCount: Int = 0,
    val expandCount: Int = 0,
) {
    val hasFoldControls: Boolean get() = collapseCount > 0 || expandCount > 0
}

private fun directoryPreview(
    rows: List<SessionRowUi>,
    limit: Int,
    previewLimit: Int,
    selectedSessionId: String?,
    keepUnreadSessionsVisible: Boolean,
): DirectoryPreview {
    val visible = SessionPreviewFold.visible(rows, limit, selectedSessionId, keepUnread = keepUnreadSessionsVisible)
    if (rows.size <= previewLimit) return DirectoryPreview(visible)
    val currentLimit = minOf(limit, rows.size)
    val previousLimit = SessionPreviewFold.previous(currentLimit, previewLimit)
    val collapseCount = if (previousLimit < currentLimit) {
        visible.size - SessionPreviewFold.visible(rows, previousLimit, selectedSessionId, keepUnread = keepUnreadSessionsVisible).size
    } else 0
    return DirectoryPreview(
        visibleRows = visible,
        collapseCount = collapseCount.coerceAtLeast(0),
        expandCount = minOf(previewLimit, rows.size - visible.size),
    )
}

/**
 * What the LazyColumn will be built of, as a comparable value: the sections'
 * kinds, keys and collapse flags, their row ids, and every state that decides
 * which of them are composed (the collapses, the folds, the search). A list
 * refresh that changes no row's place keeps this equal, so the anchor never
 * runs for it.
 */
internal fun structureFingerprint(
    sections: List<SessionSectionUi>,
    pinnedCollapsed: Boolean,
    inProgressCollapsed: Boolean,
    unfolded: Map<String, Int>,
    searching: Boolean,
    previewLimit: Int,
    selectedSessionId: String?,
    keepUnreadSessionsVisible: Boolean,
): String = buildString {
    append(if (pinnedCollapsed) "P;" else "p;")
    append(if (inProgressCollapsed) "I;" else "i;")
    append(if (searching) "S;" else "s;")
    append(if (keepUnreadSessionsVisible) "U;" else "u;")
    append("n$previewLimit;sel${selectedSessionId.orEmpty()};")
    unfolded.entries.sortedBy { it.key }.forEach { (key, count) -> append("f$key=$count;") }
    sections.forEach { section ->
        append(section.kind.name)
        append(section.key.orEmpty())
        append(if (section.collapsed) "c" else "o")
        append(':')
        when (section.kind) {
            // The buckets are what compose: a row moving between buckets is
            // a reorder, even where the flattened id list reads the same.
            SessionSectionKind.IN_PROGRESS -> section.buckets.forEach { bucket ->
                append(bucket.kind.name)
                append('(')
                bucket.rows.forEach { row -> appendRow(row, foldFlags = false) }
                append(')')
            }
            // A collapsed group composes no rows; an open one composes the
            // folded subset (`SessionPreviewFold.visible`), whose membership
            // turns on the same per-row flags — so they are part of the
            // structure: an SSE update that flips one on a same-id row
            // changes what the list builds without changing any id.
            SessionSectionKind.DIRECTORY -> if (section.collapsed) {
                append('-')
            } else {
                val key = section.key.orEmpty()
                val limit = unfolded[key] ?: previewLimit
                val preview = directoryPreview(section.rows, limit, previewLimit, selectedSessionId, keepUnreadSessionsVisible)
                preview.visibleRows.forEachIndexed { index, row ->
                    // A pin divider composes between the pinned rows of this
                    // group and the rest; it is part of the structure too.
                    if (index > 0 && preview.visibleRows[index - 1].summary.pinned == true && row.summary.pinned != true) append('|')
                    appendRow(row, foldFlags = true)
                }
                // The first hidden row inserts fold-$key without changing the
                // visible rows. Count changes alone do not add/remove a button.
                if (preview.hasFoldControls) {
                    append("[fold")
                    if (preview.collapseCount > 0) append('-')
                    if (preview.expandCount > 0) append('+')
                    append(']')
                }
            }
            else -> section.rows.forEach { row -> appendRow(row, foldFlags = false) }
        }
        append(';')
    }
}

/**
 * A row's place in the structure: its id — and, inside a directory's fold,
 * the flags that decide whether it stays composed past the limit
 * (`SessionPreviewFold.visible`), because an SSE update that flips one on a
 * same-id row changes what the list builds without changing any id.
 */
private fun StringBuilder.appendRow(row: SessionRowUi, foldFlags: Boolean) {
    append(row.id)
    if (foldFlags) {
        if (row.unread) append('u')
        if (row.summary.active && row.summary.pendingRequestsCount > 0) append('p')
    }
    append(',')
}

/**
 * The list, as the web's `SessionList.tsx` lays it out (`pl-1.5 pr-2 pb-2
 * gap-1`): 6px in on the left, 8 on the right and under the last group, 4
 * between two sections. A directory is its header, 4px, its rows 2px apart,
 * 2px — or, past the preview limit, the first rows and an "Expand n"
 * button. Sessions pinned everywhere and, when the preference is on, work
 * in progress sit above the directories, each under a header of its own.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun SessionRows(
    sections: List<SessionSectionUi>,
    onOpen: (String, ChatOpenTarget?) -> Unit,
    onLongPress: (SessionRowUi, Offset) -> Unit,
    onToggleGroup: (String) -> Unit,
    /** A group header long-pressed: its key, the name it shows, the directory it stands for, and where. */
    onGroupLongPress: (key: String, title: String, directory: String, at: Offset) -> Unit = { _, _, _, _ -> },
    /**
     * A pinned / in-progress header tapped: fold that section. The fold lives
     * in the list's state (it is stored per account), so the screen only says
     * which section and where it wants to go.
     */
    onToggleSection: (SessionSectionKind, Boolean) -> Unit = { _, _ -> },
    /**
     * A row's trailing quick archive (web `handleQuickArchive`, the hover
     * button at the row's end): null hides it. The list decides what it means —
     * a conversation a bot lives in still goes through its confirmation.
     */
    onQuickArchive: ((SessionRowUi) -> Unit)? = null,
    /** A row's trailing quick unpin (web `showQuickUnpin`): null hides it. */
    onQuickUnpin: ((SessionRowUi) -> Unit)? = null,
    /** Rows whose archive is on its way (web `quickArchivePending`): their button waits and spins. */
    archivingSessionIds: Set<String> = emptySet(),
    /** A rowless directory's copy-path button: the directory that goes to the clipboard; null hides it. */
    onCopyGroupPath: ((directory: String) -> Unit)? = null,
    /** A rowless directory's "new session" button (web `onNewSessionInDirectory`); null hides it. */
    onNewSessionInGroup: ((machineId: String?, directory: String) -> Unit)? = null,
    /** Rows a directory shows before it folds (web `sessionPreviewLimit`). */
    previewLimit: Int = DisplaySettings.DEFAULT_SESSION_PREVIEW_LIMIT,
    /** The open session; no fold hides it. */
    selectedSessionId: String? = null,
    /** "Status: detailed": marks without the "pending" word, plus the schedule and task marks. */
    detailedStatus: Boolean = false,
    /** Anything filtering — a query, a date range, a lens: nothing stays folded under it (web `isFiltering`). */
    searching: Boolean = false,
    /**
     * A text query is under way (web `hasTextQuery`): the rows say when a
     * quiet session stopped instead of when it was last touched. Narrower
     * than [searching] — a lens hides stop times over the rows it kept, but
     * does not make the list a search.
     */
    textQueryActive: Boolean = false,
    /**
     * Smooth list indicators (Display settings, web `hapi-smooth-list-indicators`):
     * on, the dots breathe and the spinner turns on the ticker; off, they keep
     * a still colour — the strictest power saving, as the web's setting says.
     */
    smoothIndicators: Boolean = true,
    /** "Active first": a stopped session shows when it stopped. */
    activeFirst: Boolean = true,
    /** Hub `githubPrAwareness.enabled` (shows PR chips on rows). */
    showPrChip: Boolean = false,
    /** Hub `prChipDisplay` profile overrides. */
    prChipDisplay: PrChipDisplayProfile? = null,
    /** Keep unread sessions visible past the folder preview limit (web default `true`). */
    keepUnreadSessionsVisible: Boolean = true,
    /** Smaller icon and tighter spacing, no project subtitle line. */
    compactRows: Boolean = false,
    /** Show corner presence badge on session icon (web default `true`). */
    showPresenceBadge: Boolean = true,
    /** Optional top Bots section header rendered above session sections. */
    botsHeader: (@Composable () -> Unit)? = null,
    /** A fixed clock, for specimens; null = the list's own, ticked once a minute. */
    nowMs: Long? = null,
    /** The clock the minute tick reads: the hub's own (`HubClock.now`), as the page hands it over. */
    clockNow: () -> Long = System::currentTimeMillis,
    /**
     * The instant a claim is measured on (`HubClock.hubNowMs`), or `null` when this phone
     * holds no sample of the hub's clock. Rows are *claimed* about on it — the presence
     * mark, the job line's "· stale" / "no heartbeat …", the stale-record menu item — while
     * [clockNow] keeps drawing their ages.
     */
    claimClockNow: () -> Long? = { null },
    /** The list's scroll state, kept here so the anchor can read and move it. */
    listState: LazyListState = rememberLazyListState(),
) {
    val tick = if (nowMs == null) rememberMinuteNow(clockNow) else null
    val now = nowMs ?: tick?.value ?: 0L
    // Read on the same tick as the ages: a claim is only ever as fresh as the clock it is
    // measured on, and that clock is the hub's or nothing at all.
    val claimNow = claimClockNow()
    val showStoppedTime = activeFirst && !textQueryActive
    // The two section folds come with the sections themselves
    // ([SessionSectionUi.collapsed]): they are saved per account, so the list
    // state — not this composition — owns them, and a process death no longer
    // reopens what the operator folded. A filter forces them open, which the
    // state has already applied.
    val pinnedCollapsed = sections.firstOrNull { it.kind == SessionSectionKind.PINNED }?.collapsed == true
    val inProgressCollapsed = sections.firstOrNull { it.kind == SessionSectionKind.IN_PROGRESS }?.collapsed == true
    var unfolded by rememberSaveable(stateSaver = UnfoldedSaver) { mutableStateOf<Map<String, Int>>(emptyMap()) }

    // The list holds its place while the hub moves rows around it (web
    // `SessionListScrollAnchor`): a pin floats a row to the pinned section,
    // an archive takes one away, work in progress drifts between buckets —
    // each is a change of what is composed above the reader, and Compose's
    // LazyColumn keeps its scroll by index, so the viewport would ride along
    // with whatever landed at that index instead of staying with what the
    // reader was looking at.
    //
    // The snapshot is taken here, in the recomposition that carries the new
    // sections, while `layoutInfo` still describes the old ones; the
    // correction runs once the new rows have measured, and only when the
    // reader is not scrolling themselves (a correction never fights a
    // finger). At the very top nothing is held (web `scrollTop <= 0`).
    val structure = remember(sections, pinnedCollapsed, inProgressCollapsed, unfolded, searching, previewLimit, selectedSessionId, keepUnreadSessionsVisible) {
        structureFingerprint(sections, pinnedCollapsed, inProgressCollapsed, unfolded, searching, previewLimit, selectedSessionId, keepUnreadSessionsVisible)
    }
    var anchoredStructure by remember { mutableStateOf<String?>(null) }
    var pendingAnchor by remember { mutableStateOf<ListAnchorSnapshot?>(null) }
    if (structure != anchoredStructure) {
        anchoredStructure = structure
        // Read without observation: a plain read of `layoutInfo` in
        // composition would subscribe the whole list to every scroll frame.
        pendingAnchor = Snapshot.withoutReadObservation {
            if (listState.firstVisibleItemIndex == 0 && listState.firstVisibleItemScrollOffset == 0) {
                null
            } else {
                anchorSnapshot(listState.layoutInfo)
            }
        }
    }
    LaunchedEffect(structure) {
        val snapshot = pendingAnchor ?: return@LaunchedEffect
        pendingAnchor = null
        // Let the new rows measure and draw first — one frame for the
        // composition's layout, one more so the correction lands after it.
        withFrameNanos { }
        withFrameNanos { }
        if (listState.isScrollInProgress) return@LaunchedEffect
        val correction = anchorScrollCorrection(snapshot.anchors, listState.layoutInfo.visibleItemsInfo)
        if (correction != null && correction != 0f) listState.scrollBy(correction)
    }

    CompositionLocalProvider(
        LocalSessionRowDisplayPrefs provides SessionRowDisplayPrefs(
            compactRows = compactRows,
            showPresenceBadge = showPresenceBadge,
        ),
        LocalSmoothListIndicators provides smoothIndicators,
    ) {
    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 6.dp, end = 8.dp, bottom = 8.dp),
    ) {
        if (botsHeader != null) {
            item(key = "bots-section-header", contentType = { HEADER }) {
                botsHeader()
            }
        }
        var sectionsSoFar = 0
        // `gap-1`: 4px before every section but the first.
        fun gap(key: String) {
            if (sectionsSoFar++ > 0) item(key = "gap-$key", contentType = { SPACER }) { Spacer(Modifier.height(4.dp)) }
        }
        sections.forEach { section ->
            when (section.kind) {
                SessionSectionKind.PINNED -> {
                    gap("pinned")
                    item(key = "header-pinned", contentType = { HEADER }) {
                        SectionHeader(
                            title = stringResource(R.string.sessions_section_pinned),
                            count = section.rows.size,
                            collapsed = pinnedCollapsed,
                            forcedOpen = searching,
                            pinned = true,
                            onToggle = { onToggleSection(SessionSectionKind.PINNED, !pinnedCollapsed) },
                        )
                    }
                    // `ml-3 pl-1 py-1 gap-0.5`: the rows 2px apart, 4px above
                    // the first and under the last. One item per row, so the
                    // scroll anchor can hold the viewport to a row of the
                    // pinned section, not to the section as one block.
                    if (!pinnedCollapsed || searching) {
                        section.rows.forEachIndexed { index, row ->
                            item(key = "pinned-row-${row.id}", contentType = { ROW }) {
                                Box(
                                    Modifier.padding(
                                        start = 16.dp,
                                        top = if (index == 0) 4.dp else 2.dp,
                                        bottom = if (index == section.rows.lastIndex) 4.dp else 0.dp,
                                    ),
                                ) {
                                    SessionRow(
                                        row = row,
                                        onOpen = onOpen,
                                        onLongPress = onLongPress,
                                        onQuickArchive = onQuickArchive?.let { run -> { run(row) } },
                                        onQuickUnpin = onQuickUnpin?.let { run -> { run(row) } },
                                        quickArchiving = row.id in archivingSessionIds,
                                        inRunningSection = true,
                                        detailedStatus = detailedStatus,
                                        now = now,
                                        claimNow = claimNow,
                                        showStoppedTime = showStoppedTime,
                                        showPrChip = showPrChip,
                                        prChipDisplay = prChipDisplay,
                                        selected = row.id == selectedSessionId,
                                    )
                                }
                            }
                        }
                    }
                }

                SessionSectionKind.IN_PROGRESS -> {
                    gap("in-progress")
                    item(key = "header-in-progress", contentType = { HEADER }) {
                        SectionHeader(
                            title = stringResource(R.string.sessions_section_in_progress),
                            count = section.rows.size,
                            collapsed = inProgressCollapsed,
                            forcedOpen = searching,
                            pulsingDot = true,
                            onToggle = { onToggleSection(SessionSectionKind.IN_PROGRESS, !inProgressCollapsed) },
                        )
                    }
                    if (!inProgressCollapsed || searching) {
                        // `ml-3 pl-1 py-1 gap-0.5`: the buckets 2px apart, 4px
                        // above the first. The label is its own item and each
                        // row its own, so the anchor holds the viewport to a
                        // row, not to a bucket as one block; the rows of one
                        // bucket touch: no gap between them on the web.
                        section.buckets.forEachIndexed { bucketIndex, bucket ->
                            item(key = "bucket-label-${bucket.kind}", contentType = { HEADER }) {
                                Column(Modifier.padding(start = 16.dp, top = if (bucketIndex == 0) 4.dp else 2.dp)) {
                                    BucketLabel(bucket.kind, bucket.rows.size)
                                }
                            }
                            bucket.rows.forEach { row ->
                                item(key = "bucket-row-${bucket.kind}-${row.id}", contentType = { ROW }) {
                                    Box(Modifier.padding(start = 16.dp)) {
                                        SessionRow(
                                            row = row,
                                            onOpen = onOpen,
                                            onLongPress = onLongPress,
                                            onQuickArchive = onQuickArchive?.let { run -> { run(row) } },
                                            onQuickUnpin = onQuickUnpin?.let { run -> { run(row) } },
                                            quickArchiving = row.id in archivingSessionIds,
                                            inRunningSection = true,
                                            detailedStatus = detailedStatus,
                                            now = now,
                                            claimNow = claimNow,
                                            showStoppedTime = showStoppedTime,
                                            showPrChip = showPrChip,
                                            prChipDisplay = prChipDisplay,
                                            selected = row.id == selectedSessionId,
                                        )
                                    }
                                }
                            }
                        }
                        item(key = "in-progress-tail", contentType = { SPACER }) { Spacer(Modifier.height(4.dp)) }
                    }
                }

                // The plain body of the ungrouped list keeps the old look:
                // unlabeled when it is the only section, divider + header once
                // something sits above it. (The web has no ungrouped list.)
                SessionSectionKind.RECENT -> {
                    gap("recent")
                    if (sectionsSoFar > 1) {
                        item(key = "divider-recent", contentType = { DIVIDER }) {
                            Column {
                                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))
                                SectionHeader(stringResource(R.string.sessions_section_sessions))
                            }
                        }
                    }
                    items(section.rows, key = { it.id }, contentType = { ROW }) { row ->
                        SessionRow(
                            row = row,
                            onOpen = onOpen,
                            onLongPress = onLongPress,
                            onQuickArchive = onQuickArchive?.let { run -> { run(row) } },
                            onQuickUnpin = onQuickUnpin?.let { run -> { run(row) } },
                            quickArchiving = row.id in archivingSessionIds,
                            detailedStatus = detailedStatus,
                            now = now,
                            claimNow = claimNow,
                            showStoppedTime = showStoppedTime,
                            showPrChip = showPrChip,
                            prChipDisplay = prChipDisplay,
                            selected = row.id == selectedSessionId,
                        )
                    }
                }

                SessionSectionKind.DIRECTORY -> {
                    val key = section.key.orEmpty()
                    val rows = section.rows
                    gap(key)
                    // Sticky over the rows that scroll under it (web `sticky
                    // top-0 z-10 bg-[bg]`). Keyed by the GROUP key, not the
                    // title — two machines sharing a directory name would
                    // collide on a title-derived key.
                    stickyHeader(key = "header-dir-$key", contentType = { HEADER }) {
                        Surface(color = MaterialTheme.hapiTokens.bg) {
                            DirectoryGroupHeader(
                                title = section.title.orEmpty(),
                                count = rows.size,
                                collapsed = section.collapsed,
                                onToggle = { section.key?.let(onToggleGroup) },
                                onLongPress = { at ->
                                    onGroupLongPress(
                                        key,
                                        section.displayName ?: section.title.orEmpty(),
                                        key.substringAfter("::"),
                                        at,
                                    )
                                },
                                tag = "directory-header-$key",
                            )
                        }
                    }
                    // Collapsed groups keep their rows in the section (counts and
                    // tests see the full group); only rendering skips them.
                    if (!section.collapsed) {
                        val limit = unfolded[key] ?: previewLimit
                        val preview = directoryPreview(rows, limit, previewLimit, selectedSessionId, keepUnreadSessionsVisible)
                        val visible = preview.visibleRows

                        item(key = "lead-$key", contentType = { SPACER }) { Spacer(Modifier.height(4.dp)) }
                        visible.forEachIndexed { index, row ->
                            // A line between the sessions pinned in this directory and the rest.
                            if (index > 0 && visible[index - 1].summary.pinned == true && row.summary.pinned != true) {
                                item(key = "pin-divider-$key-$index", contentType = { DIVIDER }) { PinDivider() }
                            }
                            items(listOf(row), key = { it.id }, contentType = { ROW }) {
                                // Directory rows carry no project (their header
                                // names it). `ml-3 pl-1 pb-0.5`: 16px in from the
                                // list's edge, 2px under.
                                Box(Modifier.padding(start = 16.dp, bottom = 2.dp)) {
                                    SessionRow(
                                        row = row,
                                        onOpen = onOpen,
                                        onLongPress = onLongPress,
                                        onQuickArchive = onQuickArchive?.let { run -> { run(row) } },
                                        onQuickUnpin = onQuickUnpin?.let { run -> { run(row) } },
                                        quickArchiving = row.id in archivingSessionIds,
                                        inDirectory = true,
                                        detailedStatus = detailedStatus,
                                        now = now,
                                        claimNow = claimNow,
                                        showStoppedTime = showStoppedTime,
                                        showPrChip = showPrChip,
                                        prChipDisplay = prChipDisplay,
                                        selected = row.id == selectedSessionId,
                                    )
                                }
                            }
                        }
                        if (preview.hasFoldControls) {
                            item(key = "fold-$key", contentType = { FOLD }) {
                                FoldButtons(
                                    collapseCount = preview.collapseCount,
                                    expandCount = preview.expandCount,
                                    onMore = { unfolded = unfolded + (key to SessionPreviewFold.next(limit, previewLimit, rows.size)) },
                                    onFewer = { unfolded = unfolded + (key to SessionPreviewFold.previous(limit, previewLimit)) },
                                )
                            }
                        }
                        item(key = "tail-$key", contentType = { SPACER }) { Spacer(Modifier.height(2.dp)) }
                    }
                }

                // A directory whose sessions all floated to the pinned sections:
                // the header stays, with what still acts on the project and no
                // rows under it (web `renderActionOnlyGroupHeader`).
                SessionSectionKind.ACTION_ONLY -> {
                    val key = section.key.orEmpty()
                    gap(key)
                    item(key = "action-only-$key", contentType = { HEADER }) {
                        ActionOnlyGroupHeader(
                            title = section.title.orEmpty(),
                            tag = "action-only-$key",
                            onMore = { at ->
                                onGroupLongPress(
                                    key,
                                    section.displayName ?: section.title.orEmpty(),
                                    key.substringAfter("::"),
                                    at,
                                )
                            },
                            onCopyPath = onCopyGroupPath?.let { copy -> { copy(key.substringAfter("::")) } },
                            onNewSession = actionOnlyNewSession(key, onNewSessionInGroup),
                        )
                    }
                }
            }
        }
    }
    }
}

/**
 * "New session here" for a rowless directory — the web's
 * `getNewSessionInGroup` gate: a host that can open one, and a real directory
 * ("Other" is not one). Null hides the button.
 */
private fun actionOnlyNewSession(
    key: String,
    onNewSessionInGroup: ((machineId: String?, directory: String) -> Unit)?,
): (() -> Unit)? {
    val open = onNewSessionInGroup ?: return null
    val directory = key.substringAfter("::")
    if (directory == "Other") return null
    val machineId = key.substringBefore("::").takeIf { it != UNKNOWN_MACHINE_ID && it.isNotBlank() }
    return { open(machineId, directory) }
}

/**
 * The header a directory keeps once every one of its sessions floated away
 * (web `renderActionOnlyGroupHeader`, `SessionList.tsx:3011-3055`): its name and
 * the three things a project with no visible rows still offers — its actions
 * menu (⋮), its path on the clipboard, a new session in it. No chevron and no
 * count: there is nothing under it to fold, and a tap does nothing.
 */
@Composable
private fun ActionOnlyGroupHeader(
    title: String,
    tag: String,
    onMore: (Offset) -> Unit,
    onCopyPath: (() -> Unit)?,
    onNewSession: (() -> Unit)?,
) {
    val tokens = MaterialTheme.hapiTokens
    var position by remember { mutableStateOf<LayoutCoordinates?>(null) }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .onGloballyPositioned { position = it }
            .heightIn(min = 36.dp)
            .padding(start = 8.dp, end = 8.dp, top = 6.dp, bottom = 6.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            color = tokens.fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        HeaderIconButton(
            icon = HapiIcons.GroupMore,
            contentDescription = stringResource(R.string.sessions_group_more),
            tag = "$tag-more",
            onClick = { onMore(position?.localToWindow(Offset.Zero) ?: Offset.Unspecified) },
        )
        onCopyPath?.let { copy ->
            CopyPathButton(tag = "$tag-copy", onClick = copy)
        }
        onNewSession?.let { start ->
            HeaderIconButton(
                icon = HapiIcons.Plus,
                contentDescription = stringResource(R.string.sessions_group_new),
                tag = "$tag-new",
                onClick = start,
            )
        }
    }
}

/** A 24px touch target in the hint colour, as the web's group header buttons are (`h-6 w-6`). */
@Composable
private fun HeaderIconButton(
    icon: ImageVector,
    contentDescription: String,
    tag: String,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(24.dp)
            .clip(CircleShape)
            .clickable(onClick = onClick)
            .testTag(tag),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = MaterialTheme.hapi.hint,
            modifier = Modifier.size(14.dp),
        )
    }
}

/**
 * The web's `CopyPathButton`: the path goes to the clipboard and the mark
 * becomes a check for a moment — copying is a convenience, so a failure says
 * nothing.
 */
@Composable
private fun CopyPathButton(tag: String, onClick: () -> Unit) {
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (!copied) return@LaunchedEffect
        delay(1_500)
        copied = false
    }
    Box(
        modifier = Modifier
            .size(24.dp)
            .clip(CircleShape)
            .clickable {
                onClick()
                copied = true
            }
            .testTag(tag),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = if (copied) HapiIcons.Check else HapiIcons.Copy,
            contentDescription = stringResource(R.string.sessions_group_copy_path),
            tint = if (copied) MaterialTheme.hapiTokens.badgeSuccessText else MaterialTheme.hapi.hint,
            modifier = Modifier.size(14.dp),
        )
    }
}

private data class SessionRowDisplayPrefs(
    val compactRows: Boolean = false,
    val showPresenceBadge: Boolean = true,
)

private val LocalSessionRowDisplayPrefs = androidx.compose.runtime.compositionLocalOf { SessionRowDisplayPrefs() }

/**
 * Smooth list indicators (Display settings, web `hapi-smooth-list-indicators`,
 * on by default): what [breathingAlpha] and the pulse dots read. Default true
 * keeps every host that does not set it (specimens, previews) as it was.
 */
private val LocalSmoothListIndicators = androidx.compose.runtime.compositionLocalOf { true }

/**
 * The header of the pinned and of the in-progress section (web
 * `renderPinnedSection`): a 32px row — 6 above and below a 20px line — of
 * the chevron, the title at 14px medium, and the count in 11px. The
 * in-progress one has a green dot that breathes before its title; the pinned
 * one, the web's pin mark after it. Both fold and unfold on a tap.
 */
@Composable
private fun SectionHeader(
    title: String,
    count: Int,
    collapsed: Boolean,
    forcedOpen: Boolean,
    onToggle: () -> Unit,
    pinned: Boolean = false,
    pulsingDot: Boolean = false,
) {
    // The header's state, said for assistive technology (Compose has no "expanded" property).
    val state = stringResource(
        if (collapsed && !forcedOpen) R.string.sessions_group_expand else R.string.sessions_group_collapse,
    )
    val hint = MaterialTheme.hapi.hint
    val shut = collapsed && !forcedOpen
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onToggle)
            .semantics {
                role = Role.Button
                stateDescription = state
            }
            .testTag(if (pinned) "section-header-pinned" else "section-header-in-progress")
            .heightIn(min = 32.dp)
            .padding(start = 8.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Chevron(shut)
        if (pulsingDot) {
            // A 14px box holds the 6px dot, as the web's does: the dot rides the line's middle.
            Box(Modifier.size(14.dp), contentAlignment = Alignment.Center) {
                PulseDot(MaterialTheme.hapiTokens.badgeSuccessText, Modifier.size(6.dp))
            }
        }
        Row(
            modifier = Modifier.weight(1f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = MaterialTheme.hapiTokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier,
            )
            if (pinned) {
                // web `PinnedSectionIcon`: 14px in the hint color, a pixel up.
                Icon(HapiIcons.PinnedSection, contentDescription = null, tint = hint, modifier = Modifier.size(14.dp).offset(y = (-1).dp))
            }
        }
        CountLabel(count)
    }
}

/** `({count})`: 11px in the hint color, its digits in step. */
@Composable
private fun CountLabel(count: Int) {
    Text(
        text = "($count)",
        style = MaterialTheme.typography.labelSmall.copy(
            fontSize = 11.sp,
            lineHeight = 16.5.sp,
            letterSpacing = 0.sp,
            fontWeight = FontWeight.Normal,
            fontFeatureSettings = "tnum",
        ),
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        modifier = Modifier,
    )
}

/** The web's 14px chevron: pointing down, or a quarter turn back to the right when collapsed. */
@Composable
private fun Chevron(collapsed: Boolean) {
    Icon(
        imageVector = HapiIcons.ChevronDown,
        contentDescription = stringResource(if (collapsed) R.string.sessions_group_expand else R.string.sessions_group_collapse),
        tint = MaterialTheme.hapi.hint,
        modifier = Modifier.size(14.dp).rotate(if (collapsed) -90f else 0f),
    )
}

/**
 * Opacity 1 to 0.5 and back, two seconds the cycle: how the web's indicators
 * breathe (`writePulse`). Only called by what breathes — a list of stopped
 * rows runs no animation at all.
 */
@Composable
private fun breathingAlpha(): Float = indicatorPulseAlpha(LocalSmoothListIndicators.current)

/**
 * The pulse's opacity, as the setting asks for it: a breathing loop from 1 to
 * 0.5 and back while smooth indicators are on, and a still `1f` while they are
 * off — the dot keeps its colour and stops moving, which is the web's
 * `writePulse` with its compositor transition gone. Reduced motion (P6f)
 * freezes the loop at its resting value without being asked to.
 */
@Composable
internal fun indicatorPulseAlpha(smooth: Boolean): Float {
    if (!smooth) return 1f
    return rememberPulseAlpha(label = "pulse", easing = FastOutSlowInEasing)
}

/** A dot that breathes: the in-progress section's, and its buckets'. */
@Composable
private fun PulseDot(color: Color, modifier: Modifier = Modifier) {
    val alpha = breathingAlpha()
    Box(modifier.graphicsLayer { this.alpha = alpha }.background(color, CircleShape))
}

/**
 * Collapsible directory-group header (web `renderDirectoryGroup` header): a
 * 36px row — `py-1.5` over the 24px line the web keeps for buttons — of the
 * chevron, the display name at 14px medium, and the count in 11px. The web
 * header also carries its row menu and new-session buttons, 8px apart
 * before the count; those are not features here.
 */
@Composable
private fun DirectoryGroupHeader(
    title: String,
    count: Int,
    collapsed: Boolean,
    onToggle: () -> Unit,
    tag: String,
    onLongPress: (Offset) -> Unit = {},
) {
    val directoryState = stringResource(if (collapsed) R.string.sessions_group_expand else R.string.sessions_group_collapse)
    var position by remember { mutableStateOf<LayoutCoordinates?>(null) }
    var pressedAt by remember { mutableStateOf(Offset.Unspecified) }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .onGloballyPositioned { position = it }
            .pointerInput(tag) {
                awaitEachGesture { awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial).let { pressedAt = it.position } }
            }
            .combinedClickable(
                onClick = onToggle,
                onLongClick = {
                    val at = position?.localToWindow(pressedAt) ?: Offset.Unspecified
                    onLongPress(at)
                },
            )
            .semantics {
                role = Role.Button
                stateDescription = directoryState
            }
            .testTag(tag)
            .heightIn(min = 36.dp)
            .padding(start = 8.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Chevron(collapsed)
        Text(
            text = title,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            color = MaterialTheme.hapiTokens.fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        CountLabel(count)
    }
}

@Composable
private fun SectionHeader(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.SemiBold,
        color = MaterialTheme.hapi.hint,
        modifier = Modifier.padding(start = 10.dp, end = 8.dp, top = 12.dp, bottom = 4.dp),
    )
}

/**
 * The label over one bucket of the in-progress section (web `RUNNING_BUCKETS`):
 * `px-1 pt-1 pb-0.5`, a 6px dot that breathes, 4px, and "Running (2)" at
 * 11px medium — green for jobs and working, the warning color for pending.
 */
@Composable
private fun BucketLabel(kind: RunningBucket, count: Int) {
    val tokens = MaterialTheme.hapiTokens
    val color = if (kind == RunningBucket.PENDING) tokens.badgeWarningText else tokens.badgeSuccessText
    val label = stringResource(
        when (kind) {
            RunningBucket.JOBS -> R.string.sessions_bucket_jobs
            RunningBucket.WORKING -> R.string.sessions_presence_running
            RunningBucket.PENDING -> R.string.sessions_badge_pending
        },
    )
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 4.dp, end = 4.dp, top = 4.dp, bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        PulseDot(color, Modifier.size(6.dp))
        Text(
            text = "$label ($count)",
            style = MaterialTheme.typography.labelSmall.copy(
                fontSize = 11.sp,
                lineHeight = 16.5.sp,
                letterSpacing = 0.sp,
                fontWeight = FontWeight.Medium,
            ),
            color = color,
            maxLines = 1,
            modifier = Modifier,
        )
    }
}

/** What asks for the operator, as the web's `requestKind` names it: a permission, or an answer. */
internal enum class RequestKind {
    Permission,
    Input;

    /** The hub's own token for this kind — `PendingRequest.kind` and `pendingRequestKinds`. */
    internal val hubKind: String
        get() = if (this == Permission) SummaryPatching.KIND_PERMISSION else SummaryPatching.KIND_INPUT
}

/** How many tools the pending mark's tooltip names before it stops listing and counts the rest. */
internal const val PENDING_TOOLTIP_MAX_TOOLS = 5

/**
 * The pending requests' tools, as the row's "pending" mark says them (P6z).
 *
 * @property tools the tool names to show — the hub's own tokens, which are
 * never translated — in the order the hub listed them, at most
 * [PENDING_TOOLTIP_MAX_TOOLS] of them.
 * @property more how many pending requests those lines do not name: the tail
 * of a long queue, and — the one case a cap alone would get wrong — the queue
 * of a **single** tool, where listing "Bash" alone would hide that three more
 * Bash requests are waiting ("Bash", "+3 more").
 */
internal data class PendingToolTooltip(val tools: List<String>, val more: Int) {
    val isEmpty: Boolean get() = tools.isEmpty() && more <= 0
}

/**
 * The pending queue behind one row's mark (P6z, P7a): the requests of [kind]
 * **only** — the mark stands for one kind of ask, so its body lists that kind
 * and nothing else — with their distinct tools in the hub's order, a single
 * tool counted rather than repeated, at most [max] names and the rest counted
 * in [PendingToolTooltip.more]. A request whose tool is blank names nothing and
 * is not counted.
 *
 * The count comes from the hub's authoritative [pendingRequestsCount], so a
 * summary capped at five requests still counts its whole queue — but only while
 * every pending request shares this kind. A mixed queue's total adds both kinds
 * together, so "+N more" would be a number about something else; it is
 * suppressed rather than guessed (web `AttentionTooltipDetail`).
 */
internal fun pendingToolTooltip(
    requests: List<PendingRequest>,
    kind: RequestKind,
    pendingRequestKinds: List<String>,
    pendingRequestsCount: Int,
    max: Int = PENDING_TOOLTIP_MAX_TOOLS,
): PendingToolTooltip {
    val counts = LinkedHashMap<String, Int>()
    for (request in requests) {
        if (request.kind != kind.hubKind) continue
        val tool = request.tool.trim()
        if (tool.isEmpty()) continue
        counts[tool] = (counts[tool] ?: 0) + 1
    }
    if (counts.isEmpty()) return PendingToolTooltip(emptyList(), 0)

    // Only a queue of one kind can be counted at all: the summary's total
    // otherwise adds the other kind's requests in.
    val onlyThisKind = pendingRequestKinds.size == 1 && pendingRequestKinds[0] == kind.hubKind
    val queue = counts.values.sum()
    // One type: the name once and how many more of it are waiting. Five
    // identical lines say less than "Bash +4 more" does.
    if (counts.size == 1) {
        val (tool, count) = counts.entries.first()
        val total = if (onlyThisKind) maxOf(pendingRequestsCount, count) else count
        return PendingToolTooltip(listOf(tool), if (onlyThisKind) total - 1 else 0)
    }
    val named = if (max < 1) emptyList() else counts.keys.take(max)
    val covered = named.sumOf { counts.getValue(it) }
    val total = if (onlyThisKind) maxOf(pendingRequestsCount, queue) else queue
    return PendingToolTooltip(named, if (onlyThisKind) (total - covered).coerceAtLeast(0) else 0)
}

/**
 * The pending mark spoken (P7a): its word, the sentence that names the kind, the
 * tools the queue waits on, and "+N more" — the same three things the tooltip
 * shows, so a screen reader (and a keyboard, which cannot long-press at all)
 * hears the queue with no gesture. [moreLabel] is already translated; the tool
 * names are the hub's tokens and are never.
 */
internal fun pendingMarkDescription(
    label: String,
    body: String,
    waiting: PendingToolTooltip,
    moreLabel: String?,
): String = buildString {
    append(label)
    if (waiting.tools.isNotEmpty()) append(" · ").append(body).append(' ').append(waiting.tools.joinToString(", "))
    if (moreLabel != null) append(" · ").append(moreLabel)
}

/**
 * The pending mark's tooltip: the queue behind the mark (P6z, P7a) — its one
 * word, the sentence that names [kind] ("Approve:" / "Reply to:"), the tools
 * waiting on the operator, and "+N more" for the requests no line names.
 * The tool names are the hub's own tokens and are never translated: `Bash` is
 * `Bash` in every language; only the count after them is the tooltip's.
 */
@Composable
internal fun PendingRequestsTooltip(waiting: PendingToolTooltip, kind: RequestKind) {
    Column(Modifier.testTag("session-pending-tooltip")) {
        Text(
            text = stringResource(R.string.sessions_badge_pending),
            style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
        )
        Text(
            text = stringResource(
                if (kind == RequestKind.Permission) R.string.sessions_pending_approve else R.string.sessions_pending_reply,
            ),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(top = 2.dp).testTag("session-pending-body"),
        )
        for (tool in waiting.tools) {
            Text(
                text = tool,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(top = 2.dp).testTag("session-pending-tool"),
            )
        }
        if (waiting.more > 0) {
            Text(
                text = stringResource(R.string.sessions_pending_more, waiting.more),
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(top = 2.dp).testTag("session-pending-more"),
            )
        }
    }
}

/**
 * What a row shows besides its title and time. The web's `SessionRowSummary`
 * decides it from the session, the status mode and the section; it is
 * decided here, without Compose, so tests pin every case.
 *
 * @property running work the agent is doing: the presence mark is solid and
 * a spinner stands where the unread dot would.
 * @property emphasizeUnread unread and at rest: a bold title and a time
 * in the link color, each, with the dot.
 * @property modelError a model error not recovered from: the amber mark.
 * @property requestKind a permission or an answer the row waits for: its mark after the title.
 * @property pendingWord the word "pending" after that mark — only in the
 * standard status mode, and not inside the in-progress section.
 * @property pendingCount "pending n" at the end of the line — the standard
 * mode's count, when something is pending.
 * @property todos todos still to do, "2/5" by a bulb; all done shows nothing.
 * @property scheduledCount messages waiting to be sent at their hour: the
 * clock mark, in either status mode (P7c).
 * @property nextScheduledAt when the soonest of those fires (web
 * `SessionRowSummary`'s schedule tooltip); null when the hub did not say.
 * @property tasks repeat or queued tasks the hub runs: the repeat mark, in
 * either status mode (P7c).
 * @property nextTaskRunAt when the soonest of those runs (web
 * `formatTaskTooltipDetail`); null when the hub did not say.
 */
internal data class SessionRowMarks(
    val running: Boolean,
    val emphasizeUnread: Boolean,
    val modelError: Boolean,
    val requestKind: RequestKind?,
    val pendingWord: Boolean,
    val pendingCount: Int,
    val todos: TodoProgress?,
    val scheduledCount: Int,
    val nextScheduledAt: Long?,
    val tasks: Int,
    val nextTaskRunAt: Long?,
) {
    /** At rest, unread is a dot in the theme's success green — unless a request mark stands in its place. */
    val unreadDot: Boolean get() = !running && emphasizeUnread && requestKind == null
}

internal fun sessionRowMarks(row: SessionRowUi, detailedStatus: Boolean, inRunningSection: Boolean): SessionRowMarks {
    val summary = row.summary
    val running = row.presence.pulses
    // Requests left on an unconnected session can no longer be answered (web `classifySessionAttention`).
    val kinds = if (summary.active) summary.pendingRequestKinds else emptyList()
    val asksPermission = "permission" in kinds
    val asksInput = "input" in kinds
    // The detailed status mode explains every mark (web `attention`); the standard mode names none.
    val urgent = detailedStatus && (asksPermission || asksInput)
    val explained = detailedStatus && (asksPermission || asksInput || row.unread || (summary.active && summary.backgroundTaskCount > 0))
    val pendingSomething = summary.active && summary.pendingRequestsCount > 0
    val requestKind = when {
        urgent -> if (asksPermission) RequestKind.Permission else RequestKind.Input
        pendingSomething -> if (kinds.isNotEmpty() && !asksPermission) RequestKind.Input else RequestKind.Permission
        else -> null
    }
    return SessionRowMarks(
        running = running,
        // While any work runs, the spinner's color carries unread; the bold
        // title and accented time are the at-rest look.
        emphasizeUnread = row.unread && !running,
        modelError = summary.metadata?.lastModelError?.isUrgent == true,
        requestKind = requestKind,
        pendingWord = requestKind != null && !urgent && !inRunningSection,
        pendingCount = if (!explained && pendingSomething) summary.pendingRequestsCount else 0,
        todos = summary.todoProgress?.takeIf { it.completed != it.total },
        // P7c: a schedule the operator set and a task the hub runs are state,
        // not explanation — the row says so in both status modes, so a session
        // with something waiting to fire can be found without turning a display
        // setting on first (the web gates both on its detailed mode; the mark
        // itself keeps the web's words and timing, see [SessionRowHeaderLine]).
        scheduledCount = summary.futureScheduledMessageCount,
        // The mark says when the next one fires: the soonest instant the hub
        // reported, in the tooltip and in the spoken description alike.
        nextScheduledAt = summary.nextScheduledAt,
        tasks = summary.activeTaskCount,
        nextTaskRunAt = summary.nextTaskRunAt,
    )
}

// --------------------------------------------------------- mark timing --

/**
 * A moment still ahead, as a row says it (web `formatFutureRelativeTime`,
 * `lib/scheduledTime.ts`): a countdown under a week, the instant itself past
 * that — a date a week out is read better than "in 9d".
 */
internal sealed interface FutureMoment {
    /** Due, or already past: the hub never promises the past, so this is "about now". */
    data object Soon : FutureMoment
    data object UnderMinute : FutureMoment
    data class InMinutes(val count: Long) : FutureMoment
    data class InHours(val count: Long) : FutureMoment
    data class InDays(val count: Long) : FutureMoment

    /** A week or more away; [atMs] is milliseconds (a seconds value is widened first, as on the web). */
    data class OnInstant(val atMs: Long) : FutureMoment
}

/** `formatFutureRelativeTime`'s arithmetic, ceilings and all. */
internal fun futureMoment(nowMs: Long, atMs: Long): FutureMoment {
    val ms = if (atMs < 1_000_000_000_000L) atMs * 1000 else atMs
    val delta = ms - nowMs
    if (delta <= 0) return FutureMoment.Soon
    if (delta < 60_000) return FutureMoment.UnderMinute
    val minutes = (delta + 59_999) / 60_000
    if (minutes < 60) return FutureMoment.InMinutes(minutes)
    val hours = (minutes + 59) / 60
    if (hours < 24) return FutureMoment.InHours(hours)
    val days = (hours + 23) / 24
    if (days < 7) return FutureMoment.InDays(days)
    return FutureMoment.OnInstant(ms)
}

/**
 * The web's `formatScheduledFireLabel`: the countdown, then the clock time —
 * unless the countdown already is the instant (a week or more away).
 */
internal fun fireLabel(relative: String, absolute: String): String =
    if (relative == absolute) relative else "$relative · $absolute"

/**
 * What a mark says to a screen reader: its own word, and when the thing it
 * counts down to happens, when the hub said (web `title`/tooltip body).
 */
internal fun markDescription(label: String, whenLabel: String?): String =
    if (whenLabel == null) label else "$label · $whenLabel"

/** Web `formatTaskTooltipDetail`'s three answers, over the hub's `nextTaskRunAt`. */
internal sealed interface TaskMarkTime {
    /** Due but not sent: the machine may be away, or the session closed — still "due", not "failed". */
    data object DueNow : TaskMarkTime

    /** Nothing scheduled: the task waits on the agent taking a prompt. */
    data object Waiting : TaskMarkTime

    data class Next(val atMs: Long) : TaskMarkTime
}

/** The hub never reports a next run in the past; one that is due reads as due. */
internal fun taskMarkTime(nextTaskRunAt: Long?, nowMs: Long): TaskMarkTime = when {
    nextTaskRunAt == null -> TaskMarkTime.Waiting
    nextTaskRunAt <= nowMs -> TaskMarkTime.DueNow
    else -> TaskMarkTime.Next(nextTaskRunAt)
}

/** A future moment in the list's words (`session.time.*` on the web). */
@Composable
private fun futureMomentLabel(moment: FutureMoment): String = when (moment) {
    FutureMoment.Soon -> stringResource(R.string.sessions_time_soon)
    FutureMoment.UnderMinute -> stringResource(R.string.sessions_time_in_less_than_minute)
    is FutureMoment.InMinutes -> stringResource(R.string.sessions_time_in_minutes, moment.count.toInt())
    is FutureMoment.InHours -> stringResource(R.string.sessions_time_in_hours, moment.count.toInt())
    is FutureMoment.InDays -> stringResource(R.string.sessions_time_in_days, moment.count.toInt())
    is FutureMoment.OnInstant -> instantLabel(moment.atMs)
}

/** Web `formatScheduledTime`: the locale's month/day, hour and minute of [atMs]. */
private fun instantLabel(atMs: Long): String =
    DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT, Locale.getDefault()).format(Date(atMs))

/** `formatScheduledFireLabel` over the row's minute tick: "in 5m · Jun 16, 1:45 PM". */
@Composable
private fun fireLabelOf(nowMs: Long, atMs: Long): String {
    val moment = futureMoment(nowMs, atMs)
    // The clock half reads the same seconds-or-milliseconds value the countdown did.
    val ms = if (atMs < 1_000_000_000_000L) atMs * 1000 else atMs
    return fireLabel(futureMomentLabel(moment), instantLabel(ms))
}

/**
 * P7b — a tooltip opens on focus, not only on a long press. The anchor keeps
 * taking a touch long press (`TooltipBox`'s own gesture), and now answers the
 * focus a keyboard, a D-pad or a screen reader gives it: `show()` on focus,
 * `dismiss()` when focus leaves, so the words P6z/P6q put in a bubble are
 * reachable without the one gesture a keyboard does not have.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Modifier.tooltipOnFocus(state: TooltipState): Modifier {
    val scope = rememberCoroutineScope()
    return this
        .onFocusChanged { focus ->
            if (focus.isFocused) scope.launch { state.show() } else state.dismiss()
        }
        // The anchor is a focus target in its own right: a mark is 14px of
        // glyph, and a keyboard or D-pad has to be able to land on it before
        // any of this matters.
        .focusable()
}

/**
 * One hint-colored mark after the title (clock, repeat): its spoken label is
 * the count and — this is the P6q addition — when the next one fires, which
 * a long press also spells out in the web's own bubble (the detailed status
 * mode is the only mode these marks exist in anyway).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SessionMarkIcon(
    imageVector: ImageVector,
    description: String,
    header: String,
    detail: String,
    tint: Color,
    tag: String,
) {
    val tooltip = rememberTooltipState()
    TooltipBox(
        positionProvider = TooltipDefaults.rememberPlainTooltipPositionProvider(),
        tooltip = {
            PlainTooltip {
                Column {
                    Text(text = header, style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium))
                    Text(text = detail, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 2.dp))
                }
            }
        },
        state = tooltip,
    ) {
        Icon(
            imageVector = imageVector,
            contentDescription = description,
            tint = tint,
            // P7b: focused (keyboard/D-pad/screen reader) opens the bubble the
            // long press used to be the only way to.
            modifier = Modifier.size(14.dp).testTag(tag).tooltipOnFocus(tooltip),
        )
    }
}

/**
 * One session of the list — the web's row (`SessionRowSummary` in a
 * `py-2 pl-2.5 pr-2` button): a 24px agent glyph with its presence mark on
 * the corner, 10px, then a column of lines 2px apart. The first line is
 * always there ([SessionRowHeaderLine]); under it come a running job's line
 * and the line that names the project — or, inside a directory, the
 * worktree's name when there is one. A one-line row is 40px tall: 8 above
 * and below a 24px line.
 *
 * What a finger does to it: a tap opens the session, a long press opens the
 * web's action menu at the finger, and a touch that has travelled past the
 * tap slop — the list scrolling under it, or a sideways drag — opens
 * nothing. There is no swipe: the row has no card behind it to reveal.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SessionRow(
    row: SessionRowUi,
    onOpen: (String, ChatOpenTarget?) -> Unit,
    onLongPress: (SessionRowUi, Offset) -> Unit,
    inRunningSection: Boolean = false,
    /** Inside a directory group: the header names the project, so the row shows a worktree's name at most. */
    inDirectory: Boolean = false,
    detailedStatus: Boolean = false,
    now: Long,
    /** The hub's clock, or `null` with no sample: what this row may *claim* (`HubClock.hubNowMs`). */
    claimNow: Long? = null,
    showStoppedTime: Boolean = true,
    showPrChip: Boolean = false,
    prChipDisplay: PrChipDisplayProfile? = null,
    /**
     * The open session (web `aria-current="page"`): its row wears the current
     * row's wash and says so to assistive technology. Being the open one never
     * changes what the list composes — the fold that keeps it visible is
     * `SessionPreviewFold.visible`'s, not this flag's.
     */
    selected: Boolean = false,
    /**
     * The row's own trailing quick actions (web `.session-row-quick-action`,
     * P6r): archive an active row, unpin a pinned one, without the long press.
     * Null hides the button; the list hands the archive the same confirmation
     * the menu's entry takes.
     */
    onQuickArchive: (() -> Unit)? = null,
    onQuickUnpin: (() -> Unit)? = null,
    /** This row's archive is on its way (web `quickArchivePending`): its button waits. */
    quickArchiving: Boolean = false,
) {
    val rowPrefs = LocalSessionRowDisplayPrefs.current
    val compact = rowPrefs.compactRows
    val summary = row.summary
    val newActivity = stringResource(R.string.sessions_item_new_activity)
    // Where the finger went down on the row, in the window's coordinates: the menu opens there, as the web's does.
    var pressedAt by remember { mutableStateOf(Offset.Unspecified) }
    var position by remember { mutableStateOf<LayoutCoordinates?>(null) }
    // `projectLabel · machineLabel` names a row above the directories; one in a directory, its worktree.
    val meta = if (compact) {
        null
    } else if (inDirectory) {
        row.worktreeLabel
    } else {
        listOfNotNull(row.projectLabel ?: "Other", row.machine?.let { machineFilterLabel(it) }).joinToString(" · ")
    }
    // The web raises the current row's `--app-hint` on the row itself
    // (`index.css`), so everything under it — the meta line, the time, the
    // quiet marks — brightens with it.
    val tokens = MaterialTheme.hapiTokens
    val extended = MaterialTheme.hapi
    val selectedHint = sessionRowSelectedHint(tokens)
    CompositionLocalProvider(
        LocalHapiTokens provides if (selected) tokens.copy(hint = selectedHint) else tokens,
        LocalHapiExtendedColors provides if (selected) extended.copy(hint = selectedHint) else extended,
    ) {
    BoxWithConstraints(
        modifier = Modifier
            .testTag("session-row-${row.id}")
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(if (selected) sessionRowSelectedBackground(tokens) else Color.Transparent)
            .onGloballyPositioned { position = it }
            .pointerInput(row.id) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    pressedAt = down.position
                    // A finger that has travelled past the slop, more sideways than up or down, is
                    // neither the touch that opens the row nor the press that opens its menu: its
                    // moves are consumed here, in the Initial pass, before anyone else sees them —
                    // consumption is what cancels the row's tap and its pending long press, without
                    // touching the row's semantics, so a click from a keyboard or from TalkBack
                    // always opens. Straight up and down is never consumed: those moves belong to
                    // the list scrolling under them, and once the scroll has claimed the gesture
                    // (its moves come back consumed) this hand is off.
                    var sideways = false
                    while (!sideways) {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        // The finger that went down: where it is now tells whether the touch has
                        // become a sideways one.
                        val finger = event.changes.firstOrNull { it.id == down.id } ?: break
                        if (!finger.pressed) break
                        val moved = finger.position - down.position
                        if (moved.getDistance() > viewConfiguration.touchSlop && abs(moved.x) > abs(moved.y)) {
                            finger.consume()
                            sideways = true
                        } else if (awaitPointerEvent(PointerEventPass.Final).changes.any { it.isConsumed }) {
                            break // the list has taken the gesture: the moves are its to have
                        }
                    }
                }
            }
            .combinedClickable(
                onClick = {
                    onOpen(row.id, row.contentHit?.let { ChatOpenTarget(messageId = it.messageId, messageQuery = it.messageQuery) })
                },
                onLongClick = {
                    val pressed = pressedAt
                    val at = if (position != null && pressed != Offset.Unspecified) position?.localToWindow(pressed) else null
                    onLongPress(row, at ?: Offset.Unspecified)
                },
            )
            // web: for assistive technology, the row says it has new activity (`sr-only`) — and
            // which row is the open one (`aria-current="page"` → `selected`).
            .semantics(mergeDescendants = true) {
                if (row.unread) stateDescription = newActivity
                if (selected) this.selected = true
            }
            .padding(start = 10.dp, end = 8.dp, top = if (compact) 6.dp else 8.dp, bottom = if (compact) 6.dp else 8.dp),
    ) {
        // How much room the row has is what decides whether the two row-end buttons are drawn at all:
        // each is a 48dp target, and on a narrow row (a 320dp window, marks and a pending count already
        // spoken for) they would leave the title nothing to be tapped on. There the long press still
        // opens the same two actions, with their confirmations.
        val roomForQuickActions = maxWidth >= QUICK_ACTION_MIN_ROW_WIDTH
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
        AgentIconWithPresence(row, compact = compact, showPresenceBadge = rowPrefs.showPresenceBadge)
        Spacer(modifier = Modifier.width(if (compact) 8.dp else 10.dp))
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            val pendingRequestId = summary.pendingRequests.firstOrNull()?.id?.takeIf { it.isNotBlank() }
            SessionRowHeaderLine(
                row, inRunningSection, detailedStatus, now, showStoppedTime, showPrChip, prChipDisplay,
                onOpenPending = pendingRequestId?.let { requestId ->
                    { onOpen(row.id, ChatOpenTarget(pendingRequestId = requestId)) }
                },
            )
            row.contentHit?.let { hit -> ContentHitLine(hit) }
            row.runningJob?.let { AttachedJobLine(it, now, claimNow) }
            if (!meta.isNullOrEmpty()) MetaLine(meta)
        }
        // P6r: the row's own two actions at its end (web `.session-row-quick-action` — the hover
        // buttons of an active or a pinned row), each a 48dp target, without the long press's menu.
        // Unpin first, then archive, as the web orders them; a row that is neither shows nothing.
        val pinnedNow = summary.pinned == true || summary.globalPinned == true
        val showUnpin = roomForQuickActions && onQuickUnpin != null && pinnedNow && !row.reopening
        val showArchive = roomForQuickActions && onQuickArchive != null && (summary.active || quickArchiving)
        if (showUnpin || showArchive) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (showUnpin) {
                    SessionQuickAction(
                        icon = HapiIcons.PinOff,
                        contentDescription = stringResource(R.string.sessions_action_unpin),
                        tag = "session-quick-unpin-${row.id}",
                        onClick = onQuickUnpin,
                    )
                }
                if (showArchive) {
                    SessionQuickAction(
                        icon = HapiIcons.Archive,
                        contentDescription = stringResource(R.string.sessions_action_archive),
                        tag = "session-quick-archive-${row.id}",
                        onClick = onQuickArchive,
                        pending = quickArchiving,
                    )
                }
            }
        }
    }
    }
    }
}

/**
 * How much room a row needs before its two 48dp row-end buttons are drawn: a
 * narrow row (a 320dp window, with marks and a pending count) would spend the
 * title's whole width on them.
 */
private val QUICK_ACTION_MIN_ROW_WIDTH = 340.dp

/**
 * One of a row's trailing actions (web `.session-row-quick-action`'s buttons,
 * `session.action.unpin` / `session.action.archive`): a 48dp target at the
 * row's end — the smallest a thumb is asked to hit — with the 16px glyph the
 * web draws, at 60% of the foreground, and a spinner where the write is on its
 * way. It sits inside the row's tap area and takes the tap before the row
 * does, so pressing it never opens the conversation.
 */
@Composable
private fun SessionQuickAction(
    icon: ImageVector,
    contentDescription: String,
    tag: String,
    onClick: () -> Unit,
    pending: Boolean = false,
) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(48.dp)
            .testTag(tag)
            .clip(RoundedCornerShape(24.dp))
            .clickable(enabled = !pending, role = Role.Button, onClick = onClick)
            .semantics { this.contentDescription = contentDescription },
    ) {
        if (pending) {
            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
        } else {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = MaterialTheme.hapiTokens.fg.copy(alpha = 0.60f),
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

/**
 * The current row's fill — web `.session-list-row:has(> .session-list-item[aria-current="page"])`
 * (`index.css`): `color-mix(in srgb, var(--app-fg) 16%, var(--app-bg))`.
 * The foreground at 16% over the canvas is the same paint: the row sits on
 * that canvas, so the alpha composites over exactly the `--app-bg` term.
 */
internal fun sessionRowSelectedBackground(tokens: HapiTokenSet): Color = tokens.fg.copy(alpha = 0.16f)

/**
 * …and its `--app-hint`, which the web lifts to `color-mix(in srgb, var(--app-fg) 75%, var(--app-bg))`
 * so the open row's quiet text (meta line, time, marks) reads as bright as
 * its neighbours' titles.
 */
internal fun sessionRowSelectedHint(tokens: HapiTokenSet): Color =
    tokens.fg.copy(alpha = 0.75f).compositeOver(tokens.bg)

/**
 * The unread dot's fill — P7c: the theme's success green, where the web (and
 * this row until 2026-12-12) paints the foreground colour.
 *
 * The web's black dot is the same ink as the title beside it, so at a glance it
 * reads as decoration, and on the dark canvas it disappears into it. Green is
 * the language the rest of the row already speaks for presence
 * ([PresenceBadge]'s working mark and waiting ring), so "the agent answered and
 * I have not read it" is the same colour everywhere. Both ends of the theme
 * carry it: `#15803D` (green-700) on the light canvas, `#4ADE80` (green-400) on
 * the dark — each the token's own value, not a mixed one, which is why the
 * light and dark themes both stay legible.
 */
internal fun sessionUnreadDotColor(tokens: HapiTokenSet): Color = tokens.badgeSuccessText

/** The agent's glyph in a 24px box (or 16px when [compact]), in the foreground color, its presence mark on the corner. */
@Composable
private fun AgentIconWithPresence(
    row: SessionRowUi,
    compact: Boolean = false,
    showPresenceBadge: Boolean = true,
) {
    val boxSize = if (compact) 16.dp else 24.dp
    Box(modifier = Modifier.size(boxSize)) {
        CompositionLocalProvider(LocalContentColor provides MaterialTheme.hapiTokens.fg) {
            AgentFlavorIcon(row.flavor, modifier = Modifier.size(boxSize))
        }
        if (showPresenceBadge) {
            // `-bottom-0.5 -right-0.5`: 2px past the glyph's bottom-right corner.
            PresenceBadge(
                row.presence,
                Modifier
                    .align(Alignment.BottomEnd)
                    .offset(x = 2.dp, y = 2.dp),
            )
        }
    }
}

/**
 * The presence mark, as the web's (`PRESENCE_BADGE_CLASS`): a 10px mark in
 * a 2px ring of the canvas. Solid in the success color — breathing — while
 * work runs; a 2px ring of that color when connected and waiting; the canvas
 * with a power mark in the hint color when stopped or archived.
 */
@Composable
internal fun PresenceBadge(presence: SessionPresence, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val working = presence.pulses
    val alpha = if (working) breathingAlpha() else 1f
    val description = stringResource(
        when (presence) {
            SessionPresence.Working -> R.string.sessions_presence_running
            SessionPresence.Background -> R.string.sessions_presence_background
            SessionPresence.Waiting -> R.string.sessions_presence_connected
            SessionPresence.Stopped -> R.string.sessions_presence_stopped
        },
    )
    Box(
        // The mark breathes whole, ring included: the web fades the element.
        modifier = modifier
            .size(10.dp)
            .graphicsLayer { if (working) this.alpha = alpha }
            // `ring-2 ring-[bg]`: a 2px halo of the canvas, outside the mark.
            .drawBehind { drawCircle(tokens.bg, radius = size.minDimension / 2 + 2.dp.toPx()) }
            .then(
                if (presence == SessionPresence.Waiting) {
                    Modifier.border(2.dp, tokens.badgeSuccessText, CircleShape)
                } else {
                    Modifier
                },
            )
            .background(if (working) tokens.badgeSuccessText else tokens.bg, CircleShape)
            .testTag("session-presence-${presence.name.lowercase()}")
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        if (presence == SessionPresence.Stopped) {
            Icon(imageVector = HapiIcons.StoppedBadge, contentDescription = null, tint = tokens.hint, modifier = Modifier.fillMaxSize())
        }
    }
}

/**
 * How strongly a row's title is written. The web has two strengths — the
 * foreground, and half of it when the session is not connected — and tells
 * unread apart by weight alone, which on Android's fonts read and unread
 * barely differed (2026-12-03, the user's call). Here there are three:
 *
 * - unread, at rest: bold in the foreground, the one strength at its fullest;
 * - read, connected: regular at [RESTING_ALPHA] — the session is running, so
 *   its name is worth reading; the step down to the unread title is carried by
 *   the weight and by [OFFLINE_ALPHA] below it, not by washing the name out;
 * - not connected: lighter still ([OFFLINE_ALPHA]), and bold at the read
 *   strength when it is unread (an unconnected session can have been left unread).
 *
 * The two ends moved apart on 2026-12-12 (the operator's call): a sleeping
 * session is a row to skip, so its grey drops another notch, while a session
 * that is up and working is a row to read, so its name comes up to nearly the
 * foreground. The gap between them is what the list is scanned by.
 */
internal data class SessionTitleLook(val fontWeight: FontWeight, val alpha: Float)

internal fun sessionTitleLook(active: Boolean, emphasizeUnread: Boolean): SessionTitleLook = when {
    emphasizeUnread && active -> SessionTitleLook(FontWeight.Bold, 1f)
    emphasizeUnread -> SessionTitleLook(FontWeight.Bold, RESTING_ALPHA)
    active -> SessionTitleLook(FontWeight.Normal, RESTING_ALPHA)
    else -> SessionTitleLook(FontWeight.Normal, OFFLINE_ALPHA)
}

/**
 * A read, connected session's title: this much of the foreground colour. The
 * web's `text-[var(--app-fg)]` is the full one; on a phone that reads as ink
 * at rest, so the row keeps a little of the canvas in it — 72% (2026-12-12,
 * was 58%) keeps the running name clearly darker than the sleeping one
 * ([OFFLINE_ALPHA]) without pretending a read row is unread.
 */
internal const val RESTING_ALPHA = 0.72f

/**
 * A session that is not connected (asleep, offline, archived): this much of
 * the foreground colour. 28% (2026-12-12, was 38% — which was the web's
 * half further dimmed) drops it one more notch, so the row recedes the way a
 * session nobody is in should.
 */
internal const val OFFLINE_ALPHA = 0.28f

/**
 * The first line of a row (web `session-row-header`): the title, then 8px
 * on its right the marks — a model error, a request, a scheduled message, a
 * task — then 8px on the cluster at the end: todos, a pending count, the
 * spinner while work runs or else the unread dot, and the time.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SessionRowHeaderLine(
    row: SessionRowUi,
    inRunningSection: Boolean,
    detailedStatus: Boolean,
    now: Long,
    showStoppedTime: Boolean,
    showPrChip: Boolean = false,
    prChipDisplay: PrChipDisplayProfile? = null,
    onOpenPending: (() -> Unit)? = null,
) {
    val summary = row.summary
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    val marks = sessionRowMarks(row, detailedStatus, inRunningSection)
    val titleLook = sessionTitleLook(summary.active, marks.emphasizeUnread)
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            text = row.title,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = titleLook.fontWeight,
            color = tokens.fg.copy(alpha = titleLook.alpha),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).testTag("session-title"),
        )
        // A model error outranks the other marks (web): it gets a dot of its own.
        if (marks.modelError) {
            Spacer(modifier = Modifier.width(8.dp))
            ModelErrorDot()
        }
        // 14px in the warning color: what asks for the operator.
        marks.requestKind?.let { kind ->
            Spacer(modifier = Modifier.width(8.dp))
            val label = stringResource(
                if (kind == RequestKind.Permission) R.string.sessions_item_permission else R.string.sessions_item_needs_input,
            )
            // P6z: the mark carries the queue behind it — which tools are waiting,
            // spelled out on a long press (and on a hover, where there is one).
            // The tool names are the hub's tokens and stay untranslated; the count
            // after them is the tooltip's own word.
            val waiting = remember(summary.pendingRequests, summary.pendingRequestKinds, summary.pendingRequestsCount, kind) {
                pendingToolTooltip(
                    requests = summary.pendingRequests,
                    kind = kind,
                    pendingRequestKinds = summary.pendingRequestKinds,
                    pendingRequestsCount = summary.pendingRequestsCount,
                )
            }
            val body = stringResource(
                if (kind == RequestKind.Permission) R.string.sessions_pending_approve else R.string.sessions_pending_reply,
            )
            val moreLabel = if (waiting.more > 0) {
                stringResource(R.string.sessions_pending_more, waiting.more)
            } else {
                null
            }
            // P7a: the mark *says* the queue. A screen reader reaches the
            // description with no gesture at all and a keyboard has no
            // long press to give — the tooltip stays for the finger.
            val description = pendingMarkDescription(label, body, waiting, moreLabel)
            // P7b: the bubble opens on focus too — a keyboard reaches the
            // queue without the long press it has no way to give.
            val pendingTooltip = rememberTooltipState()
            val badgeModifier = Modifier
                .then(if (waiting.isEmpty) Modifier else Modifier.tooltipOnFocus(pendingTooltip))
                .then(
                    if (onOpenPending != null) {
                        Modifier.clickable(role = Role.Button, onClick = onOpenPending)
                    } else {
                        Modifier
                    },
                )
                .semantics { contentDescription = description }
                .testTag("session-pending-request")
            val mark: @Composable () -> Unit = {
                Row(
                    modifier = badgeModifier,
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = if (kind == RequestKind.Permission) HapiIcons.Hand else HapiIcons.Message,
                        // The mark's own description has the word already.
                        contentDescription = null,
                        tint = tokens.badgeWarningText,
                        modifier = Modifier.size(14.dp).testTag("session-request-${kind.name.lowercase()}"),
                    )
                    // `text-[11px] font-medium leading-none`, when the mark has no tooltip to name it.
                    if (marks.pendingWord) {
                        Text(
                            text = stringResource(R.string.sessions_badge_pending),
                            style = MaterialTheme.typography.labelSmall.copy(
                                fontSize = 11.sp,
                                lineHeight = 11.sp,
                                letterSpacing = 0.sp,
                                fontWeight = FontWeight.Medium,
                            ),
                            color = tokens.badgeWarningText,
                            maxLines = 1,
                            modifier = Modifier.testTag("session-pending-word"),
                        )
                    }
                }
            }
            if (waiting.isEmpty) {
                mark()
            } else {
                TooltipBox(
                    positionProvider = TooltipDefaults.rememberPlainTooltipPositionProvider(),
                    tooltip = { PlainTooltip { PendingRequestsTooltip(waiting, kind) } },
                    state = pendingTooltip,
                ) {
                    mark()
                }
            }
        }
        // Both in the hint color, 14px, and only in the detailed status mode.
        if (marks.scheduledCount > 0) {
            Spacer(modifier = Modifier.width(8.dp))
            // One, or a count (web `session.item.scheduledMessage` / `scheduledMessages`).
            val label = stringResource(
                if (marks.scheduledCount > 1) R.string.sessions_item_scheduled_many else R.string.sessions_item_scheduled_one,
                if (marks.scheduledCount > 1) marks.scheduledCount else 0,
            )
            // P6q: the mark carries when the soonest one fires (web
            // `formatScheduledTooltipDetail`) — spoken with the count, and
            // spelled out in the long-press bubble.
            val whenLabel = marks.nextScheduledAt?.let { fireLabelOf(now, it) }
            val detail = whenLabel?.let { when_ ->
                if (marks.scheduledCount > 1) {
                    stringResource(R.string.sessions_item_scheduled_next, when_, marks.scheduledCount - 1)
                } else {
                    stringResource(R.string.sessions_item_scheduled_fires, when_)
                }
            } ?: stringResource(R.string.sessions_item_scheduled_will_fire)
            SessionMarkIcon(
                imageVector = HapiIcons.Schedule,
                description = markDescription(label, whenLabel),
                header = label,
                detail = detail,
                tint = hint,
                tag = "session-scheduled",
            )
        }
        if (marks.tasks > 0) {
            Spacer(modifier = Modifier.width(8.dp))
            val label = stringResource(
                if (marks.tasks == 1) R.string.sessions_item_tasks_one else R.string.sessions_item_tasks_many,
                if (marks.tasks == 1) 0 else marks.tasks,
            )
            // Web `formatTaskTooltipDetail`: the next run, "due now", or the
            // task waiting on the agent to take a prompt.
            val due = when (val time = taskMarkTime(marks.nextTaskRunAt, now)) {
                TaskMarkTime.DueNow -> stringResource(R.string.sessions_item_tasks_due_now)
                TaskMarkTime.Waiting -> stringResource(R.string.sessions_item_tasks_waiting)
                is TaskMarkTime.Next -> stringResource(R.string.sessions_item_tasks_next_run, fireLabelOf(now, time.atMs))
            }
            SessionMarkIcon(
                imageVector = HapiIcons.Schedule,
                description = if (marks.nextTaskRunAt == null) label else markDescription(label, due),
                header = label,
                detail = due,
                tint = hint,
                tag = "session-tasks",
            )
        }
        // What trails: `text-xs`, 8px apart, at the end of the line.
        Spacer(modifier = Modifier.width(8.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.testTag("session-row-trailing"),
        ) {
            // Todos still to do: a 12px bulb and "2/5" in the hint color.
            marks.todos?.let { todo ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    Icon(HapiIcons.Bulb, contentDescription = null, tint = hint, modifier = Modifier.size(12.dp))
                    Text(
                        text = "${todo.completed}/${todo.total}",
                        style = MaterialTheme.typography.bodySmall,
                        color = hint,
                        maxLines = 1,
                        modifier = Modifier.testTag("session-todo"),
                    )
                }
            }
            if (marks.pendingCount > 0) {
                Text(
                    text = "${stringResource(R.string.sessions_badge_pending)} ${marks.pendingCount}",
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.badgeWarningText,
                    maxLines = 1,
                    modifier = Modifier.testTag("session-pending-count"),
                )
            }
            if (showPrChip) {
                SessionPrChip(
                    refs = summary.metadata?.externalRefs,
                    profileOverrides = prChipDisplay,
                    nowMs = now,
                )
            }
            if (marks.running) {
                // One turn per two seconds, like the web's spinner: blue for
                // a row that is unread, the hint color otherwise.
                val activity = stringResource(
                    if (row.presence == SessionPresence.Working) R.string.sessions_presence_running else R.string.sessions_presence_background,
                )
                // P6f: the turn is skipped under reduced motion; the glyph
                // and its description still say the session is running.
                val angle = rememberSpinnerTurns(label = "session-activity", periodMillis = 2_000)
                Icon(
                    imageVector = HapiIcons.Loader,
                    contentDescription = activity,
                    tint = if (row.unread) HapiPalette.blue500 else hint,
                    modifier = Modifier.size(14.dp).rotate(angle).testTag("session-activity"),
                )
            } else if (marks.unreadDot) {
                // At rest, unread is an 8px dot in the theme's success green
                // ([sessionUnreadDotColor]).
                Box(Modifier.size(8.dp).background(sessionUnreadDotColor(tokens), CircleShape).testTag("session-unread"))
            }
            // A reopen in flight takes the time's place (web
            // `SessionRowSummary` `restoring`): the row itself says what is
            // being waited on, with the same turn as the running mark.
            if (row.reopening) {
                val restoring = stringResource(R.string.sessions_reopen_restoring)
                val angle = rememberSpinnerTurns(label = "session-reopening", periodMillis = 2_000)
                Icon(
                    imageVector = HapiIcons.Loader,
                    contentDescription = restoring,
                    tint = tokens.badgeSuccessText,
                    modifier = Modifier
                        .size(14.dp)
                        .rotate(angle)
                        .testTag("session-reopening"),
                )
            } else {
                // Half a pixel lower than the icons it sits between
                // (`translate-y-[0.5px]`), its digits in step.
                Text(
                    text = sessionTimeLabel(sessionListTime(summary, now, showStoppedTime)),
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    fontWeight = titleLook.fontWeight,
                    color = if (marks.emphasizeUnread) tokens.link else hint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .offset { IntOffset(0, with(density) { 0.5.dp.roundToPx() }) }

                        .testTag("session-time"),
                )
            }
        }
    }
}

/**
 * The model-error mark (web `session-model-error-halo`): an 8px amber dot,
 * with a halo of the same color that grows to twice its size and fades,
 * once a second.
 */
@Composable
private fun ModelErrorDot() {
    val amber = HapiPalette.amber500
    // P6f: the halo ping is a loop like any other — at rest it is the dot alone.
    val progress = rememberLoopFraction(label = "model-error", periodMillis = 1_000)
    val label = stringResource(R.string.sessions_item_model_error)
    Box(
        Modifier
            .size(8.dp)
            .testTag("session-model-error")
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .graphicsLayer {
                    scaleX = 1f + progress
                    scaleY = 1f + progress
                    alpha = 1f - progress
                }
                .background(amber, CircleShape),
        )
        Box(Modifier.fillMaxSize().background(amber, CircleShape))
    }
}

/** One more line of a row (`text-xs text-[hint]`, 12/16): what names where the session is. */
@Composable
private fun MetaLine(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.testTag("session-meta"),
    )
}

/**
 * The content-search hit under a row's title (web `SessionRowSummary.tsx`:
 * `line-clamp-2 text-xs text-[fg]/80`): the matched message's snippet, two
 * lines at most. A snippet the hub truncated for indexing wears the web's
 * 12px Info mark in the warning color, named for what it means — content may
 * be missing that the search never saw.
 */
@Composable
private fun ContentHitLine(hit: ContentHitUi) {
    Row(verticalAlignment = Alignment.Bottom) {
        Text(
            text = hit.snippet,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.hapiTokens.fg.copy(alpha = 0.8f),
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false).testTag("session-content-hit"),
        )
        if (hit.truncated) {
            Spacer(modifier = Modifier.width(4.dp))
            Icon(
                imageVector = HapiIcons.Info,
                contentDescription = stringResource(R.string.sessions_search_content_truncated),
                tint = MaterialTheme.hapiTokens.badgeWarningText,
                modifier = Modifier.size(12.dp).testTag("session-content-hit-truncated"),
            )
        }
    }
}

/**
 * A running attached job (web `SessionRowSummary` job line): a 6px dot, the
 * job's label, then its progress — what is left, or the percent and the
 * counts, and the elapsed wall time, never an ETA — in 11px, green; after
 * 15 minutes without a heartbeat it turns amber and says so instead of
 * passing frozen progress off as live. A 64×4 bar at the end shows an
 * honest fraction, or moves when there is none.
 */
@Composable
private fun AttachedJobLine(job: AttachedJob, now: Long, claimNow: Long?) {
    val context = LocalContext.current
    val tokens = MaterialTheme.hapiTokens
    val (mark, rest) = attachedJobStatus(
        job,
        now,
        claimNowMs = claimNow,
        left = { context.getString(R.string.sessions_job_left) },
        running = { context.getString(R.string.sessions_job_running) },
        noHeartbeat = { context.getString(R.string.sessions_job_no_heartbeat) },
        stale = { context.getString(R.string.sessions_job_stale) },
    )
    val stale = mark.isNotEmpty()
    val color = if (stale) tokens.badgeWarningText else tokens.badgeSuccessText
    // `text-[11px] leading-none`.
    val line = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp, lineHeight = 11.sp, letterSpacing = 0.sp)
    // The web's two spans: `· stale` in semibold (a stale job only), then the rest.
    val status = buildAnnotatedString {
        if (stale) {
            pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold))
            append(mark)
            pop()
        }
        append(rest)
    }
    // The dot breathes while the job is live; a stale one is still.
    val dotAlpha = if (!stale) breathingAlpha() else 1f
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.testTag("session-attached-job"),
    ) {
        Box(
            Modifier
                .size(6.dp)
                .graphicsLayer { if (!stale) alpha = dotAlpha }
                .background(color, CircleShape),
        )
        // The label gives way first (web): it starts at 32px and grows into
        // what the status leaves free; the status is cut only then.
        JobWords(
            label = {
                Text(
                    text = job.label,
                    style = line.copy(fontWeight = FontWeight.Medium),
                    color = color,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier,
                )
            },
            status = {
                Text(
                    text = status,
                    style = line,
                    color = color.copy(alpha = 0.8f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("session-attached-job-status"),
                )
            },
        )
        Spacer(Modifier.weight(1f))
        JobBar(fraction = job.fraction, color = color, modifier = Modifier.width(64.dp).height(4.dp))
    }
}

/** The label and the status of a job line, 4px apart, cut as the web cuts them. */
@Composable
private fun JobWords(label: @Composable () -> Unit, status: @Composable () -> Unit) {
    Layout(content = { label(); status() }) { (labelMeasurable, statusMeasurable), constraints ->
        val gap = 4.dp.roundToPx()
        val minLabel = 32.dp.roundToPx()
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val statusPlaceable = statusMeasurable.measure(loose.copy(maxWidth = maxOf(0, constraints.maxWidth - gap - minLabel)))
        val labelPlaceable = labelMeasurable.measure(loose.copy(maxWidth = maxOf(0, constraints.maxWidth - gap - statusPlaceable.width)))
        val width = labelPlaceable.width + gap + statusPlaceable.width
        val height = maxOf(labelPlaceable.height, statusPlaceable.height)
        layout(width, height) {
            labelPlaceable.placeRelative(0, (height - labelPlaceable.height) / 2)
            statusPlaceable.placeRelative(labelPlaceable.width + gap, (height - statusPlaceable.height) / 2)
        }
    }
}

/**
 * What the job line says after its label, as the web's two spans say it
 * (`SessionRowSummary`, over `formatAttachedJobProgress`): first the mark it
 * draws semibold — "· stale", and only for a job no one has heard from for
 * 15 minutes — then the rest: `· ` and what is left, or the percent with the
 * counts, and the elapsed wall time — never an ETA — with, for a stale job,
 * ` · ` in front of it and the missing heartbeat with its age behind.
 */
internal fun attachedJobStatus(
    job: AttachedJob,
    nowMs: Long,
    /**
     * The hub's instant, or `null` with no sample. `null` withholds the claim half of the
     * line — the "· stale" mark, the "no heartbeat …" age, the amber — and keeps the
     * elapsed time it can measure (`HubClock.hubNowMs`).
     */
    claimNowMs: Long? = nowMs,
    left: () -> String,
    running: () -> String,
    noHeartbeat: () -> String,
    stale: () -> String,
): Pair<String, String> {
    val unit = job.unit?.let { " $it" } ?: ""
    val remaining = job.remaining
    val done = job.done
    val total = job.total
    // This row's *own* silence, not the session's verdict: the meter's "no heartbeat · 5m"
    // suffix is a fact about this projection's heartbeat (web `formatAttachedJobProgress`
    // reads `isAttachedJobStale` the same way), while "busy?" and "clearable?" are the
    // row's verdict (`SessionSummary.jobState`). A fresh sibling keeps the session busy and
    // this line amber, which is exactly what the two questions differ on.
    val claimMs: Long? = claimNowMs
    val isStale = claimMs != null && job.isStale(claimMs)
    val elapsed = formatCompactElapsed(maxOf(0, nowMs - job.startedAt))
    val progress = when {
        remaining != null -> "${formatJobQuantity(remaining)}$unit ${left()} · $elapsed"
        done != null && total != null && total > 0 ->
            "${minOf(100, Math.round(done / total * 100))}% · ${formatJobQuantity(done)}/${formatJobQuantity(total)}$unit · $elapsed"
        // Nothing to count: a stale job shows how long it has been running only.
        isStale -> elapsed
        else -> "${running()} · $elapsed"
    }
    return if (isStale && claimMs != null) {
        "· ${stale()}" to " · $progress · ${noHeartbeat()} · ${formatCompactElapsed(maxOf(0, claimMs - job.heartbeatAt))}"
    } else {
        "" to "· $progress"
    }
}

/** `h-1 w-16 rounded-full bg-[border]`: filled in the line's color to the fraction there is; moving when there is none. */
@Composable
private fun JobBar(fraction: Float?, color: Color, modifier: Modifier = Modifier) {
    val track = MaterialTheme.hapiTokens.border
    if (fraction != null) {
        // `Math.round(fraction * 100)%` of the bar, as the web sizes it.
        val fill = Math.round(fraction.coerceIn(0f, 1f) * 100) / 100f
        Box(modifier.background(track, CircleShape)) {
            Box(
                Modifier
                    .fillMaxHeight()
                    .fillMaxWidth(fill)
                    .background(color, CircleShape)
                    .testTag("session-attached-job-fill"),
            )
        }
    } else {
        // The web's stripes: the color at 38%, cut by faint diagonal bands of
        // the canvas — an 8px tile whose middle third is a band, at −45° —
        // drifting its own width every five seconds.
        // P6f: the stripes hold still under reduced motion (offset 0: the
        // bands drawn where the tile starts).
        val offset = rememberLoopFraction(label = "job-stripes", periodMillis = 5_000)
        val canvas = MaterialTheme.hapiTokens.bg
        modifier.drawWithCache {
            val bar = Path().apply { addRoundRect(RoundRect(Rect(Offset.Zero, size), CornerRadius(size.height / 2))) }
            onDrawBehind {
                val tile = 8.dp.toPx()
                val shift = offset * tile
                clipPath(bar) {
                    drawRect(color.copy(alpha = 0.38f))
                    // A band between the lines x + y = c and x + y = c + a third of the tile.
                    var c = shift - tile
                    val band = tile / 3f
                    val path = Path()
                    while (c < size.width + size.height + tile) {
                        path.reset()
                        path.moveTo(c, 0f)
                        path.lineTo(c + band, 0f)
                        path.lineTo(c + band - size.height, size.height)
                        path.lineTo(c - size.height, size.height)
                        path.close()
                        drawPath(path, canvas.copy(alpha = 0.45f))
                        c += tile
                    }
                }
            }
        }
    }
}

/** `ml-2.5 mr-2 mb-1.5 mt-1 border-t border-[border]`: the line between a directory's pinned sessions and the rest. */
@Composable
private fun PinDivider() {
    HorizontalDivider(
        modifier = Modifier.padding(start = 26.dp, end = 8.dp, top = 4.dp, bottom = 6.dp),
        color = MaterialTheme.hapiTokens.border,
    )
}

/**
 * A directory's "Expand n" / "Collapse n" (web `sessions.group.expand` /
 * `collapse`): dashed buttons side by side, 6px apart — 26px tall, a 12px
 * arrow and 12px text in the hint color, together in the button's middle —
 * 10 in from the rows' left edge and 8 from their right, 4 above and 6 below.
 */
@Composable
private fun FoldButtons(collapseCount: Int, expandCount: Int, onMore: () -> Unit, onFewer: () -> Unit) {
    // 10px in from the rows' edge, which is itself 16 in: `ml-2.5 mr-2 mt-1 mb-1.5`.
    Row(
        modifier = Modifier.padding(start = 26.dp, end = 8.dp, top = 4.dp, bottom = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (collapseCount > 0) {
            FoldButton(
                onClick = onFewer,
                icon = HapiIcons.PreviewArrowUp,
                text = stringResource(R.string.sessions_group_show_fewer, collapseCount),
                tag = "session-fold-fewer",
            )
        }
        if (expandCount > 0) {
            FoldButton(
                onClick = onMore,
                icon = HapiIcons.PreviewArrowDown,
                text = stringResource(R.string.sessions_group_show_more, expandCount),
                tag = "session-fold-more",
            )
        }
    }
}

@Composable
private fun RowScope.FoldButton(onClick: () -> Unit, icon: ImageVector, text: String, tag: String) {
    val hint = MaterialTheme.hapi.hint
    // `rounded-md border border-dashed px-2 py-1 text-xs`: the border takes
    // a pixel of the box on the web, so 24px of content make a 26px button.
    Row(
        modifier = Modifier
            .weight(1f)
            .height(26.dp)
            .dashedOutline(MaterialTheme.hapiTokens.border, cornerRadius = 6.dp)
            .clip(RoundedCornerShape(6.dp))
            .clickable(onClick = onClick)
            .testTag(tag)
            .padding(horizontal = 9.dp),
        // `items-center justify-center gap-1`: the arrow and the words together, in the middle.
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        Icon(icon, contentDescription = null, tint = hint, modifier = Modifier.size(12.dp))
        Spacer(modifier = Modifier.width(4.dp))
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = hint,
            maxLines = 1,
            modifier = Modifier.testTag("$tag-text"),
        )
    }
}

/**
 * A 1px dashed outline on a box's edge, as CSS `border: 1px dashed` draws
 * it (a pixel of the box, unlike Compose's `border()`): dashes and gaps
 * three times the stroke.
 */
private fun Modifier.dashedOutline(color: Color, cornerRadius: Dp, strokeWidth: Dp = 1.dp): Modifier = drawWithCache {
    val width = strokeWidth.toPx()
    val outline = RoundedCornerShape(cornerRadius - strokeWidth / 2).createOutline(
        Size(size.width - width, size.height - width),
        layoutDirection,
        this,
    )
    val stroke = Stroke(width, pathEffect = PathEffect.dashPathEffect(floatArrayOf(3f * width, 3f * width)))
    onDrawWithContent {
        drawContent()
        translate(width / 2, width / 2) { drawOutline(outline, color = color, style = stroke) }
    }
}

// --------------------------------------------------------------- chrome --

/**
 * Only a failed list refresh (cached data on screen) is amber, with when the
 * list last updated and Retry. Transient connection states stay quiet in the
 * top bar subtitle instead (`HomeTopBar`).
 */
@Composable
private fun OfflineNotice(lastRefreshedAt: Long?, onRetry: () -> Unit) {
    // Minute ticks keep "updated … ago" honest while offline.
    val now by produceState(System.currentTimeMillis()) {
        while (true) {
            delay(60_000)
            value = System.currentTimeMillis()
        }
    }
    val attention = if (isSystemInDarkTheme()) Color(0xFFD29922) else Color(0xFF9A6700)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 4.dp)
            .background(attention.copy(alpha = 0.12f), RoundedCornerShape(12.dp))
            .padding(start = 12.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(R.drawable.ic_cloud_off), contentDescription = null, tint = attention, modifier = Modifier.size(18.dp))
        Spacer(modifier = Modifier.width(8.dp))
        Text(
            text = lastRefreshedAt?.let {
                val age = DateUtils.getRelativeTimeSpanString(it, now, DateUtils.MINUTE_IN_MILLIS).toString()
                stringResource(R.string.sessions_offline_updated, age)
            } ?: stringResource(R.string.sessions_offline_banner),
            style = MaterialTheme.typography.bodySmall,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).padding(vertical = 8.dp),
        )
        TextButton(onClick = onRetry) {
            Text(stringResource(R.string.sessions_offline_retry), fontWeight = FontWeight.SemiBold)
        }
    }
}

/**
 * Search active but nothing matched — distinct from the plain empty list. In
 * exclusion mode the words say what was excluded: "no sessions matching x"
 * would read as if the rows the query named were still there.
 */
@Composable
private fun SearchEmptyState(query: String, excluding: Boolean = false) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = stringResource(
                if (excluding) R.string.sessions_search_no_results_exclude else R.string.sessions_search_no_results,
                query,
            ),
            style = MaterialTheme.typography.titleMedium,
        )
        Spacer(modifier = Modifier.size(8.dp))
        Text(
            text = stringResource(R.string.sessions_search_no_results_hint),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/**
 * One line of the content-search states (`px-4 py-8 text-center text-sm
 * text-[hint]`, web `:3843–3853`): it is searching, or it failed. The
 * failure is a quiet line like the loading one — the web retries on the
 * next keystroke, with no button to press.
 */
@Composable
internal fun ContentSearchNotice(text: String, tag: String) {
    Box(modifier = Modifier.fillMaxWidth().testTag(tag), contentAlignment = Alignment.Center) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 32.dp),
        )
    }
}

/**
 * The scratchlist lens's status line (web `SessionList.tsx:3826–3841`): one
 * quiet centered line while the read runs, and the same line with the retry
 * the failure offers. Live for assistive technology: the lens changing what
 * the list holds is worth saying without a tap.
 */
@Composable
internal fun ScratchlistNotice(text: String, tag: String, onRetry: (() -> Unit)? = null) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 32.dp)
            .testTag(tag)
            .semantics { liveRegion = LiveRegionMode.Polite },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.hapi.hint,
            textAlign = TextAlign.Center,
        )
        if (onRetry != null) {
            TextButton(onClick = onRetry, modifier = Modifier.testTag("session-scratchlist-retry")) {
                Text(stringResource(R.string.sessions_filter_retry), fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

/**
 * The web's incomplete-index status card (`:3855–3868`): a rounded border
 * box, the Info mark, and a line that says results may be missing. Live for
 * assistive technology, as the web's `aria-live=polite` is. Which line it
 * says depends on whether any results came back at all.
 */
@Composable
internal fun ContentSearchIncompleteBanner(hasResults: Boolean) {
    val text = stringResource(
        if (hasResults) R.string.sessions_search_content_incomplete else R.string.sessions_search_content_no_results_incomplete,
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp, vertical = 4.dp)
            .border(1.dp, MaterialTheme.hapiTokens.divider, RoundedCornerShape(6.dp))
            .background(MaterialTheme.hapiTokens.subtleBg, RoundedCornerShape(6.dp))
            .padding(horizontal = 10.dp, vertical = 8.dp)
            .testTag("session-content-search-incomplete")
            .semantics { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = HapiIcons.Info,
            contentDescription = null,
            tint = MaterialTheme.hapi.hint,
            modifier = Modifier.size(14.dp).align(Alignment.Top).padding(top = 1.dp),
        )
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.hapi.hint,
        )
    }
}

/**
 * Content search active with nothing to show (web `:3870–3879`): the empty
 * state's own words, chosen by the search's own state — too short to run,
 * no messages matched, or no *indexed* messages matched because some long
 * ones were cut. Never the metadata empty state's words.
 */
@Composable
internal fun ContentSearchEmptyState(contentSearch: ContentSearchState) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        val text = when (contentSearch) {
            ContentSearchState.TooShort -> stringResource(R.string.sessions_search_content_min_query)
            is ContentSearchState.Ready -> stringResource(
                if (contentSearch.hasPotentiallyIncompleteResults) {
                    R.string.sessions_search_content_no_results_incomplete
                } else {
                    R.string.sessions_search_content_no_results
                },
            )
            // The empty branch is only reached with the search not yet
            // settled; it falls to the no-results wording.
            else -> stringResource(R.string.sessions_search_content_no_results)
        }
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.testTag("session-content-search-empty"),
        )
    }
}

/** Lens on but everything is read — distinct from the plain empty list. */
@Composable
private fun UnreadEmptyState() {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = stringResource(R.string.sessions_unread_empty_title),
            style = MaterialTheme.typography.titleMedium,
        )
        Spacer(modifier = Modifier.size(8.dp))
        Text(
            text = stringResource(R.string.sessions_unread_empty_hint),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** Lens on but nothing is active — distinct from the plain empty list. */
@Composable
private fun ActiveEmptyState() {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = stringResource(R.string.sessions_active_empty_title),
            style = MaterialTheme.typography.titleMedium,
        )
        Spacer(modifier = Modifier.size(8.dp))
        Text(
            text = stringResource(R.string.sessions_active_empty_hint),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun EmptyState(
    hasLoaded: Boolean,
    isOffline: Boolean,
    hasDateFilter: Boolean = false,
    hasFilters: Boolean = false,
    /** Web `sessions.empty.startSession`: the empty state's primary button; null hides both. */
    onNewSession: (() -> Unit)? = null,
    /** Web `sessions.empty.browse`: the outline button beside it; null hides it alone. */
    onBrowse: (() -> Unit)? = null,
) {
    // verticalScroll keeps the pull-to-refresh gesture available even though
    // there is nothing to scroll.
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // The web's empty state (SessionsEmptyState) puts its own 44px box
        // glyph above the words; only the truly-empty branch draws it, as
        // only that branch is the web's own words (`sessions.empty.*`).
        val plainEmpty = hasLoaded && !isOffline && !hasDateFilter && !hasFilters
        if (plainEmpty) {
            Icon(
                imageVector = SessionsEmptyGlyph,
                contentDescription = null,
                tint = MaterialTheme.hapi.hint,
                modifier = Modifier
                    .size(44.dp)
                    .alpha(0.6f)
                    .testTag("sessions-empty-glyph"),
            )
            Spacer(modifier = Modifier.size(12.dp))
        }
        Text(
            text = stringResource(
                when {
                    !hasLoaded && !isOffline -> R.string.sessions_empty_loading_title
                    isOffline -> R.string.sessions_empty_offline_title
                    hasDateFilter -> R.string.sessions_time_filter_empty_title
                    hasFilters -> R.string.sessions_filter_empty_title
                    else -> R.string.sessions_empty_title
                },
            ),
            style = MaterialTheme.typography.titleMedium,
        )
        Spacer(modifier = Modifier.size(8.dp))
        Text(
            text = stringResource(
                when {
                    !hasLoaded && !isOffline -> R.string.sessions_empty_loading_hint
                    isOffline -> R.string.sessions_empty_offline_hint
                    hasDateFilter -> R.string.sessions_time_filter_empty_hint
                    hasFilters -> R.string.sessions_filter_empty_hint
                    else -> R.string.sessions_empty_hint
                },
            ),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        // Web: two buttons under the words — a filled "Start a session" and an
        // outlined "Browse workspace" (`px-4 py-1.5 text-sm rounded-lg`, 8 apart).
        if (plainEmpty && onNewSession != null) {
            Spacer(modifier = Modifier.size(12.dp))
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                HapiButton(
                    label = stringResource(R.string.sessions_empty_start),
                    onClick = onNewSession,
                    size = HapiButtonSize.Small,
                    modifier = Modifier.testTag("sessions-empty-start"),
                )
                onBrowse?.let { browse ->
                    HapiButton(
                        label = stringResource(R.string.sessions_empty_browse),
                        onClick = browse,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Outline,
                        modifier = Modifier.testTag("sessions-empty-browse"),
                    )
                }
            }
        }
    }
}

// -------------------------------------------------------------- preview --

/**
 * A row for previews and specimens: the session's state given plainly —
 * connected, thinking, unread, pinned, waiting on `pending` permissions,
 * with todos — updated [updatedAt] (five minutes ago by default).
 */
internal fun previewRow(
    id: String,
    title: String,
    active: Boolean = false,
    thinking: Boolean = false,
    unread: Boolean = false,
    pinned: Boolean = false,
    pending: Int = 0,
    todo: TodoProgress? = null,
    updatedAt: Long = System.currentTimeMillis() - 300_000,
): SessionRowUi = SessionRowUi(
    summary = SessionSummary(
        id = id,
        active = active,
        thinking = thinking,
        activeAt = 0,
        updatedAt = updatedAt,
        pinned = pinned,
        metadata = SessionSummaryMetadata(
            path = "/data/github/hapi",
            flavor = "claude",
            summary = SummaryText("Porting the session list to Compose"),
        ),
        todoProgress = todo,
        pendingRequestsCount = pending,
        pendingRequestKinds = if (pending > 0) listOf("permission") else emptyList(),
        pendingRequests = if (pending > 0) {
            listOf(PendingRequest(id = "r1", kind = "permission", tool = "Bash", since = 0))
        } else {
            emptyList()
        },
    ),
    title = title,
    projectLabel = "github/hapi",
    worktreeLabel = null,
    flavor = "claude",
    unread = unread,
)

@Preview(showBackground = true)
@Composable
private fun SessionRowsPreview() {
    val now = System.currentTimeMillis()
    val working = previewRow("s2", "Session list UI", active = true, thinking = true, unread = true, todo = TodoProgress(3, 5), updatedAt = now - 180_000)
    val waiting = previewRow("s3", "Fixture sweep", active = true, pending = 2, updatedAt = now - 60_000)
    HapiTheme {
        Surface(color = MaterialTheme.hapiTokens.bg) {
            SessionRows(
                sections = listOf(
                    SessionSectionUi(SessionSectionKind.PINNED, listOf(previewRow("s1", "Pinned build fix", pinned = true, unread = true, updatedAt = now - 60_000))),
                    SessionSectionUi(
                        kind = SessionSectionKind.IN_PROGRESS,
                        rows = listOf(working, waiting),
                        buckets = listOf(
                            SessionBucketUi(RunningBucket.WORKING, listOf(working)),
                            SessionBucketUi(RunningBucket.PENDING, listOf(waiting)),
                        ),
                    ),
                    SessionSectionUi(
                        kind = SessionSectionKind.DIRECTORY,
                        rows = listOf(previewRow("s5", "Grouped open row"), previewRow("s6", "Another grouped row")),
                        title = "github/hapi",
                        key = "m1::/data/github/hapi",
                    ),
                ),
                nowMs = now,
                onOpen = { _, _ -> },
                onLongPress = { _, _ -> },
                onToggleGroup = {},
            )
        }
    }
}
