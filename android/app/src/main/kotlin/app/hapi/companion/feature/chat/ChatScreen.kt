package app.hapi.companion.feature.chat

import android.Manifest

import android.text.format.DateFormat
import android.content.pm.PackageManager
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.draganddrop.dragAndDropTarget
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding

import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme

import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import app.hapi.companion.feature.home.AuthRefreshBanner
import app.hapi.companion.feature.home.GlobalConnectionNotice
import app.hapi.companion.feature.home.OfflineBanner
import app.hapi.companion.feature.home.ReconnectingBanner
import app.hapi.companion.feature.home.connectionFailureReasonText
import app.hapi.companion.ui.components.Text
import app.hapi.data.sse.ConnectionFailure
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember

import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.widget.Toast
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draganddrop.DragAndDropEvent
import androidx.compose.ui.draganddrop.DragAndDropTarget
import androidx.compose.ui.draganddrop.toAndroidDragEvent
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import app.hapi.companion.R
import app.hapi.companion.feature.agentterminal.AgentTerminalPanel
import app.hapi.companion.feature.agentterminal.AgentTerminalViewModel
import app.hapi.companion.feature.chat.composer.DictationErrorKind
import app.hapi.companion.feature.chat.attachments.AttachmentPickerSheet
import app.hapi.companion.feature.chat.attachments.AttachmentPreparer
import app.hapi.companion.feature.chat.attachments.CameraCapture
import app.hapi.companion.feature.chat.attachments.ClipboardAttachments
import app.hapi.companion.feature.chat.attachments.ClipboardClipItem
import app.hapi.companion.feature.chat.attachments.PrepareResult
import app.hapi.companion.feature.chat.blocks.EarlierHistoryStatus
import app.hapi.companion.feature.chat.blocks.LocalEarlierHistory
import app.hapi.companion.feature.chat.composer.ChatComposer

import app.hapi.companion.feature.sessions.relativeTimeLabel
import app.hapi.companion.feature.chat.composer.StatusColors
import app.hapi.companion.feature.chat.composer.ComposerStatus
import app.hapi.companion.feature.chat.composer.ComposerInputTranslation
import app.hapi.companion.feature.chat.composer.ComposerVoiceCall
import app.hapi.companion.feature.chat.composer.DictationController
import app.hapi.companion.feature.chat.composer.DictationEvent
import app.hapi.companion.feature.chat.composer.DictationState
import app.hapi.companion.feature.chat.trace.LocalPromptDrawRecorder
import app.hapi.companion.feature.chat.trace.PromptDrawRecorder
import app.hapi.companion.feature.chat.trace.SessionOpenTraceDialog
import app.hapi.data.api.ModelCatalogApi
import app.hapi.companion.feature.chat.voice.AndroidVoiceAudioSystem
import app.hapi.companion.feature.chat.voice.VoiceAssistantController
import app.hapi.companion.feature.chat.voice.VoiceAssistantState
import app.hapi.companion.feature.chat.voice.VoiceAudioRoute
import app.hapi.companion.feature.chat.voice.VoiceStatusBar
import app.hapi.companion.feature.settings.ChatShortcutAction
import app.hapi.companion.feature.settings.ChatShortcuts
import app.hapi.companion.feature.settings.RestartSessionDialog
import app.hapi.companion.feature.settings.SingleRestartState
import app.hapi.companion.feature.settings.VoiceInputMode
import app.hapi.companion.feature.settings.restartMenuDisabledReason
import app.hapi.companion.feature.chat.composer.displayedPermissionMode
import app.hapi.protocol.catalog.ModelCatalog
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.companion.feature.chat.composer.effortStatusLabel
import app.hapi.companion.feature.chat.composer.modeStatusLabel
import app.hapi.companion.feature.chat.composer.parkDraftEligible
import app.hapi.companion.feature.chat.composer.restoreUnsentDictationText
import app.hapi.companion.feature.chat.share.ShareTurnDialog
import app.hapi.companion.ui.components.FolderGlyph
import app.hapi.companion.feature.sessions.ArchiveSessionDialog
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.feature.sessions.FuePrefs
import app.hapi.companion.feature.sessions.DeleteSessionDialog
import app.hapi.companion.feature.sessions.LinkPrDialog
import app.hapi.companion.feature.sessions.PinMode
import app.hapi.companion.feature.sessions.SessionReference
import app.hapi.companion.feature.sessions.LinkedPrMenuInfo
import app.hapi.companion.feature.sessions.LinkedPrMenuSection
import app.hapi.companion.feature.sessions.linkedPrMenuInfo
import app.hapi.companion.feature.sessions.words
import app.hapi.companion.feature.sessions.CursorReopenGateReason
import app.hapi.companion.feature.sessions.RenameSessionDialog
import app.hapi.companion.feature.sessions.SessionExportDialog
import app.hapi.companion.feature.sessions.SessionExportSupport
import app.hapi.protocol.wire.getPrimaryGithubPrRef
import app.hapi.protocol.wire.AttachedJobPrimaryState
import app.hapi.protocol.wire.jobClaim
import app.hapi.companion.ui.markdown.LocalMarkdownRenderCache
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.theme.LocalHapiTypeStyles
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiToastAction
import app.hapi.companion.ui.components.HapiToastHostState
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.ui.components.HapiToastWords

import app.hapi.companion.ui.components.AgentFlavorIcon
import app.hapi.protocol.chat.ConversationOutlineItem
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.buildMessageMetadataLabels
import app.hapi.protocol.chat.messageMetadataForBlock
import app.hapi.protocol.window.MessageWindowLogic.CONTEXT_TARGET_UNAVAILABLE_WARNING
import app.hapi.protocol.wire.SessionTaskDeleteResponse
import java.io.File

import java.util.Locale
import java.util.Date
import java.text.SimpleDateFormat
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

import kotlinx.coroutines.delay
import app.hapi.companion.ui.components.HapiActionMenu
import app.hapi.companion.ui.components.HapiActionMenuGap
import app.hapi.companion.ui.components.HapiActionMenuHeading
import app.hapi.companion.ui.components.HapiActionMenuItem
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.isTraversalGroup
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.role
import androidx.compose.ui.draw.clip
import app.hapi.companion.feature.chat.tasks.TaskMaker
import app.hapi.companion.feature.chat.tasks.TaskPickerBridge
import app.hapi.companion.feature.chat.tasks.TaskSaver


/** Pending camera capture across rotation/process death: uri + scratch path. */
private val CameraCaptureSaver = listSaver<CameraCapture?, String>(
    save = { capture ->
        if (capture == null) emptyList() else listOf(capture.uri.toString(), capture.file.absolutePath)
    },
    restore = { saved ->
        if (saved.size < 2) null else CameraCapture(Uri.parse(saved[0]), File(saved[1]))
    },
)

/**
 * UI-layer channel from the files page to the conversation it belongs to
 * (web `handleToggleOutline`: the files route navigates back to the session
 * with `?outline=true`, which opens the outline there). On a phone the
 * files page composes over this one; on a tablet beside it; either way it
 * cannot reach the conversation's nav entry from where it composes, so the
 * request rides a process-wide slot: the files page sets it before going
 * back, and the conversation that composes next — the one the page was
 * opened from, the only one that can — takes it and opens its outline.
 */
internal object OutlineOpenSignal {
    private val pending = MutableStateFlow(false)
    val requested: StateFlow<Boolean> = pending.asStateFlow()

    /** The files page asks for the conversation's outline to open when it is next seen. */
    fun request() {
        pending.value = true
    }

    /** The conversation takes the request; nothing is left for a later one. */
    fun consume() {
        pending.value = false
    }
}

/**
 * Attachable content URIs on [clip] — the one reading both file paths that
 * come from outside the composer share: a clipboard paste and a drag-and-drop
 * from another app. (Both arrive as a `ClipData`, because content-URI grants
 * travel with it; Compose's `ClipboardManager` is text-only.) Empty ⇒ not a
 * paste/drop with files, and the caller leaves the event alone.
 */
internal fun clipAttachableUris(clip: ClipData?): List<Uri> {
    if (clip == null) return emptyList()
    val items = (0 until clip.itemCount).map { ClipboardClipItem(clip.getItemAt(it).uri?.toString()) }
    return ClipboardAttachments.attachableUris(items).map(Uri::parse)
}

/**
 * One drag over the conversation (P6v). The thread and the composer are two targets — the session
 * area takes a drop anywhere above the input strip, the strip keeps its own — but they are one
 * session: one hover flag, so the overlay does not flicker as the drag crosses from one into the
 * other, and one ingest, so a drop the framework hands to both is attached once.
 *
 * A target leaving the pointer does not take the hint with it: the conversation's other area is
 * right there, and the framework reports the beacons of the two in either order, so the hint is up
 * for as long as the drag is over the conversation and goes when the drag ends or drops.
 *
 * [intake] is read at drop time (the screen's `ingestUrisFromOutside`, which asks the attachment gate
 * and says why when it refuses); [dropTaken] is what the second target of the same drag sees.
 */
internal class ChatDropSession(private val intake: (List<Uri>) -> Boolean) {
    /** Whether a drag is over the conversation, from either target. */
    var hovering by mutableStateOf(false)
        private set

    private var dropTaken = false

    fun started() {
        dropTaken = false
        hovering = true
    }

    fun entered() {
        hovering = true
    }

    /** Leaving one area while the drag goes on: the other area of the same conversation has it. */
    fun exited() = Unit

    fun ended() {
        hovering = false
        dropTaken = false
    }

    /**
     * The files of a drop. True when this screen has taken them — the first target of a drag to
     * reach here ingests them, the second one of the same drag is answered without a second copy.
     */
    fun drop(uris: List<Uri>): Boolean {
        hovering = false
        if (uris.isEmpty()) return false
        if (dropTaken) return true
        dropTaken = true
        return intake(uris)
    }
}

/**
 * The Compose side of [ChatDropSession]: one target object shared by every drop area of the screen,
 * so the same drag reaches the session once.
 */
internal fun chatDropTarget(session: ChatDropSession): DragAndDropTarget = object : DragAndDropTarget {
    override fun onStarted(event: DragAndDropEvent) = session.started()

    override fun onEntered(event: DragAndDropEvent) = session.entered()

    override fun onExited(event: DragAndDropEvent) = session.exited()

    override fun onEnded(event: DragAndDropEvent) = session.ended()

    override fun onDrop(event: DragAndDropEvent): Boolean =
        session.drop(clipAttachableUris(event.toAndroidDragEvent().clipData))
}

/** Only a drag carrying files is ours: plain text, and this app's own drags, fall through. */
internal fun isAttachmentDrag(event: DragAndDropEvent): Boolean =
    clipAttachableUris(event.toAndroidDragEvent().clipData).isNotEmpty()

/**
 * The line a drag over the composer shows: what letting go does — attach the
 * files — or, while the intake gate is closed, the same sentence a refused
 * paste gets, so the reader learns before letting go instead of after. Drawn
 * over the card (`chat-composer-drop-overlay`), never instead of it.
 */
@Composable
private fun ChatComposerDropOverlay(block: AttachmentIntakeBlock?, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.hapi
    val text = when (block) {
        null -> stringResource(R.string.chat_composer_drop_hint)
        else -> stringResource(attachmentIntakeBlockNoticeRes(block))
    }
    Surface(
        modifier = modifier.testTag("chat-composer-drop-overlay"),
        shape = RoundedCornerShape(12.dp),
        color = colors.codeBackground,
        border = BorderStroke(1.dp, if (block == null) colors.link else colors.hint),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelMedium,
            color = if (block == null) colors.link else colors.hint,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
        )
    }
}

/** Conversation destination. ChatHost owns the shared session and reader navigation. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatScreen(
    viewModel: ChatViewModel,
    media: ChatMedia,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    /**
     * Where what is said in this conversation is shown: the app's toasts (web `ToastProvider`, one strip
     * `AppToasts` draws over every page) unless the caller has its own, as tests do.
     */
    toasts: HapiToastHostState = LocalHapiToasts.current,
    /** null ⇒ mic button hidden (tests / previews without a controller). */
    dictation: DictationController? = null,
    /** null ⇒ voice assistant mode unavailable (tests / previews). */
    voiceAssistant: VoiceAssistantController? = null,
    /** Active voice mode (`ASSISTANT` vs `DICTATION`). */
    voiceInputMode: VoiceInputMode = VoiceInputMode.DICTATION,
    /** Hardware keyboard shortcuts for chat actions. */
    chatShortcuts: ChatShortcuts = ChatShortcuts.DEFAULT,
    /** Top-bar folder icon → session files browser (B-M4c). */
    onOpenFiles: () -> Unit = {},
    /** Markdown file citations → file viewer (full mode; optional line hint). */
    onOpenFile: (path: String, line: Int?) -> Unit = { _, _ -> },
    /** Markdown session citations → push that session's chat (web SessionPathAnchor parity). */
    onOpenSession: (String, ChatOpenTarget?) -> Unit = { _, _ -> },
    /**
     * Markdown links to another page of this app (web SPA path →
     * [app.hapi.protocol.markdown.HrefDecision.Navigate]): its native route,
     * pushed by the caller's nav controller. Empty leaves them inert.
     */
    onOpenSpaRoute: (String) -> Unit = {},
    /**
     * First-sighting acknowledgements (web `useFue`): the composer's badges and
     * the rename dialog's title-lock badge. Null (tests / previews without an
     * app graph) draws none of them.
     */
    fuePrefs: FuePrefs? = null,
    /** null ⇒ no scratchlist top-bar entry (tests / previews). */
    onOpenScratchlist: (() -> Unit)? = null,
    /** null ⇒ no export entry in the overflow menu (tests / previews). */
    sessionExport: SessionExportSupport? = null,
    /** null ⇒ no terminal overflow entry (tests / previews). */
    onOpenTerminal: (() -> Unit)? = null,
    /**
     * Agent PTY panel: null ⇒ no entry and no panel (tests / previews).
     * Entry additionally needs header.active + header.agentPty
     * (web `canViewAgentTerminal`); the panel re-checks and shows reasons.
     */
    agentTerminal: AgentTerminalViewModel? = null,
    transcriptList: androidx.compose.foundation.lazy.LazyListState = androidx.compose.foundation.lazy.rememberLazyListState(),
    readingState: TranscriptReadingState = rememberTranscriptReadingState(viewModel.sessionId),
    /**
     * The hub has no such session (web `sessionNotFound` → `navigate` to
     * `/sessions`, replacing): said over the conversation for a moment, then
     * this leaves it. The app's own back by default; the host pops to the list.
     */
    onSessionNotFound: () -> Unit = onBack,
    /**
     * The hub's model catalog (`/api/model-catalog`) as this page reads and
     * writes it: the hub owner's way from the session's model rows into the
     * catalog, and back into the picker without leaving the conversation (web
     * `onShowMoreModels` + `ModelCatalogDialog`). Null ⇒ no "Show more
     * models…" row (tests / previews without a hub).
     */
    modelCatalogApi: ModelCatalogApi? = null,
) {
    val state by viewModel.uiState.collectAsState()
    val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsState()
    val foreground = lifecycleState.isAtLeast(Lifecycle.State.RESUMED)
    val sessionNotFound by viewModel.sessionNotFound.collectAsState()
    val reconnecting by viewModel.reconnecting.collectAsState()
    val sessionOutage by viewModel.sessionOutageNotice.collectAsState()
    val globalConnectionNotice by viewModel.globalConnectionNotice.collectAsState()
    val isOffline = globalConnectionNotice is GlobalConnectionNotice.Offline
    // Web `loadStatus === 'failed' || loadStatus === 'retrying'`: the failure
    // notice is up for a failed load and stays up while its retry is out — the
    // skeleton is the first page's alone.
    val loadFailed = state.loadFailed || state.loadRetrying
    val historyPaging by viewModel.historyPaging.collectAsState()
    val jumpToken by viewModel.jumpToken.collectAsState()
    val jumpingLatest by viewModel.jumpingLatest.collectAsState()
    val location by viewModel.locateTarget.collectAsState()
    val destination = (location as? LocateTarget.Resolving)?.destination
    val asyncTarget = destination as? LocateTarget.Destination.AsyncQuestion
    val locationVersion = location?.version ?: 0
    val targetMessageId = location.messageAnchorId
    // The word a search jump carried, with its first hit in the located message
    // (web `searchTarget`): what the located card paints and scrolls to.
    val targetSearch = when (val resolved = location) {
        is LocateTarget.Resolving -> resolved.search
        is LocateTarget.Applied -> resolved.search
        else -> null
    }
    val locatingMessage = targetMessageId != null && location !is LocateTarget.Applied
    val composerState by viewModel.composer.collectAsState()
    val pendingSchedule by viewModel.pendingSchedule.collectAsState()
    val codexPlanActions by viewModel.codexPlanActions.collectAsState()
    val waiting by viewModel.waiting.collectAsState()
    val threadHandoff = remember(state.sessionId) { ThreadWaitingHandoff() }
    val windowKeys = rememberTranscriptWindowKeys(state)
    val threadWaiting = threadHandoff.select(waiting, state.messagesVersion, windowKeys.members)
    SideEffect { threadHandoff.commit(threadWaiting) }
    val taskList by viewModel.sessionTaskList.collectAsState()
    val taskConfig by viewModel.config.collectAsState()
    val taskHistoryBlind by viewModel.taskHistoryBlind.collectAsState()
    // The History panel's invalidation word for this session (web: the
    // `session-tasks-changed` SSE invalidates the query the panel reads
    // while it is open): its generation in the task store, which moves with
    // every change of this session's tasks.
    val taskHistoryInvalidation by remember(viewModel.sessionId) {
        viewModel.taskHistoryStale.map { it[viewModel.sessionId] }.distinctUntilChanged()
    }.collectAsState(initial = null)
    // The notice of a stop, over the top of everything (web `ToastContainer`):
    // what it says is made here, from where the stop stands.
    val stopFacts by viewModel.stopNotice.collectAsState()
    val reopenCard by viewModel.reopenCard.collectAsState()
    val reopenPending by viewModel.reopenPending.collectAsState()
    // A `GET /api/sessions/:id` is out over this session (web `useSession`'s `isFetching`).
    val inactiveChecking by viewModel.inactiveChecking.collectAsState()
    val configState by viewModel.config.collectAsState()
    // P6r toolbar items (web `ComposerButtons`' `modelValueLabel` / `effortValueLabel` / `fastModeEnabled`
    // / `voiceMicMuted`): what each pill would say where the operator placed it. Computed here so the
    // labels come off the same lists the settings sheet shows, and stay null (no pill) without them.
    val modelValueLabel = modelToolbarLabel(configState)
    val effortValueLabel = effortToolbarLabel(configState)
    val fastMode = configState.flavor == "codex" && SessionConfigSections.isFastServiceTier(configState.serviceTier)
    // Feeds the delete dialog's scratchlist count hint (web
    // `useScratchlistCount`, shared by the same store state).
    val scratchlistCount by viewModel.scratchlistCount.collectAsState()
    val cursorReopenGate by viewModel.cursorReopenGate.collectAsState()
    val cursorMigrationBanner by viewModel.cursorMigrationBanner.collectAsState()
    val modelNotes by viewModel.modelNotes.notes.collectAsState()
    val modelError by viewModel.modelErrorBanner.collectAsState()
    val goalBanner by viewModel.goalBanner.collectAsState()
    // The line a stop leaves over the composer (P6s): the prompt it took back.
    val interruptedPrompt by viewModel.interruptedPrompt.collectAsState()
    // Web `resolveCursorReopenGate` text mapping: the definitive-missing and
    // checking reasons disable the affordances; a probe error keeps them
    // enabled with the unverified hint (#1084).
    val reopenDisabledReason = when (cursorReopenGate.disabledReason) {
        CursorReopenGateReason.Missing -> stringResource(R.string.sessions_reopen_cursor_missing)
        CursorReopenGateReason.Checking -> stringResource(R.string.sessions_reopen_cursor_checking)
        null -> null
    }
    val reopenHint =
        if (cursorReopenGate.probeUnverified) stringResource(R.string.sessions_reopen_cursor_unverified) else null
    var configSheetOpen by remember { mutableStateOf(false) }
    // The in-chat catalog (web `modelCatalogDialogOpen`): open from the model rows' last row, a tick writes
    // the hub's catalog and the picker is asked for its rows again — the settings page is never pushed.
    var catalogDialogOpen by remember { mutableStateOf(false) }
    var linkPrDialogOpen by remember { mutableStateOf(false) }
    // The ⋮ menu's session-scoped actions and the dialogs behind them, in one
    // host the files page takes too (web `SessionActionMenu` +
    // `SessionHeader:719-742`; `files.tsx:554` draws the same header).
    val sessionActions = rememberSessionActionsState(viewModel.sessionId)

    var branchPoint by remember { mutableStateOf<Pair<String?, String?>?>(null) }
    // Web terminalVisible (SessionChat state): survives rotation, resets on a
    // fresh app entry like the web's per-mount useState.
    var agentTerminalVisible by rememberSaveable { mutableStateOf(false) }
    var outlineSheetOpen by remember { mutableStateOf(false) }
    // The files page's outline entry (web `?outline=true`): a request it left
    // behind opens the outline the moment this conversation composes again.
    LaunchedEffect(state.sessionId) {
        OutlineOpenSignal.requested.collect { requested ->
            if (requested) {
                OutlineOpenSignal.consume()
                outlineSheetOpen = true
            }
        }
    }
    val homeBot = viewModel.homeBot.collectAsState().value
    // An open belongs to this visible destination and its current home bot;
    // don't save a modal that could reappear when returning to the chat later.
    var openLedgerBotId by remember(viewModel, homeBot?.id) { mutableStateOf<String?>(null) }
    // Keep in-flight actions and their busy flags across closing/reopening the sheet.
    val ledgerVm = remember(viewModel, homeBot?.id) { homeBot?.let(viewModel::createBotLedgerViewModel) }
    val ledgerSheetOpen = ledgerVm != null && openLedgerBotId == ledgerVm.botId
    val botLedgerTicks by viewModel.botLedgerTicks.collectAsState()
    LaunchedEffect(ledgerVm, homeBot) { ledgerVm?.seedBot(homeBot) }
    // Web `pendingOpen`: the panel of what waits — messages sent while the agent
    // works, sends scheduled ahead — opens over the conversation from its right
    // edge. Closed every time the session is opened.
    var pendingOpen by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(locationVersion, asyncTarget, locatingMessage) {
        // Same-session ledger picks can arrive while a saved overlay hides the
        // transcript or the async-question panel that needs to take the target.
        if (asyncTarget != null || locatingMessage) {
            pendingOpen = false
            outlineSheetOpen = false
            if (locatingMessage) agentTerminalVisible = false
        }
    }
    // The panel is drawn from under the header's notices to the bottom of the
    // screen, and its tab is centred in the thread alone: all read off what is
    // laid out.
    var headerHeight by remember { mutableIntStateOf(0) }
    var noticesHeight by remember { mutableIntStateOf(0) }
    var composerStripHeight by remember { mutableIntStateOf(0) }
    var composerCardHeight by remember { mutableIntStateOf(0) }
    val density = LocalDensity.current
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    // Web: as the panel opens it takes the focus itself, so the composer lets go
    // of it — on a phone the keyboard goes with it.
    LaunchedEffect(pendingOpen) {
        if (pendingOpen) {
            focusManager.clearFocus()
            keyboardController?.hide()
        }
    }
    var messageInfoBlock by remember { mutableStateOf<VisibleChatBlock?>(null) }
    var shareTurnBlock by remember { mutableStateOf<VisibleChatBlock?>(null) }

    DisposableEffect(viewModel) {
        viewModel.setTranscriptVisible(true)
        onDispose { viewModel.setTranscriptVisible(false) }
    }

    // Web `router.tsx`: a session the hub says is not there says so where the
    // conversation would be, and the page goes back to the list — at once there;
    // here after a moment, so the sentence is read before the screen leaves
    // (web's is a frame). Nothing retries meanwhile.
    LaunchedEffect(sessionNotFound) {
        if (sessionNotFound) {
            delay(SESSION_NOT_FOUND_RETURN_DELAY_MS)
            onSessionNotFound()
        }
    }

    val context = LocalContext.current
    // It is a toast under its own name on the web (`useStopSession`), up until it is closed, and what
    // follows the stop says the next thing in its place. Its word to press leaves it up: what it does is
    // the next thing it says. A touch anywhere else on it closes it, for the rest of that stop.
    LaunchedEffect(stopFacts) {
        val facts = stopFacts
        if (facts == null) {
            toasts.dismiss(STOP_NOTICE_TOAST)
        } else {
            val words = stopNoticeFor(
                facts,
                // Retry is the same ask: the abort had its chance.
                StopNoticeActions(force = viewModel::forceStopSession, retry = viewModel::forceStopSession, send = viewModel::sendParked),
                context,
            )
            toasts.show(
                HapiToastWords(
                    title = words.title,
                    body = words.body,
                    key = STOP_NOTICE_TOAST,
                    durationMs = null,
                    action = words.action?.let { HapiToastAction(it.label, it.onClick) },
                    actionDismisses = false,
                    onClick = viewModel::dismissStopNotice,
                ),
            )
        }
    }
    // ------------------------------------------------------------ dictation & voice assistant --
    val dictationState = dictation?.state?.collectAsState()?.value ?: DictationState.Idle
    val dictationAvailable = dictation?.isAvailable?.collectAsState()?.value ?: false
    val voiceAssistantState = voiceAssistant?.state?.collectAsState()?.value ?: VoiceAssistantState.Idle
    var pendingVoiceAction by remember { mutableStateOf<String?>(null) }
    val latestSessionTitle by rememberUpdatedState(state.header.title)
    val latestSessionSubtitle by rememberUpdatedState(state.header.agentLabel)
    LaunchedEffect(dictation) {
        dictation?.refreshAvailability()
    }
    LaunchedEffect(dictation, context) {
        dictation?.events?.collect { event ->
            when (event) {
                is DictationEvent.Transcribed -> viewModel.appendDictatedText(event.text)
                // A stop-and-send's take landed: draft + transcript as one message, straight
                // to the wire as the web's `sendMsg` does (the draft left the composer at the
                // tap). A send the outbox refused before it had a row goes back into a composer
                // that stayed empty (web `recoverFailedVoiceSend`); one whose row says "Not sent"
                // keeps its retry on that row, like any send here.
                is DictationEvent.SendTranscript -> {
                    val accepted = viewModel.sendVoiceMessage(event.text)
                    if (!accepted && composerState.outboxFull) {
                        restoreUnsentDictationText(viewModel.currentComposerInput().text, event.text)
                            ?.let(viewModel::setComposerText)
                    }
                }
                DictationEvent.NoProvider -> toasts.showNotice(
                    context.getString(R.string.chat_notice_no_transcription),
                )
                is DictationEvent.Error -> {
                    // A take a stop-and-send waited on hands its draft back (web
                    // `recoverFailedVoiceSend`), into a composer that stayed empty.
                    restoreUnsentDictationText(viewModel.currentComposerInput().text, event.unsentText)
                        ?.let(viewModel::setComposerText)
                    toasts.showNotice(
                        event.detail ?: context.getString(
                            when (event.kind) {
                                DictationErrorKind.StartFailed -> R.string.chat_dictation_start_failed
                                DictationErrorKind.HubUnreachable -> R.string.chat_dictation_hub_unreachable
                                DictationErrorKind.RecordingFailed -> R.string.chat_dictation_recording_failed
                                DictationErrorKind.NoAudio -> R.string.chat_dictation_no_audio
                                DictationErrorKind.TranscriptionFailed -> R.string.chat_dictation_failed
                            },
                        ),
                    )
                }
            }
        }
    }
    // ------------------------------------------------------ voice call audio (P6d) --
    // The call owns a call-shaped route for exactly as long as the session is live:
    // MODE_IN_COMMUNICATION + loudspeaker + transient audio focus, put back afterwards.
    val voiceSessionLive = voiceAssistantState is VoiceAssistantState.Connecting ||
        voiceAssistantState is VoiceAssistantState.Connected
    val voiceAudio = rememberVoiceAudioRoute(
        live = voiceSessionLive && voiceAssistant != null,
        // A call or another app took audio back: end the session, which closes the mic.
        onFocusLost = { voiceAssistant?.stop() },
    )
    val startVoiceSession: () -> Unit = startVoice@{
        val va = voiceAssistant ?: return@startVoice
        // Web `useVoiceCall`: focus and route first, so a call already in progress never
        // gets our microphone or our model's voice over the top of it.
        if (!voiceAudio.activate()) {
            toasts.showNotice(context.getString(R.string.chat_voice_status_failed))
            return@startVoice
        }
        va.toggle(latestSessionTitle, latestSessionSubtitle)
    }
    val scope = rememberCoroutineScope()
    val micPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val action = pendingVoiceAction
        pendingVoiceAction = null
        if (granted) {
            if (action == "assistant") {
                startVoiceSession()
            } else {
                dictation?.toggle()
            }
        } else {
            scope.launch {
                toasts.showNotice(context.getString(R.string.chat_notice_mic_permission))
            }
        }
    }
    val onToggleVoiceAssistant: () -> Unit = toggleVoice@{
        val va = voiceAssistant ?: return@toggleVoice
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        when {
            voiceAssistantState !is VoiceAssistantState.Idle && voiceAssistantState !is VoiceAssistantState.Error -> va.stop()
            granted -> startVoiceSession()
            else -> {
                pendingVoiceAction = "assistant"
                micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            }
        }
    }
    // Leaving the foreground (home, lock screen, another app) ends the call and hands the
    // microphone back: no foreground service keeps it, and coming back never reopens the
    // session — the mic is the user's until they ask for it again.
    VoiceSessionStopOnBackground(
        enabled = voiceSessionLive,
        onStop = {
            voiceAssistant?.stop()
            voiceAudio.deactivate()
        },
    )
    val onDictationToggle: () -> Unit = toggle@{
        if (voiceInputMode == VoiceInputMode.ASSISTANT && voiceAssistant != null) {
            onToggleVoiceAssistant()
            return@toggle
        }
        val controller = dictation ?: return@toggle
        // Stopping never needs the permission; starting checks + requests it.
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        when {
            dictationState !is DictationState.Idle -> controller.toggle()
            granted -> controller.toggle()
            else -> {
                pendingVoiceAction = "dictation"
                micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            }
        }
    }
    // Web `handleSend`'s `stopAndSend` branch (the composer's round Send while a take
    // records): the draft as it stands is the message's first part — read it, clear the
    // composer, and end the take with that text owed to the transcript's send.
    val onDictationSend: () -> Unit = send@{
        if (voiceInputMode == VoiceInputMode.ASSISTANT && voiceAssistant != null) return@send
        val controller = dictation ?: return@send
        if (dictationState !is DictationState.Recording) return@send
        val initialText = viewModel.currentComposerInput().text
        viewModel.setComposerText("")
        controller.stopAndSend(initialText)
    }
    val slashSuggestions by viewModel.slashSuggestions.collectAsState()
    val skillSuggestions by viewModel.skillSuggestions.collectAsState()
    val mentionSuggestions by viewModel.mentionSuggestions.collectAsState()

    // --------------------------------------------------------- attachments --
    val attachmentItems by viewModel.attachments.items.collectAsState()
    var attachmentSheetOpen by remember { mutableStateOf(false) }
    val preparer = remember { AttachmentPreparer(context) }

    /** Read + policy-apply one pick, then hand it to the upload tray. */
    suspend fun ingestUri(uri: Uri) {
        when (val result = preparer.prepare(uri)) {
            is PrepareResult.Ready -> viewModel.attachments.add(result.attachment)
            is PrepareResult.TooLarge -> toasts.showNotice(
                context.getString(R.string.chat_notice_attachment_too_large, result.filename),
            )
            is PrepareResult.Unreadable -> toasts.showNotice(
                context.getString(R.string.chat_notice_attachment_unreadable, result.filename),
            )
        }
    }

    fun ingestUris(uris: List<Uri>) {
        if (uris.isEmpty()) return
        scope.launch { uris.forEach { ingestUri(it) } }
    }

    /**
     * The one gate every file that arrives from *outside* the composer's button
     * passes — a paste, a clipboard row, a drop of another app's files. The
     * attach button keeps its own rule (the composer disables it while a
     * schedule is pending); these paths never see that button, so they ask here
     * and say why when the answer is no, instead of dropping the files in
     * silence (web `handlePaste` drops them silently; the notice is Android's).
     */
    fun attachmentIntakeBlocked(): Boolean {
        val block = attachmentIntakeBlock(
            hasSchedule = pendingSchedule != null,
            isSending = composerState.isSending,
        ) ?: return false
        toasts.showNotice(context.getString(attachmentIntakeBlockNoticeRes(block)))
        return true
    }

    /** Files from outside the button's tray: refused whole while the gate is closed. */
    fun ingestUrisFromOutside(uris: List<Uri>): Boolean {
        if (uris.isEmpty()) return false
        if (attachmentIntakeBlocked()) return false
        ingestUris(uris)
        return true
    }

    // One drag session for the whole conversation (P6v): the thread's area and the composer strip are
    // two targets over one [ChatDropSession], so the overlay does not flicker as a drag crosses
    // between them and a drop the framework hands to both is ingested once. The intake is read at
    // drop time through a state holder, so the closure always sees the current gate and schedule.
    val outsideIntake = rememberUpdatedState<(List<Uri>) -> Boolean> { uris -> ingestUrisFromOutside(uris) }
    val dropSession = remember { ChatDropSession { uris -> outsideIntake.value(uris) } }
    val dropTarget = remember(dropSession) { chatDropTarget(dropSession) }

    // Paste-to-attach: the framework clipboard service, because another
    // app's content-URI grants travel via ClipData and Compose's
    // ClipboardManager is text-only.
    val clipboardManager = remember { context.getSystemService(ClipboardManager::class.java) }

    // Ctrl/Cmd+V in the composer: attach clipboard files when present, else
    // report false so the default text paste runs (web handlePaste semantics).
    val pasteFromClipboard: () -> Boolean = {
        val uris = clipAttachableUris(clipboardManager.primaryClip)
        if (uris.isEmpty()) {
            false
        } else {
            // Refused by the gate still counts as "this was a file paste": the
            // text must not land in the draft behind the notice.
            ingestUrisFromOutside(uris)
            true
        }
    }

    // Clipboard row state for the "+" sheet — read when it opens (user tap,
    // satisfying the Android 10+ focused-app clipboard rule).
    var clipboardPick by remember { mutableStateOf<Pair<String?, List<Uri>>?>(null) }
    LaunchedEffect(attachmentSheetOpen) {
        if (attachmentSheetOpen) {
            clipboardPick = clipboardManager.primaryClip?.let { clip ->
                val uris = clipAttachableUris(clip)
                if (uris.isEmpty()) {
                    null
                } else {
                    val label = clip.description.label?.toString()
                        ?: if (clip.description.mimeTypeCount > 0) clip.description.getMimeType(0) else null
                    label to uris
                }
            }
        }
    }

    val photoPickerLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(),
    ) { uris -> ingestUris(uris) }
    val documentPickerLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris -> ingestUris(uris) }

    // The camera app may rotate/kill us while open — keep the scratch target.
    var pendingCapture by rememberSaveable(stateSaver = CameraCaptureSaver) {
        mutableStateOf<CameraCapture?>(null)
    }
    val takePictureLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.TakePicture(),
    ) { success ->
        val capture = pendingCapture
        pendingCapture = null
        if (capture == null) return@rememberLauncherForActivityResult
        if (!success) {
            capture.discard()
            return@rememberLauncherForActivityResult
        }
        scope.launch {
            ingestUri(capture.uri)
            capture.discard()
        }
    }

    fun launchCamera() {
        val capture = preparer.newCameraCapture()
        pendingCapture = capture
        takePictureLauncher.launch(capture.uri)
    }

    val cameraPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            launchCamera()
        } else {
            scope.launch {
                toasts.showNotice(context.getString(R.string.chat_notice_camera_permission))
            }
        }
    }
    val onTakePhoto: () -> Unit = {
        // The manifest declares CAMERA (QR pairing), which makes the runtime
        // grant mandatory for ACTION_IMAGE_CAPTURE too.
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        if (granted) launchCamera() else cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
    }

    val showSessionSummaryInChat by viewModel.showSessionSummaryInChat.collectAsState()
    val interactions = remember(state.flavor, state.permissionOverrides, codexPlanActions, state.historyGate, showSessionSummaryInChat, viewModel) {
        ChatInteractions(
            flavor = state.flavor,
            permissionOverrides = state.permissionOverrides,
            resolvePermission = viewModel::resolvePermission,
            retryFailedMessage = viewModel::retryFailedMessage,
            codexPlanActions = codexPlanActions,
            implementCodexPlan = viewModel::implementCodexPlan,
            continueCodexPlan = viewModel::continueCodexPlan,
            historyGate = state.historyGate,
            requestForkCurrent = viewModel::requestForkCurrent,
            requestForkAtMessage = viewModel::requestForkAtMessage,
            requestRewind = viewModel::requestRewind,
            dropFailedMessage = viewModel::dropFailedMessage,
            editFailedMessage = viewModel::editFailedMessage,
            sendFailures = viewModel.sendFailures,
            sendResumeFailures = viewModel.sendResumeFailures,
            sendAwaitingCancel = viewModel.sendAwaitingCancel,
            ensureFullMessage = viewModel::ensureFullMessageForBlock,
            showSessionSummaryInChat = showSessionSummaryInChat,
            attachmentPreviewBytes = viewModel::attachmentPreviewBytes,
        )
    }

    /**
     * Reveal an outline entry's message in the transcript. Detaching from
     * the tail comes first — the follow-tail correction would otherwise
     * snap the list straight back to the newest message. The list keeps a
     * fixed header row at index 0, hence the +1; each outline entry targets
     * a block id the transcript rows are keyed by, so the lookup cannot
     * drift between the panel and the list.
     */
    val onOutlineSelect: (ConversationOutlineItem) -> Unit = { item ->
        outlineSheetOpen = false
        readingState.followsTail = false
        val rowIndex = state.blocks.indexOfFirst { it.stableId == item.targetBlockId }
        if (rowIndex >= 0) {
            scope.launch { transcriptList.scrollToItem(rowIndex + 1) }
        }
    }

    BoxWithConstraints(modifier.fillMaxSize()) {
    // P6s: from 600dp the conversation header draws its whole metadata row.
    val wideHeader = maxWidth >= HEADER_WIDE_MIN_DP.dp
    val ledgerWidth = botLedgerDockWidth(maxWidth, ledgerSheetOpen)
    Box(Modifier.fillMaxSize().padding(end = ledgerWidth)) {
    Scaffold(
        modifier = Modifier
            .fillMaxSize()
            // The whole session area takes a file drop (P6v): the thread above the composer, the
            // notices, and the strip itself — one target for the page, one for the strip below.
            .dragAndDropTarget(
                shouldStartDragAndDrop = { event -> isAttachmentDrag(event) },
                target = dropTarget,
            )
            .onPreviewKeyEvent { event ->
                val chord = ChatShortcuts.shortcutFromComposeKeyEvent(event) ?: return@onPreviewKeyEvent false
                val action = chatShortcuts.matchingAction(chord) ?: return@onPreviewKeyEvent false
                when (action) {
                    ChatShortcutAction.SEND -> {
                        viewModel.sendMessage()
                        true
                    }
                    ChatShortcutAction.PERMISSION -> {
                        val modes = PermissionModes.forFlavor(configState.flavor)
                        if (modes.isNotEmpty()) {
                            val current = displayedPermissionMode(configState.permissionMode, configState.flavor)
                                ?: modes.first()
                            val idx = modes.indexOf(current).coerceAtLeast(0)
                            viewModel.setPermissionMode(modes[(idx + 1) % modes.size])
                        }
                        true
                    }
                    ChatShortcutAction.PLAN_MODE -> {
                        if (PermissionModes.isAllowedForFlavor(PermissionMode.Plan, configState.flavor)) {
                            val current = displayedPermissionMode(configState.permissionMode, configState.flavor)
                            val next = if (current == PermissionMode.Plan) PermissionMode.Default else PermissionMode.Plan
                            viewModel.setPermissionMode(next)
                        }
                        true
                    }
                    ChatShortcutAction.MODEL -> {
                        configSheetOpen = true
                        true
                    }
                    ChatShortcutAction.EFFORT -> {
                        applyEffortShortcut(configState, SessionConfigSections.EffortStep.CYCLE, viewModel::setEffort)
                        true
                    }
                    ChatShortcutAction.EFFORT_DECREASE -> {
                        applyEffortShortcut(configState, SessionConfigSections.EffortStep.DECREASE, viewModel::setEffort)
                        true
                    }
                    ChatShortcutAction.EFFORT_INCREASE -> {
                        applyEffortShortcut(configState, SessionConfigSections.EffortStep.INCREASE, viewModel::setEffort)
                        true
                    }
                    ChatShortcutAction.DICTATION -> {
                        onDictationToggle()
                        true
                    }
                    ChatShortcutAction.SCRATCHLIST -> {
                        viewModel.setScratchlistMode(!viewModel.composerScratchlistMode.value)
                        true
                    }
                }
            },
        topBar = {
            ChatHeader(
                header = state.header,
                wide = wideHeader,
                reconnecting = reconnecting && !isOffline,
                isOffline = isOffline,
                disconnectFailure = sessionOutage?.failure,
                onBack = onBack,
                onRetry = viewModel::retry,
                modifier = Modifier.onSizeChanged { headerHeight = it.height }.padding(end = HeaderActionsEnd),
            ) {
                // Two icons max (device feedback: four icons squeezed the
                // title out). The web's own first header button: the session's
                // files — and only for a session that has a workspace to browse
                // (web `SessionChat.tsx:2679` passes `onToggleFiles` only when
                // `metadata.path` is there). Its gear lives in the composer's
                // toolbar (as on the web); destructive/session-scoped actions
                // are in the overflow menu below.
                if (state.header.hasWorkspacePath) {
                    HeaderAction(
                        icon = HapiIcons.Files,
                        contentDescription = stringResource(R.string.chat_open_files),
                        onClick = onOpenFiles,
                    )
                }
                run {
                    val inputTranslationAvailable by viewModel.inputTranslationAvailable.collectAsState()
                    // The EN chip's state and the menu row's pending share one
                    // badge (web `useSessionInputTranslation`): visible, on, and
                    // whether a toggle is on its way to the hub.
                    val translationBadge by viewModel.inputTranslationBadge.collectAsState()
                    val developerMode by viewModel.developerMode.collectAsState()
                    val hubFeatures by viewModel.hubFeatures.collectAsState()
                    val prAwarenessEnabled = hubFeatures?.githubPrAwareness?.enabled == true
                    val linkedPr = if (prAwarenessEnabled) {
                        linkedPrMenuInfo(state.header.externalRefs, hubFeatures?.prChipDisplay)
                    } else {
                        null
                    }
                    // The concise view's switch in the settings page and this menu item are one stored preference.
                    val conciseView = LocalChatSettings.current.conciseView
                    val menuState by viewModel.sessionMenuState.collectAsState()
                    val restartState by viewModel.restart.collectAsState()
                    SessionOverflowMenu(
                        active = state.header.active,
                        linkedPr = linkedPr,
                        onLinkPr = if (prAwarenessEnabled) {
                            { linkPrDialogOpen = true }
                        } else {
                            null
                        },
                        // Web terminalSupport gating: entry needs an active
                        // session AND a host that reports the capability.
                        onOpenTerminal = if (state.header.active && state.header.terminalSupported) onOpenTerminal else null,
                        // Web canViewAgentTerminal gating for the overflow toggle
                        // (the PTY panel's own entry point).
                        onToggleAgentTerminal = if (
                            agentTerminal != null && state.header.active && state.header.agentPty
                        ) {
                            { agentTerminalVisible = !agentTerminalVisible }
                        } else {
                            null
                        },
                        // The two panels open over the same conversation: opening one closes the other, as on the web.
                        onOpenOutline = {
                            pendingOpen = false
                            outlineSheetOpen = true
                        },
                        onToggleConciseView = { viewModel.setConciseView(!conciseView) },
                        conciseViewEnabled = conciseView,
                        onToggleVoiceAssistant = if (voiceAssistant != null) onToggleVoiceAssistant else null,
                        voiceAssistantActive = voiceAssistantState is VoiceAssistantState.Connecting || voiceAssistantState is VoiceAssistantState.Connected,
                        onOpenTrace = if (developerMode) {
                            { sessionActions.openTraceOpen = true }
                        } else {
                            null
                        },
                        onSyncCodex = if (state.header.canSyncCodex) viewModel::syncCodexFromDesktop else null,
                        onSyncPi = if (state.header.canSyncPi) viewModel::syncPiFromLocal else null,
                        onBranchConversation = if (state.header.machineId != null && !state.header.thinking) {
                            { branchPoint = null to null }
                        } else {
                            null
                        },
                        onRename = { sessionActions.renameOpen = true },
                        onExport = if (sessionExport != null) {
                            { sessionActions.exportOpen = true }
                        } else {
                            null
                        },
                        onReopen = viewModel::reopenSession,
                        reopenDisabledReason = reopenDisabledReason,
                        reopenHint = reopenHint,
                        // A session-level setting, like Rename. Offered when the hub has a
                        // provider, or to switch off a session that was left translating.
                        translateInputEnabled = state.header.translateInput,
                        translateTogglePending = translationBadge.pending,
                        onToggleTranslateInput = if (inputTranslationAvailable || state.header.translateInput) {
                            viewModel::toggleTranslateInput
                        } else {
                            null
                        },
                        // Web `handleCopyReference`: the reference is built from the title the
                        // header shows and this session's id, then said with the same toast the
                        // list's row uses.
                        onCopyReference = {
                            val reference = SessionReference.buildSessionReferenceText(
                                state.header.title,
                                viewModel.sessionId,
                            )
                            context.getSystemService(ClipboardManager::class.java)
                                ?.setPrimaryClip(ClipData.newPlainText("HAPI", reference))
                            Toast.makeText(context, R.string.sessions_reference_copied, Toast.LENGTH_SHORT).show()
                        },
                        sessionUnread = menuState.unread,
                        sessionManualUnread = menuState.manualUnread,
                        onMarkSessionRead = if (menuState.available) viewModel::markSessionRead else null,
                        onMarkSessionUnread = if (menuState.available) viewModel::markSessionUnread else null,
                        sessionPinned = menuState.pinned,
                        sessionGlobalPinned = menuState.globalPinned,
                        onSetPinMode = if (menuState.available) viewModel::setSessionPinMode else null,
                        // Web `SessionHeader:736`: one session onto the build its machine's runner starts now, in the
                        // session's own menu; the ask is not offered while a run of every session is going here.
                        onRestartSession = if (viewModel.restartAvailable && state.header.active) {
                            viewModel::askRestart
                        } else {
                            null
                        },
                        restartDisabledReason = restartMenuDisabledReason(restartState),
                        onMenuOpen = viewModel::probeRestartRun,
                        onArchive = if (state.header.canArchive) {
                            { sessionActions.archiveTitle = state.header.title }
                        } else null,
                        onDelete = { sessionActions.deleteTitle = state.header.title },
                    )
                }
            }
        },
        bottomBar = {
            // A panel open over the conversation takes the composer's place on a
            // phone (web: `max-sm:hidden`): the sheet then reaches the bottom.
            // Nor is there a composer for a session that is not there (web: the
            // page is the one sentence).
            if (!pendingOpen && !sessionNotFound) {
                // web: the composer strip is `px-3`.
                app.hapi.companion.ui.theme.ReadingColumn(horizontal = 12.dp) {
                    // Edge-to-edge (enforced by targetSdk 35+): the bar owns its own
                    // system insets — nav-bar padding when the keyboard is closed,
                    // IME padding when open (inset consumption prevents doubling).
                    // Read here, above the padding that spends it: how much of the window the keyboard covers.
                    val density = LocalDensity.current
                    val imeBottom = WindowInsets.ime.getBottom(density)
                    val keyboardHeight = with(density) { imeBottom.toDp() }
                    // Files dragged in from another app (a file manager, Photos, a
                    // desktop's drag that Android hands over as a `ClipData`): the
                    // same intake a clipboard paste uses, with the same gate — and
                    // an overlay saying what the drop will do while the drag is over
                    // the composer. The strip keeps its own target over the page's
                    // (P6v): both answer through the one [dropSession], so nothing is
                    // ingested twice and the hint has a single source. The composer's
                    // own attach button keeps its rule.
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .dragAndDropTarget(
                                // Only a drag that carries files is ours: text dragged
                                // inside the field, and this app's own drags, fall through
                                // to their own targets.
                                shouldStartDragAndDrop = { event -> isAttachmentDrag(event) },
                                target = dropTarget,
                            ),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .onSizeChanged { composerStripHeight = it.height }
                                .navigationBarsPadding()
                                .imePadding(),
                        ) {
                            // The questions the agent asked without waiting for them (web `AsyncQuestionsPanel`): a fold over
                            // the composer's line that opens on request; nothing at all while there are none.
                            AsyncQuestionsPanel(
                                questions = state.header.asyncQuestions,
                                enabled = state.header.active,
                                overrides = state.permissionOverrides,
                                onAction = viewModel::resolvePermission,
                                targetRequestId = asyncTarget?.requestId,
                                targetVersion = locationVersion,
                                onTargetConsumed = { viewModel.consumeLocateTarget(locationVersion) },
                            )
                            // A send that failed because the session was stopped and
                            // would not resume (the notice for a stopped session
                            // itself sits under the header, as on the web).
                            // The composer's line about a send it could not make (web `composer-send-error`): what
                            // kept the message in the page's words, and its Reopen while the hub refused the
                            // send as `session_inactive` and the session can come back.
                            val sendError = viewModel.composerSendError.collectAsState().value
                            // The EN chip's state, collected in the composer's own scope: the
                            // top bar's menu row reads the same badge through its own.
                            val translationBadge by viewModel.inputTranslationBadge.collectAsState()
                            // Where the web draws it: under the status line and 8 above the card (web `composer-send-error`).
                            // A session-inactive error keeps its Reopen action visible, disabled while the request is out.
                            // The composer can report an error even while the history can't load.
                            // One line over the composer: a send that could not be
                            // made first (it is the reader's to act on), then what a
                            // stop left (P6s).
                            val interruption = interruptedPrompt
                            val sendErrorLine: (@Composable () -> Unit)? = if (sendError != null) {
                                {
                                    ComposerSendErrorLine(
                                        error = sendError,
                                        reopenPending = reopenCard.reopenPending,
                                        onReopen = { viewModel.reopenSession(fromSendFailure = true) },
                                    )
                                }
                            } else if (interruption != null) {
                                {
                                    InterruptedPromptLine(
                                        notice = interruption,
                                        onDismiss = viewModel::dismissInterruptedPrompt,
                                    )
                                }
                            } else {
                                null
                            }
                            // The line above the composer carries the context meter,
                            // the effort and the permission mode (web `StatusBar`); the
                            // first and the last open the config sheet, which hosts
                            // the context readout and the mode switcher.
                            val permissionMode = displayedPermissionMode(configState.permissionMode, configState.flavor)
                            // A Codex session whose models could not be listed is told so here, over the composer
                            // (web `session.codexModelsLoadFailed`); of other flavors nothing is said.
                            val codexModelsError by viewModel.codexModelsError.collectAsState()
                            if (codexModelsError != null) CodexModelsErrorLine(codexModelsError.orEmpty())
                            CompositionLocalProvider(
                                LocalComposerSendError provides (sendError != null),
                            ) {
                            ChatComposer(
                                state = composerState,
                                connected = !reconnecting,
                                status = ComposerStatus(
                                    thinking = state.header.thinking,
                                    pendingRequests = state.header.pendingRequestsCount,
                                    pendingRequestKinds = state.header.pendingRequestKinds,
                                    backgroundTasks = state.header.backgroundTaskCount,
                                    restoring = reopenPending,
                                    contextUsage = state.contextUsage,
                                    contextDetails = state.contextDetails,
                                    quotaBuckets = viewModel.agentQuotaBuckets.collectAsState().value,
                                    effortLabel = effortStatusLabel(configState.flavor, configState.effort),
                                    fastMode = configState.flavor == "codex" &&
                                        SessionConfigSections.isFastServiceTier(configState.serviceTier),
                                    // Web `collaborationModeLabel` / `copilotAgentModeLabel`: the
                                    // mode the session runs in, in blue, beside its settings.
                                    modeLabel = modeStatusLabel(
                                        configState.flavor,
                                        configState.collaborationMode,
                                        configState.copilotAgentMode,
                                    ),
                                    permissionMode = permissionMode,
                                    // The word names the requests waiting on the user; a tap goes
                                    // to one of them (web `onPendingRequestClick`).
                                    pendingTargets = state.header.pendingTargets,
                                    pendingClick = if (state.header.pendingTargets.isEmpty()) {
                                        null
                                    } else {
                                        { requestId -> viewModel.openLocateTarget(ChatOpenTarget(pendingRequestId = requestId)) }
                                    },
                                    // The EN chip (web `StatusBar.inputTranslation`): the
                                    // ViewModel's badge carries what the web's hook does —
                                    // visibility (a provider, or a session already on),
                                    // the effective state, whether it came from the hub
                                    // default, and a toggle in flight (the chip waits then).
                                    inputTranslation = translationBadge.takeIf { it.visible }?.let { badge ->
                                        ComposerInputTranslation(
                                            enabled = badge.enabled,
                                            fromDefault = badge.fromDefault,
                                            pending = badge.pending,
                                            onToggle = viewModel::toggleTranslateInput,
                                        )
                                    },
                                ),
                                onContextClick = { configSheetOpen = true },
                                onPermissionClick = { configSheetOpen = true },
                                aboveCard = sendErrorLine,
                                onCardHeightChanged = { composerCardHeight = it },
                                // The toolbar's gear opens the same sheet (web `composer.settings`).
                                onOpenSettings = { configSheetOpen = true },
                                // P6r: the Web's four remaining toolbar items, placed by the operator in
                                // Settings → chat → toolbar. Each draws only where it has something to do —
                                // a model/effort label (the sheet's own rows), a fast tier this flavor has,
                                // a voice session that is connected — as the Web's slots do.
                                modelValueLabel = modelValueLabel,
                                onModelValueClick = if (modelValueLabel != null) {
                                    { configSheetOpen = true }
                                } else {
                                    null
                                },
                                effortValueLabel = effortValueLabel,
                                onEffortValueClick = if (effortValueLabel != null) {
                                    { configSheetOpen = true }
                                } else {
                                    null
                                },
                                fastModeEnabled = fastMode,
                                onFastModeToggle = if (configState.fastModeAvailable) {
                                    {
                                        viewModel.setServiceTier(
                                            if (SessionConfigSections.isFastServiceTier(configState.serviceTier)) "standard" else "fast",
                                        )
                                    }
                                } else {
                                    null
                                },
                                voiceMicMuted = (voiceAssistantState as? VoiceAssistantState.Connected)?.muted,
                                onVoiceMicToggle = if (voiceAssistantState is VoiceAssistantState.Connected) {
                                    voiceAssistant?.let { controller -> { controller.toggleMute() } }
                                } else {
                                    null
                                },
                                // The call's own face on the primary block (P7a, web
                                // `UnifiedButton`'s `voiceStatus`): a connecting call spins,
                                // a connected one is the Stop that ends it, and both tap into
                                // the same toggle the header's row and the toolbar's mic run.
                                voiceCall = when (voiceAssistantState) {
                                    is VoiceAssistantState.Connecting -> ComposerVoiceCall.Connecting
                                    is VoiceAssistantState.Connected -> ComposerVoiceCall.Connected
                                    else -> null
                                },
                                onVoiceCallToggle = if (voiceAssistant != null) onToggleVoiceAssistant else null,
                                onTextChange = viewModel::onComposerInputChange,
                                currentInput = viewModel::currentComposerInput,
                                onSend = { viewModel.sendMessage() },
                                onSendSteer = { viewModel.sendMessage(steer = true) },
                                onAbort = viewModel::abortSession,
                                attachments = attachmentItems,
                                onAddAttachment = { attachmentSheetOpen = true },
                                onAttachmentRetry = viewModel.attachments::retry,
                                onAttachmentRemove = viewModel.attachments::remove,
                                onAttachmentMove = viewModel.attachments::move,
                                onPasteFromClipboard = pasteFromClipboard,
                                slashSuggestions = slashSuggestions,
                                onSlashCommandSelected = viewModel::selectSlashCommand,
                                skillSuggestions = skillSuggestions,
                                onSkillSelected = viewModel::selectSkill,
                                mentionSuggestions = mentionSuggestions,
                                onMentionSelected = viewModel::selectMentionSuggestion,
                                onMentionAction = viewModel::toggleMentionInactiveCollapsed,
                                pendingSchedule = pendingSchedule,
                                onScheduleSelected = viewModel::setPendingSchedule,
                                onClearSchedule = { viewModel.setPendingSchedule(null) },
                                keyboardHeight = keyboardHeight,
                                // The clock panel's task modes where the hub has the routes (web: no bridge on a hub that answers 404).
                                tasks = if (taskList?.unsupported == true) null else TaskPickerBridge(
                                    composerText = { composerState.text },
                                    permissionMode = { taskConfig.permissionMode },
                                    modeLabel = { taskConfig.permissionModes.firstOrNull { it.wireId == taskConfig.permissionMode }?.label },
                                    make = TaskMaker { request, text, onDone -> viewModel.createTask(request, text, onDone) },
                                    history = if (viewModel.sessionId in taskHistoryBlind) null else viewModel.taskHistorySource(),
                                    // Web: a `session-tasks-changed` invalidates the open History's
                                    // query, so the runs are asked for again while it shows.
                                    historyInvalidation = taskHistoryInvalidation,
                                ),
                                dictation = if (dictationAvailable || (voiceInputMode == VoiceInputMode.ASSISTANT && voiceAssistant != null)) {
                                    dictationState
                                } else {
                                    null
                                },
                                onDictationToggle = onDictationToggle,
                                onDictationCancel = { dictation?.cancel() },
                                onDictationSend = onDictationSend,
                                onOpenFiles = onOpenFiles,
                                // Web `showTerminalButton` + the screen's own gate
                                // (`canViewAgentTerminal`'s sibling): an active session on a
                                // host that reports the capability. Both composer
                                // presentations (the card and the full-page editor) read
                                // this one toolbar.
                                onOpenTerminal = if (state.header.active && state.header.terminalSupported) {
                                    onOpenTerminal
                                } else {
                                    null
                                },
                                onOpenScratchlist = if (viewModel.scratchlistEnabled) onOpenScratchlist else null,
                                onParkDraft = if (
                                    parkDraftEligible(viewModel.scratchlistEnabled, composerState.text)
                                ) {
                                    viewModel::parkComposerDraft
                                } else {
                                    null
                                },
                                scratchlistCount = scratchlistCount,
                                onToggleScratchlist = if (viewModel.scratchlistEnabled) {
                                    { viewModel.setScratchlistMode(!composerState.routesToScratchlist) }
                                } else {
                                    null
                                },
                                fuePrefs = fuePrefs,
                            )
                            }
                        }
                    // What a drag over the composer will do, said in one line:
                    // the drop hint, or the same sentence a refused paste gets.
                    if (dropSession.hovering) {
                        ChatComposerDropOverlay(
                            block = attachmentIntakeBlock(
                                hasSchedule = pendingSchedule != null,
                                isSending = composerState.isSending,
                            ),
                            modifier = Modifier.align(Alignment.Center),
                        )
                    }
                    }
                }
            }
        },
    ) { padding ->
        CompositionLocalProvider(
            LocalMarkdownRenderCache provides viewModel.markdownCache,
            LocalChatMedia provides media,
            // Web `useHappyChatStatus()` as an opened tool group reads it: the
            // group whose activity starts below the loaded window asks for the
            // page before it, and its tail says whether that page is on its way.
            LocalEarlierHistory provides EarlierHistoryStatus(
                canLoadEarlier = state.hasMore && !state.isSyncingTail,
                loadingEarlier = state.isLoadingOlder,
                onLoadEarlier = viewModel::loadOlder,
            ),
            LocalMarkdownLinkHandler provides rememberChatLinkHandler(
                onOpenFile = onOpenFile,
                onOpenSession = { onOpenSession(it, null) },
                onOpenSpaRoute = onOpenSpaRoute,
            ),
            LocalChatInteractions provides interactions,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(padding),
            ) {
                // The header's notices, between the header and the thread as on
                // the web (`SessionChat.tsx`), where its pending panel starts too.
                // A session that is not there has none of them: its one sentence
                // stands in place of the conversation.
                if (!sessionNotFound) Column(Modifier.onSizeChanged { noticesHeight = it.height }) {
                    when (val notice = globalConnectionNotice) {
                        GlobalConnectionNotice.Offline -> OfflineBanner()
                        is GlobalConnectionNotice.Reconnecting -> if (!reconnecting) ReconnectingBanner(notice)
                        // The sign-in refresh strip speaks for the whole page
                        // here too, unless the session's own reconnect strip
                        // already has this drop (one strip per state).
                        is GlobalConnectionNotice.AuthRefresh -> if (!reconnecting) AuthRefreshBanner(notice)
                        else -> Unit
                    }
                    // Metadata-driven via SSE, visible even while the transcript is
                    // still loading (#873).
                    cursorMigrationBanner?.let { CursorMigrationBanner(state = it) }
                    voiceAssistant?.let { va ->
                        VoiceStatusBar(
                            state = voiceAssistantState,
                            onToggleMute = va::toggleMute,
                            onStop = va::stop,
                            onDismissError = va::dismissError,
                        )
                    }
                    homeBot?.let { bot ->
                        BotLedgerBar(
                            bot = bot,
                            active = ledgerSheetOpen,
                            onToggle = {
                                if (openLedgerBotId == bot.id) {
                                    openLedgerBotId = null
                                } else if (viewModel.homeBot.value?.id == bot.id && ledgerVm?.state?.value?.notFound == false) {
                                    openLedgerBotId = bot.id
                                }
                            },
                        )
                    }
                    // What the hub recorded about the model the session runs on (web `ModelFallbackNotice`):
                    // a stale plan or a fallback, each with a way to close it for that record.
                    if (modelNotes.shown) {
                        ModelNotesBanner(
                            notes = modelNotes,
                            onClosePlanStale = viewModel.modelNotes::closePlanStale,
                            onCloseFallback = viewModel.modelNotes::closeFallback,
                        )
                    }
                    // Collapsed-by-default live summary; null when the session has
                    // no goal, todos, subagents or background terminals. Keyed on the
                    // session: the fold is one reader's per conversation, and a
                    // session switch must not leave the next one open.
                    state.sessionStatus?.let { status ->
                        key(state.sessionId) { SessionStatusPanel(status = status) }
                    }
                    // The hub's record of the last model error the agent hit (web
                    // `ModelErrorBanner`, where the web puts it: under the status
                    // panel). Null while there is none to show.
                    modelError.let { banner ->
                        ModelErrorBanner(
                            banner = banner,
                            onDismiss = viewModel::acknowledgeModelError,
                            onBridge = if (banner.canBridge) viewModel::bridgeModelError else null,
                        )
                    }
                    // Roster of the session's subagent team; null while the
                    // session carries no team state.
                    state.teamRoster?.let { roster ->
                        TeamRosterPanel(roster = roster)
                    }
                    // The stopped session's notice (web `inactiveBanner`), last of
                    // the header's notices. It goes while a reopen is in flight:
                    // the status line above the composer says "restoring" instead.
                    // A session known to be stopped whose detail is being read again
                    // says it is checking the connection (web `session.inactive.checking`),
                    // and goes back to the archived/disconnected copy once the read
                    // settles, answered or not.
                    if (!state.header.active && !reopenPending && !state.isInitialLoading && !loadFailed) {
                        inactiveSessionBanner(
                            active = false,
                            archived = state.inactiveArchived,
                            canResume = state.inactiveCanResume,
                            checking = inactiveChecking,
                        )?.let { InactiveSessionBanner(it) }
                    }
                }
                // Reserve the strip above the transcript so it cannot cover the locating or retry pill.
                if (agentTerminal == null || !agentTerminalVisible) {
                    val matches by viewModel.inSessionMatches.collectAsState()
                    ChatScreenMatchNavigation(
                        matches = matches,
                        onNavigate = viewModel::navigateInSessionMatch,
                        onDismiss = viewModel::dismissInSessionMatches,
                        modifier = Modifier
                            .align(Alignment.CenterHorizontally)
                            .padding(horizontal = 12.dp, vertical = 4.dp),
                    )
                }
                // A failed history read is actionable even while the pending prompt is still visible.
                val showTerminal = agentTerminal != null && agentTerminalVisible
                if (!sessionNotFound && !showTerminal && loadFailed && threadWaiting != null) {
                    DegradedBanner(R.string.chat_outbox_history_load_failed, viewModel::retry)
                }
                val openWaitingActions = if (threadWaiting != null && threadWaiting.key == waiting.inThread?.key) {
                    { pendingOpen = true; outlineSheetOpen = false }
                } else null
                // Web `SessionChat.tsx`'s branch banner: a session created by a
                // portable branch says where it came from, above the thread, and
                // links back to the source session.
                state.header.branchSource?.let { source ->
                    BranchSourceBanner(source = source, onOpenSource = { onOpenSession(it, null) })
                }
                Box(modifier = Modifier.weight(1f)) {
                    val promptDrawRecorder = remember(state.sessionId) { PromptDrawRecorder.fromLogcatSetting() }
                    CompositionLocalProvider(LocalPromptDrawRecorder provides promptDrawRecorder) {
                        when {
                            // Web's `sessionNotFound` look: the one sentence, a spinner
                            // turning while it is read; never the failure state's Retry.
                            sessionNotFound -> SessionNotFound()
                            state.isInitialLoading && state.blocks.isEmpty() && !showTerminal -> ChatOpeningPlaceholder(
                                waiting = threadWaiting,
                                header = state.header,
                                onOpenWaitingActions = openWaitingActions,
                            )
                            loadFailed && threadWaiting == null && !showTerminal -> LoadFailed(
                                retrying = state.loadRetrying,
                                onRetry = viewModel::retry,
                            )
                            // Web parity: the visible agent terminal REPLACES the
                            // transcript (web hides the thread with display:none);
                            // the composer below stays for chat.
                            agentTerminalVisible && agentTerminal != null -> AgentTerminalPanel(
                                viewModel = agentTerminal,
                                onHide = { agentTerminalVisible = false },
                                modifier = Modifier.fillMaxSize(),
                            )
                            state.blocks.isEmpty() && !state.hasMore && threadWaiting == null && !locatingMessage -> {
                                EmptyChat()
                                // A confirmed empty conversation still has a server watermark. Neither the
                                // loading placeholder nor the pending-only preview is an empty confirmation.
                                LaunchedEffect(foreground, state.readThroughRevision, state.isSyncingTail, state.warning) {
                                    if (foreground) viewModel.markDisplayed(state.readThroughRevision, state.renderedReadState)
                                }
                            }
                            else -> ChatTranscript(
                                state = state, paging = historyPaging, jumpToken = jumpToken,
                                jumpingLatest = jumpingLatest,
                                onViewport = viewModel::readingViewportChanged,
                                onLayout = viewModel::historyLaidOut,
                                foreground = foreground, onTailDisplayed = viewModel::markDisplayed,
                                onRetryHistory = viewModel::loadOlder,
                                onJumpToLatest = viewModel::jumpToLatest,
                                onLoadNewer = viewModel::loadNewer,
                                listState = transcriptList, readingState = readingState,
                                messageAggregates = state.messageAggregates,
                                onShowMessageInfo = { messageInfoBlock = it },
                                onShareTurn = { shareTurnBlock = it },
                                // P6s: whether a row MAY be branched from is the row's
                                // own call (history gate + a message the agent took);
                                // all this decides is whether the session can branch at
                                // all (it has a machine).
                                onBranchMessage = if (state.header.machineId != null) {
                                    { localId, msgId -> branchPoint = localId to msgId }
                                } else {
                                    null
                                },
                                headerHeightPx = headerHeight,
                                waitingRow = threadWaiting,
                                targetMessageId = targetMessageId,
                                targetSearch = targetSearch,
                                targetVersion = locationVersion,
                                targetScrollPending = (destination as? LocateTarget.Destination.Message)?.blockId != null,
                                onTargetConsumed = { viewModel.consumeLocateTarget(locationVersion) },
                                onOpenWaitingActions = openWaitingActions,
                                locatingMessage = locatingMessage,
                                onFirstContentDraw = viewModel::noteFirstContentDraw,
                            )
                        }
                    }
                    val windowWarning = state.warning?.takeUnless { loadFailed || sessionNotFound || it == CONTEXT_TARGET_UNAVAILABLE_WARNING }
                    val pageLoadError = state.pageLoadError
                    when {
                        locatingMessage -> Box(Modifier.align(Alignment.TopCenter).padding(top = 8.dp)) {
                            SearchLocatingPill()
                        }
                        // Web `messages-page-load-failed`: the notice names the page that failed and its Retry
                        // re-issues that page — backward through the history pump, forward through the forward
                        // pager, the searched row through the jump's own retry — never the whole tail sync. The
                        // in-transcript history control keeps its own ask for the backward page.
                        pageLoadError != null && !loadFailed && !state.isLoadingOlder -> Box(Modifier.align(Alignment.TopCenter).padding(8.dp)) {
                            DegradedBanner(
                                pageLoadErrorLabelRes(pageLoadError.kind),
                                onRetry = { viewModel.retryPageLoad(pageLoadError) },
                            )
                        }
                        windowWarning != null -> Box(Modifier.align(Alignment.TopCenter).padding(8.dp)) {
                            DegradedBanner(localizedWindowWarningRes(windowWarning), viewModel::retry)
                        }
                        // Web `messages-load-failed`: rows are on screen, so the failure is said over them —
                        // and it stays said while its own retry is out (`state.warning` is cleared for the
                        // attempt, the card is not). Ordinary tail refreshes stay silent.
                        state.tailLoadFailed -> Box(Modifier.align(Alignment.TopCenter).padding(8.dp)) {
                            DegradedBanner(R.string.chat_load_latest_failed, viewModel::retry)
                        }
                        else -> Unit
                    }
                }
            }
        }
    }
    // Web `GoalModeBanner`: the web's toast card floating just above the composer's card for five seconds when the
    // session's goal changes (entered / exited / ended); closed by its "x". Over the composer, under the pending panel.
    goalBanner?.let { banner ->
        GoalModeBanner(
            banner = banner,
            bottom = ComposerBottomPadding + with(density) { composerCardHeight.toDp() },
            onDismiss = viewModel::dismissGoalBanner,
        )
    }
    // What waits behind the tab on the thread's right edge (web `PendingPanelHost`):
    // over the thread and the composer together, from under the header's notices.
    val queuedOperationPending by viewModel.queuedOperationPending.collectAsState()
    PendingPanelHost(
        rows = waiting.panelRows(pendingOpen),
        // The session's tasks as this chat knows them (web `useSessionTasks`); null where it has no task store.
        tasks = taskList?.let { state ->
            SessionTasksUi(
                state, viewModel::setTaskPaused, viewModel::runTaskNow, viewModel::deleteTask, viewModel::retryTaskList,
                onSave = TaskSaver { taskId, request, onDone -> viewModel.saveTask(taskId, request, onDone) },
            )
        },
        open = pendingOpen,
        onOpenChange = { open ->
            pendingOpen = open
            if (open) outlineSheetOpen = false
        },
        onSteer = viewModel::steerQueuedMessage,
        onDeliverNow = viewModel::deliverQueuedMessageNow,
        onRetry = viewModel::retryIndeterminateMessage,
        onEdit = viewModel::editQueuedMessage,
        onCancel = viewModel::cancelQueuedMessage,
        composerHeight = { composerStripHeight.toDp() },
        // Read in the layout pass, not in composition: what sits above this
        // overlay (the header, the notices — the session-status fold among them)
        // grows and shrinks, and a padding read here would recompose the whole
        // page once per frame of that animation.
        modifier = Modifier.topInset { headerHeight + noticesHeight }.fillMaxSize(),
        operationPending = queuedOperationPending,
    )
    }
    if (ledgerSheetOpen) {
        val goneMsg = stringResource(R.string.bots_ledger_bot_gone)
        BotLedgerSheet(
            viewModel = ledgerVm,
            ledgerTick = botLedgerTicks[ledgerVm.botId] ?: 0L,
            onDismiss = { if (openLedgerBotId == ledgerVm.botId) openLedgerBotId = null },
            onOpenSession = { sessionId, target ->
                // Locate in this holder rather than pushing a second copy of the chat and its draft.
                if (sessionId != viewModel.sessionId) onOpenSession(sessionId, target)
                else if (target != null) viewModel.openLocateTarget(target)
            },
            onBotGone = {
                toasts.showNotice(goneMsg)
                viewModel.onBotGone()
            },
            docked = ledgerWidth > 0.dp,
            modifier = Modifier.align(Alignment.CenterEnd).width(ledgerWidth).fillMaxHeight(),
        )
    }
    }

    if (attachmentSheetOpen) {
        AttachmentPickerSheet(
            onDismiss = { attachmentSheetOpen = false },
            onPickPhotos = {
                photoPickerLauncher.launch(
                    PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo),
                )
            },
            onTakePhoto = onTakePhoto,
            onPickFiles = { documentPickerLauncher.launch(arrayOf("*/*")) },
            clipboardLabel = clipboardPick?.first,
            // The sheet's clipboard row is a paste like any other: same gate, same notice.
            onPasteFromClipboard = { clipboardPick?.second?.let { ingestUrisFromOutside(it) } },
        )
    }
    if (configSheetOpen) {
        SessionConfigSheet(
            config = configState,
            contextUsage = state.contextUsage,
            onDismiss = { configSheetOpen = false },
            onSetPermissionMode = viewModel::setPermissionMode,
            onSetModel = viewModel::setModel,
            onSetEffort = viewModel::setEffort,
            onLoadModelOptions = viewModel::loadModelOptions,
            onSetServiceTier = viewModel::setServiceTier,
            // Terminal-controlled sessions only (web passes it unconditionally;
            // the sheet hides the button where the flag is off).
            onSwitchToRemote = viewModel::switchToRemoteMode,
            // The sheet gives way to the catalog (web closes its settings on the tap).
            onShowMoreModels = modelCatalogApi?.let {
                {
                    configSheetOpen = false
                    catalogDialogOpen = true
                }
            },
            onSetPiModel = viewModel::setPiModel,
            onSetCollaborationMode = viewModel::setCollaborationMode,
            onSetCopilotAgentMode = viewModel::setCopilotAgentMode,
        )
    }
    if (catalogDialogOpen && modelCatalogApi != null) {
        // Web `ModelCatalogDialog`: the shipping list, tickable in place. `canEdit` is the owner's right the
        // sheet's own row was gated on; without it the list reads as the hub wrote it.
        SessionCatalogDialog(
            api = modelCatalogApi,
            agent = configState.flavor,
            canEdit = configState.showMoreModels,
            onDismiss = { catalogDialogOpen = false },
            onCatalogChanged = { viewModel.loadModelOptions() },
        )
    }
    if (outlineSheetOpen) {
        OutlinePanel(
            items = state.conversationOutline,
            hasMore = state.hasMore,
            loadingMore = state.isLoadingOlder || state.isSyncingTail,
            onLoadMore = viewModel::loadOlder,
            onSelect = onOutlineSelect,
            onDismiss = { outlineSheetOpen = false },
        )
    }
    // Rename, Open trace, Archive, Delete and Export — the session-scoped dialogs
    // the ⋮ menu opens, drawn by the shared host so the files page has them too.
    SessionActionsDialogs(
        actions = sessionActions,
        viewModel = viewModel,
        sessionExport = sessionExport,
        toasts = toasts,
        fuePrefs = fuePrefs,
    )
    if (linkPrDialogOpen) {
        val primaryPr = getPrimaryGithubPrRef(state.header.externalRefs)
        LinkPrDialog(
            currentPrimaryLabel = primaryPr?.let { "${it.repo}#${it.number}" },
            onUpsert = viewModel::upsertExternalRef,
            onRemovePrimary = if (primaryPr != null) viewModel::removePrimaryExternalRef else null,
            onDismiss = { linkPrDialogOpen = false },
        )
    }
    branchPoint?.let { (localId, msgId) ->
        BranchConversationDialog(
            sourceAgent = state.header.flavor ?: "claude",
            messageLocalId = localId,
            messageId = msgId,
            loadModels = viewModel::loadBranchModels,
            onSubmit = { req ->
                viewModel.branchConversation(req)
                branchPoint = null
            },
            onDismiss = { branchPoint = null },
        )
    }
    val conversationHistory by viewModel.conversationHistory.collectAsState()
    conversationHistory.preview?.let { previewState ->
        ForkPreviewDialog(
            view = previewState.view,
            prefixMayHaveMore = conversationHistory.hasMoreMessages || previewState.view.prefixTruncated,
            stale = conversationHistory.previewStale,
            loading = conversationHistory.previewLoading,
            pending = conversationHistory.opPending,
            onCancel = viewModel::dismissHistoryDialog,
            onConfirm = viewModel::confirmHistoryAction,
            refusal = conversationHistory.refusal,
            dshHistorical = conversationHistory.dshHistorical,
        )
    }
    val previewError = conversationHistory.previewError
    if (previewError != null && conversationHistory.preview == null) {
        ForkPreviewErrorDialog(
            error = previewError,
            loading = conversationHistory.previewLoading,
            onRetry = viewModel::retryForkPreview,
            onDismiss = viewModel::dismissHistoryDialog,
        )
    }
    conversationHistory.dialog?.let { action ->
        HistoryActionConfirmDialog(
            action = action,
            pending = conversationHistory.opPending,
            onConfirm = viewModel::confirmHistoryAction,
            onDismiss = viewModel::dismissHistoryDialog,
            refusal = conversationHistory.refusal,
        )
    }
    if (conversationHistory.rewindFallbackLocalId != null) {
        RewindFallbackDialog(
            pending = conversationHistory.opPending,
            onConfirm = viewModel::confirmRewindFallback,
            onDismiss = viewModel::dismissRewindFallback,
            refusal = conversationHistory.refusal,
        )
    }
    messageInfoBlock?.let { infoBlock ->
        // The popup says its labels in the reader's language (web writes them
        // in English; the app localizes them in four).
        val metadataLabels = rememberMessageMetadataLabels()
        val labels = remember(infoBlock, state.messageAggregates, metadataLabels) {
            messageMetadataForBlock(infoBlock, state.messageAggregates)
                ?.let { buildMessageMetadataLabels(it, metadataLabels) }
                .orEmpty()
        }
        if (labels.isNotEmpty()) {
            MessageMetadataDialog(
                labels = labels,
                onDismiss = { messageInfoBlock = null },
            )
        }
    }
    shareTurnBlock?.let { shareBlock ->
        ShareTurnDialog(
            target = shareBlock,
            blocks = state.blocks,
            info = state.shareTurnInfo,
            onDismiss = { shareTurnBlock = null },
        )
    }
}

/**
 * The session-scoped actions of the ⋮ menu and the dialogs behind them — Rename,
 * Open trace (developer mode), Export, Archive, Reopen and Delete — in one host
 * (web `SessionActionMenu` plus `SessionHeader:719-742`'s own dialogs). The
 * conversation's header and the files page both use it: the web draws the same
 * `SessionHeader` on `/sessions/:id/files` (`files.tsx:554`), so the page's menu
 * is the session's menu, not a copy of it.
 */
@Stable
internal class SessionActionsState {
    /** The rename dialog is up (web `renameOpen`). */
    var renameOpen by mutableStateOf(false)

    /** The export dialog is up (web `exportOpen`). */
    var exportOpen by mutableStateOf(false)

    /** The open-trace dialog is up (web `openTraceOpen`). */
    var openTraceOpen by mutableStateOf(false)

    /** The title the Archive dialog is about; null while it is closed (web `archiveOpen`). */
    var archiveTitle by mutableStateOf<String?>(null)

    /** The title the Delete dialog is about; null while it is closed (web `deleteOpen`). */
    var deleteTitle by mutableStateOf<String?>(null)
}

/**
 * The host's state, kept per session: the store may update the row while a
 * dialog waits on its request, so the dialog outlives the title it was opened
 * from — but a different session starts from none of it.
 */
@Composable
internal fun rememberSessionActionsState(sessionId: String? = null): SessionActionsState =
    remember(sessionId) { SessionActionsState() }

/**
 * The dialogs behind the ⋮ menu (web `SessionHeader:719-742`): Rename, Open
 * trace, Archive, Delete and Export, opened by [actions] and reading their
 * session facts from [viewModel]. Drawn by whoever holds the host — the
 * conversation's screen, and the files page through its header's `actions` slot.
 */
@Composable
internal fun SessionActionsDialogs(
    actions: SessionActionsState,
    viewModel: ChatViewModel,
    sessionExport: SessionExportSupport?,
    toasts: HapiToastHostState = LocalHapiToasts.current,
    /** First-sighting acknowledgements (web `useFue`): the rename dialog's padlock badge. */
    fuePrefs: FuePrefs? = null,
) {
    val state by viewModel.uiState.collectAsState()
    val homeBot = viewModel.homeBot.collectAsState().value
    val scratchlistCount by viewModel.scratchlistCount.collectAsState()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    if (actions.renameOpen) {
        val titleSuggestionAvailable by viewModel.titleSuggestionAvailable.collectAsState()
        RenameSessionDialog(
            initialName = state.header.name ?: state.header.title,
            initialTitleLocked = state.header.titleLocked,
            hasCustomName = !state.header.name.isNullOrEmpty(),
            onConfirm = { name, titleLocked -> viewModel.renameSession(name, titleLocked) },
            onLockChange = { locked -> viewModel.setSessionTitleLock(locked) },
            onDismiss = { actions.renameOpen = false },
            onSuggestTitle = if (titleSuggestionAvailable) {
                { viewModel.suggestSessionTitle() }
            } else {
                null
            },
            onConfirmGenerated = { text, titleLocked -> viewModel.updateSessionSummary(text, titleLocked) },
            fuePrefs = fuePrefs,
        )
    }
    if (actions.openTraceOpen) {
        val trace by viewModel.openTrace.collectAsState()
        SessionOpenTraceDialog(
            trace = trace,
            onDismiss = { actions.openTraceOpen = false },
        )
    }
    actions.archiveTitle?.let { title ->
        ArchiveSessionDialog(
            sessionTitle = title,
            active = state.header.active,
            botName = homeBot?.name,
            onConfirm = { viewModel.archiveSession(homeBot) },
            onDismiss = { actions.archiveTitle = null },
        )
    }
    actions.deleteTitle?.let { title ->
        // Web SessionHeader reads the list row, not the conversation detail, for attached jobs.
        val listRow by viewModel.listRow.collectAsState()
        val runningJob = listRow?.attachedJob
        val hasRunningAttachedJob = runningJob?.isRunning == true
        // A minute tick keeps the answer honest: a meter that stops reporting while the prompt is
        // open stops being the job the hub refuses over (and one that starts again becomes it).
        // The hub's clock, not the phone's: the row above already says "not reporting" with it.
        val jobClaimMs by produceState(viewModel.hubClaimNowMillis()) {
            while (true) {
                delay(60_000)
                value = viewModel.hubClaimNowMillis()
            }
        }
        // "Still reporting?" is the list row's own verdict (`SessionSummary.jobState`): the hub's
        // answer when it sent one (`?jobStates=true`), the shared protocol predicate otherwise —
        // never this screen's arithmetic over a heartbeat.
        val hasLiveAttachedJob = listRow?.jobClaim(jobClaimMs) == AttachedJobPrimaryState.LIVE
        // Web `isArchiving` over `sessionArchiveMutationKey(sessionId)`: the
        // prompt of a session whose archive is still on its way cannot confirm
        // the delete until that archive has an answer.
        val archiving by viewModel.archiveInFlight.collectAsState()
        DeleteSessionDialog(
            sessionTitle = title,
            scratchlistCount = scratchlistCount,
            botName = homeBot?.name,
            hasLiveAttachedJob = hasLiveAttachedJob,
            onConfirm = { viewModel.deleteSession(homeBot, clearAttachedJobs = hasRunningAttachedJob) },
            onDismiss = { actions.deleteTitle = null },
            sessionId = viewModel.sessionId,
            archiveInFlight = archiving,
        )
    }
    if (viewModel.restartAvailable) {
        // The question and the answer it got (web `SessionHeader:719-742` draws `RestartSessionDialog` beside the other
        // session dialogs): both pages that carry this header get it from here.
        val restart by viewModel.restart.collectAsState()
        RestartSessionDialog(
            state = restart,
            sessionName = state.header.name ?: state.header.title,
            onConfirm = viewModel::startRestart,
            onDismiss = viewModel::dismissRestart,
        )
    }
    if (actions.exportOpen && sessionExport != null) {
        SessionExportDialog(
            sessionId = viewModel.sessionId,
            support = sessionExport,
            onDismiss = { actions.exportOpen = false },
            onSaved = { filename ->
                scope.launch {
                    toasts.show(
                        HapiToastWords(
                            title = context.getString(R.string.chat_export_toast_title),
                            body = context.getString(R.string.chat_export_toast_body, filename),
                        ),
                    )
                }
            },
        )
    }
}

/**
 * The ⋮ button and the session-scoped rows of its menu, wired to [actions]
 * (web `SessionActionMenu`'s first, last and destructive halves): Rename,
 * Open trace in developer mode, Export when the hub supports it, Archive
 * while the CLI still owns the session, and Reopen / Delete while it is
 * stopped. The conversation adds its own rows (terminal, concise view, pins,
 * reads, translation…) in [SessionOverflowMenu] beside these; a page that has
 * no conversation state of its own — the files page — takes exactly this set,
 * as the web's files route draws the session's own header.
 */
@Composable
internal fun SessionActionsMenuButton(
    actions: SessionActionsState,
    header: ChatHeaderUi,
    sessionExport: SessionExportSupport?,
    developerMode: Boolean,
    onReopen: () -> Unit,
    reopenDisabledReason: String? = null,
    reopenHint: String? = null,
    /** Where this session's restart is (the conversation's model); the default offers no row. */
    restart: SingleRestartState = SingleRestartState(),
    /** The question's ask; null ⇒ no "Restart session" row on this page either. */
    onRestart: (() -> Unit)? = null,
    /** The menu opened: the host asks the hub whether a run of every session is going. */
    onRestartMenuOpen: (() -> Unit)? = null,
) {
    SessionOverflowMenu(
        active = header.active,
        onRename = { actions.renameOpen = true },
        onReopen = onReopen,
        onDelete = { actions.deleteTitle = header.title },
        onRestartSession = onRestart,
        restartDisabledReason = restartMenuDisabledReason(restart),
        onMenuOpen = onRestartMenuOpen,
        onArchive = if (header.canArchive) ({ actions.archiveTitle = header.title }) else null,
        onExport = if (sessionExport != null) ({ actions.exportOpen = true }) else null,
        onOpenTrace = if (developerMode) ({ actions.openTraceOpen = true }) else null,
        reopenDisabledReason = reopenDisabledReason,
        reopenHint = reopenHint,
    )
}

/**
 * Top-bar ⋮ menu — the web's action menu (`SessionActionMenu`): "More actions"
 * over 40px rows with 18px glyphs, Rename first and Delete last and red.
 * Session-scoped actions only: the terminal entries (interactive terminal /
 * agent PTY toggle) and the outline when the session offers them — the web
 * has these as header buttons — the input-translation toggle when offered,
 * Export when supported, Archive when the CLI still owns the session, and
 * Reopen / Delete only while disconnected. Reopen can carry a probe hint or
 * be disabled with a reason. The navigation quick actions (Files / Scratchlist
 * / Park) live in the composer action row.
 */
@Composable
internal fun SessionOverflowMenu(
    active: Boolean,
    linkedPr: LinkedPrMenuInfo? = null,
    onLinkPr: (() -> Unit)? = null,
    onRename: () -> Unit,
    onReopen: () -> Unit,
    onDelete: () -> Unit,
    /**
     * "Restart session" (web `SessionActionMenu:611-626`): the session's process
     * ended and the session opened again on the build its machine's runner starts
     * now. Null ⇒ no row — an inactive session, or a page with no restart routes.
     */
    onRestartSession: (() -> Unit)? = null,
    /** Why the restart row is not offered: a run of every session is going, or this session's ask is on its way. */
    restartDisabledReason: String? = null,
    /** The menu opened: a host asks the hub what it wants to know before a row can be offered (the restart gate). */
    onMenuOpen: (() -> Unit)? = null,
    /** null ⇒ session is not archivable. */
    onArchive: (() -> Unit)? = null,
    /** null ⇒ hidden (no export support / tests). */
    onExport: (() -> Unit)? = null,
    /** Cursor reopen gate reason (missing/checking) — disables the item. */
    reopenDisabledReason: String? = null,
    /** Cursor probe-unverified hint — item stays enabled with a caveat. */
    reopenHint: String? = null,
    /** null ⇒ terminal row hidden (inactive/unsupported session / tests). */
    onOpenTerminal: (() -> Unit)? = null,
    /** null ⇒ agent-terminal toggle row hidden (non-PTY/inactive session / tests). */
    onToggleAgentTerminal: (() -> Unit)? = null,
    /** null ⇒ outline row hidden (tests / previews). */
    onOpenOutline: (() -> Unit)? = null,
    /** null ⇒ no concise-view row (tests / previews). The web has it as a header button. */
    onToggleConciseView: (() -> Unit)? = null,
    conciseViewEnabled: Boolean = false,
    onToggleVoiceAssistant: (() -> Unit)? = null,
    voiceAssistantActive: Boolean = false,
    onOpenTrace: (() -> Unit)? = null,
    onSyncCodex: (() -> Unit)? = null,
    onSyncPi: (() -> Unit)? = null,
    onBranchConversation: (() -> Unit)? = null,
    /** null ⇒ hidden (hub has no translation provider and the session is off). */
    onToggleTranslateInput: (() -> Unit)? = null,
    translateInputEnabled: Boolean = false,
    /** A translate toggle is on its way to the hub: the row stands disabled meanwhile. */
    translateTogglePending: Boolean = false,
    /** null ⇒ no Copy-reference row (web `session.action.copyReference`). */
    onCopyReference: (() -> Unit)? = null,
    /**
     * The session's read state for the Read rows (web `ReadAction`): whether
     * it reads unread, and whether that is a manual mark. Both rows stay
     * hidden unless their action is given.
     */
    sessionUnread: Boolean = false,
    sessionManualUnread: Boolean = false,
    /** null ⇒ no "Mark as read" row (needs the last-seen store in scope). */
    onMarkSessionRead: (() -> Unit)? = null,
    /** null ⇒ no "Mark as unread" row (needs the last-seen store in scope). */
    onMarkSessionUnread: (() -> Unit)? = null,
    /** The session's pin state for the two pin rows (web `sessionPinned` / `sessionGlobalPinned`). */
    sessionPinned: Boolean = false,
    sessionGlobalPinned: Boolean = false,
    /** null ⇒ no pin rows (needs the session store in scope). */
    onSetPinMode: ((PinMode) -> Unit)? = null,
) {
    var open by remember { mutableStateOf(false) }
    HeaderAction(
        icon = HapiIcons.MoreVertical,
        contentDescription = stringResource(R.string.chat_session_actions),
        onClick = {
            open = true
            onMenuOpen?.invoke()
        },
    )
    HapiActionMenu(expanded = open, onDismissRequest = { open = false }) {
        if (linkedPr != null) {
            LinkedPrMenuSection(info = linkedPr, onOpen = { open = false })
        }
        HapiActionMenuHeading()
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_rename),
                icon = HapiIcons.Edit,
                onClick = {
                    open = false
                    onRename()
                },
            )
            HapiActionMenuGap()
        if (onToggleVoiceAssistant != null) {
            HapiActionMenuItem(
                text = stringResource(
                    if (voiceAssistantActive) R.string.chat_voice_assistant_stop else R.string.chat_voice_assistant_start,
                ),
                icon = app.hapi.companion.ui.components.MicGlyph,
                onClick = {
                    open = false
                    onToggleVoiceAssistant()
                },
            )
            HapiActionMenuGap()
        }
        if (onOpenTrace != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.chat_open_trace_menu),
                icon = HapiIcons.Settings,
                onClick = {
                    open = false
                    onOpenTrace()
                },
            )
            HapiActionMenuGap()
        }
        if (onSyncCodex != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.chat_sync_codex),
                icon = HapiIcons.Sync,
                onClick = {
                    open = false
                    onSyncCodex()
                },
            )
            HapiActionMenuGap()
        }
        if (onSyncPi != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.chat_sync_pi),
                icon = HapiIcons.Sync,
                onClick = {
                    open = false
                    onSyncPi()
                },
            )
            HapiActionMenuGap()
        }
        if (onBranchConversation != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.branch_menu),
                icon = HapiIcons.Fork,
                onClick = {
                    open = false
                    onBranchConversation()
                },
            )
            HapiActionMenuGap()
        }
        if (onLinkPr != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_menu_link_pr),
                icon = HapiIcons.Edit,
                onClick = {
                    open = false
                    onLinkPr()
                },
            )
            HapiActionMenuGap()
        }
        if (onCopyReference != null) {
            // Web's Copy-reference: hub-path prose + steer suffix, never a share link.
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_copy_reference),
                icon = HapiIcons.Copy,
                modifier = Modifier.testTag("chat-menu-copy-reference"),
                onClick = {
                    open = false
                    onCopyReference()
                },
            )
            HapiActionMenuGap()
        }
        if (onOpenTerminal != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.chat_open_terminal),
                icon = HapiIcons.Terminal,
                onClick = {
                    open = false
                    onOpenTerminal()
                },
            )
            HapiActionMenuGap()
        }
        if (onToggleAgentTerminal != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.agent_terminal_menu),
                icon = HapiIcons.ToolTerminal,
                onClick = {
                    open = false
                    onToggleAgentTerminal()
                },
            )
            HapiActionMenuGap()
        }
        if (onToggleConciseView != null) {
            // Titled with what a tap does, as the web's button is.
            HapiActionMenuItem(
                text = stringResource(if (conciseViewEnabled) R.string.chat_concise_view_disable else R.string.chat_concise_view_enable),
                icon = HapiIcons.ConciseView,
                onClick = {
                    open = false
                    onToggleConciseView()
                },
            )
            HapiActionMenuGap()
        }
        if (onOpenOutline != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.outline_open),
                icon = HapiIcons.Outline,
                onClick = {
                    open = false
                    onOpenOutline()
                },
            )
            HapiActionMenuGap()
        }
        // Web `ReadAction`: "Mark as read" while the session reads unread,
        // "Mark as unread" while its unread is not a manual mark — the web
        // draws the two independently, so a row with new content shows both.
        if (sessionUnread && onMarkSessionRead != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_mark_read),
                icon = HapiIcons.Check,
                modifier = Modifier.testTag("chat-menu-mark-read"),
                onClick = {
                    open = false
                    onMarkSessionRead()
                },
            )
            HapiActionMenuGap()
        }
        if (!sessionManualUnread && onMarkSessionUnread != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_mark_unread),
                icon = HapiIcons.Unread,
                modifier = Modifier.testTag("chat-menu-mark-unread"),
                onClick = {
                    open = false
                    onMarkSessionUnread()
                },
            )
            HapiActionMenuGap()
        }
        if (onToggleTranslateInput != null) {
            // The web's `menuitemcheckbox`: the glyph takes the link color while the translation is on.
            HapiActionMenuItem(
                text = stringResource(
                    if (translateInputEnabled) {
                        R.string.chat_translate_input_off
                    } else {
                        R.string.chat_translate_input_on
                    },
                ),
                icon = HapiIcons.Translate,
                enabled = !translateTogglePending,
                modifier = Modifier.testTag("chat-menu-translate"),
                onClick = {
                    open = false
                    onToggleTranslateInput()
                },
            )
            HapiActionMenuGap()
        }
        // Web's pin rows: one for the project, one for everywhere; each turns into its own "unpin".
        if (onSetPinMode != null) {
            HapiActionMenuItem(
                text = stringResource(
                    if (sessionPinned) R.string.sessions_action_unpin_project else R.string.sessions_action_pin_project,
                ),
                icon = if (sessionPinned) HapiIcons.PinFilled else HapiIcons.Pin,
                modifier = Modifier.testTag("chat-menu-pin-project"),
                onClick = {
                    open = false
                    onSetPinMode(if (sessionPinned) PinMode.None else PinMode.Project)
                },
            )
            HapiActionMenuGap()
            HapiActionMenuItem(
                text = stringResource(
                    if (sessionGlobalPinned) R.string.sessions_action_unpin_global else R.string.sessions_action_pin_global,
                ),
                icon = if (sessionGlobalPinned) HapiIcons.PinFilled else HapiIcons.Pin,
                modifier = Modifier.testTag("chat-menu-pin-global"),
                onClick = {
                    open = false
                    onSetPinMode(if (sessionGlobalPinned) PinMode.None else PinMode.Global)
                },
            )
            HapiActionMenuGap()
        }
        if (onExport != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_export),
                icon = HapiIcons.Download,
                onClick = {
                    open = false
                    onExport()
                },
            )
            HapiActionMenuGap()
        }
        // Web `SessionActionMenu:611-626`: the row sits beside Archive — where the things that happen to this session
        // are — and stands down with its reason while a run of every session is going here. The web draws it only for an
        // active session and never for one whose ask is already on its way.
        if (active && (onRestartSession != null || restartDisabledReason != null)) {
            HapiActionMenuItem(
                text = stringResource(R.string.restart_one_menu),
                icon = HapiIcons.Refresh,
                enabled = restartDisabledReason == null,
                hint = restartDisabledReason,
                modifier = Modifier.testTag("chat-menu-restart"),
                onClick = {
                    open = false
                    onRestartSession?.invoke()
                },
            )
            HapiActionMenuGap()
        }
        if (onArchive != null) {
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_archive),
                icon = HapiIcons.Archive,
                destructive = true,
                onClick = {
                    open = false
                    onArchive()
                },
            )
            if (!active) HapiActionMenuGap()
        }
        if (!active) {
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_reopen),
                icon = HapiIcons.Reopen,
                enabled = reopenDisabledReason == null,
                hint = reopenDisabledReason ?: reopenHint,
                onClick = {
                    open = false
                    onReopen()
                },
            )
            HapiActionMenuGap()
            HapiActionMenuItem(
                text = stringResource(R.string.sessions_action_delete),
                icon = HapiIcons.Trash,
                destructive = true,
                onClick = {
                    open = false
                    onDelete()
                },
            )
        }
    }
}

/**
 * The conversation's header (web `SessionHeader` on a phone): 64 tall, a 20px
 * back glyph in a 32px button, the title block, then the action buttons.
 * On its own so a specimen can draw the page — header, notices, thread — the
 * way the screen does.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatHeader(
    header: ChatHeaderUi,
    reconnecting: Boolean,
    onBack: () -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
    isOffline: Boolean = false,
    disconnectFailure: ConnectionFailure? = null,
    /** A screen with the room for the whole metadata row (P6s, `>= 600dp`). */
    wide: Boolean = false,
    actions: @Composable RowScope.() -> Unit,
) {
    val toolbarHeight = maxOf(64.dp, with(LocalDensity.current) { 24.sp.toDp() + 16.sp.toDp() } + 16.dp)
    TopAppBar(
        modifier = modifier,
        expandedHeight = toolbarHeight,
        navigationIcon = {
            // web header: 32px buttons, a 20px back glyph in the hint color.
            IconButton(onClick = onBack) {
                // web `SessionHeader`: a 20px chevron, stroked at 2, in the hint color.
                Icon(
                    HapiIcons.SessionBack,
                    contentDescription = stringResource(R.string.chat_back),
                    modifier = Modifier.size(20.dp),
                    tint = MaterialTheme.hapi.hint,
                )
            }
        },
        // The bar insets its title 16px past the back button; the web's title
        // block follows it at 8 (`gap-2`): 52 from the edge, where it measures.
        title = {
            Box(Modifier.offset(x = (-4).dp)) {
                ChatTitle(
                    header = header,
                    reconnecting = reconnecting,
                    isOffline = isOffline,
                    disconnectFailure = disconnectFailure,
                    wide = wide,
                    retry = onRetry,
                )
                // The page's own name, spoken politely on arrival (P7b, phone).
                // It sits in the box that already wraps the title, so naming the
                // page cannot change how the header measures.
                ChatPageAnnouncement(wide = wide)
            }
        },
        // web: the buttons are 8px apart; this row adds the rest of the 12px
        // the bar already pads by 4 (`p-3`).
        actions = {
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
                content = actions,
            )
        },
    )
}

/** What the header pads its actions by on top of the bar's own 4dp: the web's `p-3` is 12. */
internal val HeaderActionsEnd = 8.dp

/**
 * A header button (web: `h-8 w-8 rounded-full text-[var(--app-hint)]`): an
 * 18px glyph in a hint-colored 32px circle, centred in a target as tall as the
 * header so the finger has room without the glyphs moving.
 */
@Composable
internal fun HeaderAction(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    /** Web `headerToggleClass(true)`: the button of the view that is open — the button color under, its text color for the glyph. */
    active: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .width(32.dp)
            .fillMaxHeight(),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .size(32.dp)
                .clip(CircleShape)
                .background(if (active) tokens.button else Color.Transparent, CircleShape)
                .clickable(onClick = onClick)
                .semantics(mergeDescendants = true) {
                    this.contentDescription = contentDescription
                    role = Role.Button
                },
        ) {
            Icon(icon, contentDescription = null, tint = if (active) tokens.buttonText else MaterialTheme.hapi.hint, modifier = Modifier.size(18.dp))
        }
    }
}

/**
 * The session page's own name, said politely as the reader arrives (P7b, phone).
 *
 * The title takes focus (see [ChatTitle]), so a reader who lands on the page
 * hears the conversation's name — but nothing in that name says which page they
 * are on. This is that sentence: a *polite* live region, so it waits for the
 * reader to finish whatever is being read instead of interrupting it.
 *
 * A live region announces what CHANGES, so the node exists from the page's first
 * frame and its label lands one frame later; that change is the announcement.
 * The node is a single dp in the header's title box — a box is as big as its
 * biggest child, and the title is far bigger — so the header measures exactly as
 * it did. A wide screen has no such node: nothing about entering the page moves
 * there.
 */
@Composable
internal fun ChatPageAnnouncement(wide: Boolean) {
    if (wide) return
    val pageLabel = stringResource(R.string.chat_page_announcement)
    var announced by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) {
        // One frame: the node has to be part of the tree before its label can be
        // the change that carries the announcement.
        withFrameNanos { }
        announced = pageLabel
    }
    Box(
        Modifier
            .size(1.dp)
            .testTag("chat-page-announcement")
            .semantics {
                announced?.let { contentDescription = it }
                liveRegion = LiveRegionMode.Polite
            },
    )
}

@OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
internal fun ChatTitle(
    header: ChatHeaderUi,
    reconnecting: Boolean,
    isOffline: Boolean = false,
    disconnectFailure: ConnectionFailure? = null,
    /** A screen with the room for the whole metadata row (P6s, `>= 600dp`). */
    wide: Boolean = false,
    retry: () -> Unit,
) {
    // Entering a session (P7b, phone): the title takes the pointer a screen
    // reader starts from, so the page opens on the conversation's name instead of
    // wherever the framework last was. A wide screen is left exactly as it was —
    // there the title shares the bar with the whole metadata row, and moving the
    // reader's attention into it on arrival is a change nobody asked for.
    val titleFocus = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        if (wide) return@LaunchedEffect
        // The title has to be attached before it can take focus: the request is
        // made on the frame after the header is composed.
        withFrameNanos { }
        runCatching { titleFocus.requestFocus() }
    }
    Column(Modifier.heightIn(min = 48.dp).then(if (reconnecting) Modifier.clickable(onClick = retry) else Modifier),
        verticalArrangement = Arrangement.Center) {
        // web header title: text-base font-semibold (16/24, weight 600).
        // The page's one heading: the conversation's name is what a screen
        // reader (and TalkBack's heading navigation) reads the page as. On a
        // phone it is also where the page's focus lands (see above), so the
        // heading and the focus ring are the same node: one stop, one name.
        Text(
            header.title,
            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .focusRequester(titleFocus)
                .focusable()
                .semantics { heading() }
                .testTag("chat-title-heading"),
        )
        // web (phone): one metadata line under the title —
        // `flex-nowrap items-center gap-2 text-xs text-[var(--app-hint)]` — the
        // agent's glyph and name, then the one further item the web picks.
        // A wide screen (P6s, `>= 600dp`) draws the whole row instead: every
        // item switched on and known, in the web's order, wrapping inside the
        // line rather than being cut. Always reserved: reconnect phases never
        // resize the transcript, and the row's own growth is taken out of the
        // thread's scroll, not its padding (see [headerGrowthCompensation]).
        val available = header.secondaryAll.ifEmpty { listOfNotNull(header.secondary) }
        val items = headerSecondaryForWidth(available, if (wide) HEADER_WIDE_MIN_DP else 0f)
        val secondary = items.firstOrNull()
        val now by produceState(System.currentTimeMillis(), secondary?.takeIf { it.kind == HeaderSecondary.Kind.LAST_ACTIVE }?.at) {
            if (secondary?.kind == HeaderSecondary.Kind.LAST_ACTIVE) {
                while (true) {
                    delay(60_000)
                    value = System.currentTimeMillis()
                }
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth().heightIn(min = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val hint = MaterialTheme.hapi.hint
            header.agentLabel?.let { agent ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    // web: `AgentFlavorIcon` at 14px, a pixel up (`-translate-y-px`).
                    Box(Modifier.offset(y = (-1).dp)) {
                        CompositionLocalProvider(LocalContentColor provides hint) {
                            AgentFlavorIcon(header.flavor, modifier = Modifier.size(14.dp))
                        }
                    }
                    Text(agent, style = LocalHapiTypeStyles.current.caption, color = hint, maxLines = 1, softWrap = false)
                }
            }
            val status = when {
                isOffline -> stringResource(R.string.chat_header_offline)
                reconnecting && disconnectFailure != null ->
                    stringResource(R.string.chat_reconnecting_with_reason, connectionFailureReasonText(disconnectFailure))
                reconnecting -> stringResource(R.string.chat_reconnecting_retry)
                else -> null
            }
            val itemColor = when {
                isOffline || reconnecting -> MaterialTheme.colorScheme.error
                secondary?.kind == HeaderSecondary.Kind.FAST_MODE -> StatusColors.Green
                else -> hint
            }
            if (status != null || items.isEmpty()) {
                Text(
                    status.orEmpty(),
                    style = LocalHapiTypeStyles.current.caption,
                    // web: Fast mode's one item is the success green.
                    color = itemColor,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .testTag("chat-header-secondary"),
                )
            } else if (items.size > 1) {
                // The wide row: each item its own word, a middot between them,
                // wrapping onto the line under when the screen is not wide
                // enough for all of them at once.
                FlowRow(
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .testTag("chat-header-secondary"),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(0.dp),
                ) {
                    items.forEachIndexed { index, item ->
                        if (index > 0) {
                            Text(
                                "·",
                                style = LocalHapiTypeStyles.current.caption,
                                color = hint,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                        Text(
                            headerSecondaryText(item, header.showLabels, now),
                            style = LocalHapiTypeStyles.current.caption,
                            color = if (item.kind == HeaderSecondary.Kind.FAST_MODE) StatusColors.Green else itemColor,
                            maxLines = 1,
                            softWrap = false,
                            modifier = Modifier.testTag("chat-header-secondary-item-" + item.kind.name),
                        )
                    }
                }
            } else {
                Text(
                    headerSecondaryText(items.first(), header.showLabels, now),
                    style = LocalHapiTypeStyles.current.caption,
                    color = itemColor,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .testTag("chat-header-secondary"),
                )
            }
            // Web `SessionHeader.tsx:559`: beside the model name while a config
            // change is on its way — the change lands when the task finishes.
            if (header.modelChangePending && items.any { it.kind == HeaderSecondary.Kind.MODEL } && !isOffline && !reconnecting) {
                ModelChangingStatus(hint)
            }
        }
    }
}

/**
 * Web `ModelChangingStatus` (`SessionHeader.tsx:176-184`): a 12dp dot turning
 * in the hint colour and the words "Changing…", the web's `title` said to a
 * screen reader as the pair's description (the web's tooltip has no touch
 * equivalent, and TalkBack reads the description on focus).
 */
@Composable
internal fun ModelChangingStatus(hint: Color) {
    val tooltip = stringResource(R.string.chat_header_model_changing_tooltip)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier
            .testTag("chat-header-model-changing")
            .semantics(mergeDescendants = true) { contentDescription = tooltip },
    ) {
        // web: `h-2.5 w-2.5 animate-spin rounded-full border border-current
        // border-r-transparent` — 12dp of ring, the turning end open.
        CircularProgressIndicator(
            color = hint,
            trackColor = hint.copy(alpha = 0.25f),
            strokeWidth = 1.5.dp,
            modifier = Modifier.size(12.dp),
        )
        Text(
            stringResource(R.string.chat_header_model_changing),
            style = LocalHapiTypeStyles.current.caption,
            color = hint,
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** Web `formatSessionHeaderTimestamp`: the year, a short month, the day and the time, in the app's locale. */
internal fun formatHeaderTimestamp(at: Long, locale: Locale): String {
    val pattern = DateFormat.getBestDateTimePattern(locale, "yMMMdjjmm")
    return SimpleDateFormat(pattern, locale).format(Date(at))
}

/** The header's one item as text: its field label in front where the web puts one and they are shown. */
@Composable
internal fun headerSecondaryText(item: HeaderSecondary, showLabels: Boolean, nowMs: Long): String {
    // The web prints a field label in front ("Project: ") while they are shown.
    val project = if (showLabels) stringResource(R.string.chat_header_item_project) else ""
    val machine = if (showLabels) stringResource(R.string.chat_header_item_machine) else ""
    val model = if (showLabels) stringResource(R.string.chat_header_item_model) else ""
    val worktree = if (showLabels) stringResource(R.string.chat_header_item_worktree) else ""
    val created = if (showLabels) stringResource(R.string.chat_header_item_created_at) else ""
    val updated = if (showLabels) stringResource(R.string.chat_header_item_updated_at) else ""
    val locale = LocalConfiguration.current.locales[0]
    return when (item.kind) {
        HeaderSecondary.Kind.PROJECT -> project + item.value.orEmpty()
        HeaderSecondary.Kind.MACHINE -> machine + item.value.orEmpty()
        HeaderSecondary.Kind.LAST_ACTIVE -> item.at?.let { relativeTimeLabel(nowMs, it) }.orEmpty()
        HeaderSecondary.Kind.MODEL -> model + item.value.orEmpty()
        HeaderSecondary.Kind.REASONING -> reasoningLabel(item.value, showLabels)
        HeaderSecondary.Kind.FAST_MODE -> item.value.orEmpty()
        HeaderSecondary.Kind.CREATED_AT -> item.at?.let { created + formatHeaderTimestamp(it, locale) }.orEmpty()
        HeaderSecondary.Kind.UPDATED_AT -> item.at?.let { updated + formatHeaderTimestamp(it, locale) }.orEmpty()
        HeaderSecondary.Kind.WORKTREE -> worktree + item.value.orEmpty()
    }
}

@Composable
internal fun ChatScreenMatchNavigation(
    matches: InSessionMatches,
    onNavigate: (Int) -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (!matches.active) return

    val label = stringResource(R.string.chat_search_match_navigation)
    val tokens = MaterialTheme.hapiTokens
    val canNavigate = !matches.loading && matches.canNavigate
    Surface(
        shape = CircleShape,
        color = MaterialTheme.colorScheme.surface,
        contentColor = MaterialTheme.colorScheme.onSurface,
        border = BorderStroke(1.dp, tokens.border),
        modifier = modifier.testTag("chat_search_match_navigation").semantics {
            isTraversalGroup = true
            contentDescription = label
        },
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = { onNavigate(-1) }, enabled = canNavigate) {
                Icon(
                    HapiIcons.PreviewArrowUp,
                    contentDescription = stringResource(R.string.chat_search_previous_match),
                    modifier = Modifier.size(18.dp),
                )
            }
            IconButton(onClick = { onNavigate(1) }, enabled = canNavigate) {
                Icon(
                    HapiIcons.PreviewArrowDown,
                    contentDescription = stringResource(R.string.chat_search_next_match),
                    modifier = Modifier.size(18.dp),
                )
            }
            // Web `HappyThread`'s match bar says the word the search was for,
            // in quotes, before the count ("“needle” 2/9"): as wide as it is
            // given, then an ellipsis — the ✕ and the arrows keep their room,
            // whatever the word is.
            matches.query?.let { query ->
                Text(
                    text = "“$query”",
                    color = tokens.hint,
                    style = LocalHapiTypeStyles.current.caption,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .widthIn(max = 160.dp)
                        .padding(start = 4.dp)
                        .testTag("chat_search_query"),
                )
            }
            Box(
                modifier = Modifier.weight(1f, fill = false).widthIn(min = 40.dp),
                contentAlignment = Alignment.Center,
            ) {
                if (matches.loading) {
                    val loadingLabel = stringResource(R.string.chat_search_matches_loading)
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp).semantics {
                            contentDescription = loadingLabel
                            liveRegion = LiveRegionMode.Polite
                        },
                        strokeWidth = 2.dp,
                    )
                } else {
                    Text(
                        text = searchMatchPositionLabel(matches),
                        color = tokens.hint,
                        style = LocalHapiTypeStyles.current.caption.copy(fontFeatureSettings = "tnum"),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
            }
            IconButton(onClick = onDismiss) {
                Icon(
                    HapiIcons.Close,
                    contentDescription = stringResource(R.string.sessions_search_close),
                    modifier = Modifier.size(16.dp),
                )
            }
        }
    }
}

@Composable
private fun searchMatchPositionLabel(matches: InSessionMatches): String {
    val position = matches.currentIndex.takeIf { it in matches.matches.indices }?.plus(1)
    if (position != null && !matches.totalExceedsLoaded) {
        return stringResource(R.string.chat_search_matches, position, matches.total)
    }

    // The opening target may not be in the returned matches. Don't claim a position for it.
    val locale = LocalConfiguration.current.locales[0]
    val current = position?.let { String.format(locale, "%d", it) } ?: "—"
    val total = if (matches.totalExceedsLoaded) {
        stringResource(R.string.chat_search_matches_more, matches.matches.size)
    } else {
        String.format(locale, "%d", matches.total)
    }
    return stringResource(R.string.chat_search_matches_labels, current, total)
}

@Composable
private fun SearchLocatingPill() {
    Surface(
        shape = androidx.compose.foundation.shape.RoundedCornerShape(999.dp),
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.colorScheme.onSurface,
        tonalElevation = 2.dp,
        shadowElevation = 2.dp,
        modifier = Modifier.testTag("chat-search-locating"),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
        ) {
            CircularProgressIndicator(
                strokeWidth = 1.5.dp,
                modifier = Modifier.size(12.dp),
            )
            Text(
                text = stringResource(R.string.chat_search_locating),
                style = MaterialTheme.typography.labelSmall,
            )
        }
    }
}

/**
 * Maps raw English exception messages from `MessageWindowStore` into localized
 * string resource ids so `DegradedBanner` never leaks raw socket exceptions
 * (OPT-27).
 */
internal fun localizedWindowWarningRes(rawWarning: String): Int {
    val lower = rawWarning.lowercase(Locale.ROOT)
    return when {
        "merged tool call" in lower -> R.string.chat_warning_refresh_tool_failed
        "older messages" in lower || "history cursor" in lower -> R.string.chat_warning_older_load_failed
        "timed out" in lower || "timeout" in lower -> R.string.chat_warning_sync_timeout
        "unable to resolve" in lower ||
            "connection abort" in lower ||
            "connection reset" in lower ||
            "failed to connect" in lower ||
            "network is unreachable" in lower ||
            "unexpected end of stream" in lower ||
            "broken pipe" in lower ||
            "offline" in lower ||
            "econn" in lower ||
            "socket" in lower -> R.string.chat_warning_network_error
        else -> R.string.chat_warning_sync_failed
    }
}

/**
 * Web `pageLoadErrorLabel`: which page the notice over the thread is about —
 * a backward page, a forward one, or the searched row a jump could not read.
 */
@androidx.annotation.StringRes
private fun pageLoadErrorLabelRes(kind: ChatPageLoadError.Kind): Int = when (kind) {
    ChatPageLoadError.Kind.OLDER -> R.string.chat_page_load_older_failed
    ChatPageLoadError.Kind.NEWER -> R.string.chat_page_load_newer_failed
    ChatPageLoadError.Kind.CONTEXT -> R.string.chat_search_locate_failed
}

@Composable
private fun DegradedBanner(@androidx.annotation.StringRes warningRes: Int, onRetry: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.errorContainer,
        contentColor = MaterialTheme.colorScheme.onErrorContainer,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = stringResource(warningRes),
                style = MaterialTheme.typography.labelMedium,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .padding(start = 16.dp, top = 6.dp, bottom = 6.dp),
            )
            TextButton(onClick = onRetry) { Text(stringResource(R.string.chat_retry)) }
        }
    }
}

// ----------------------------------------------------------------- states --

/**
 * The first page's placeholder (web `SessionChat`'s skeleton, redrawn for this
 * layout): the shapes the conversation is about to have, in the places it will
 * have them — an assistant's paragraph lines, a card, the reader's own bubble on
 * the right, a code block with its own header — rather than a spinner in the
 * middle of an empty screen.
 *
 * It is visible immediately and stays still until readable rows replace it.
 * The shapes are one accessibility node — "Loading messages…" — because none
 * of the boxes is anything to read.
 */
@Composable
internal fun ChatSkeleton(modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val colors = MaterialTheme.hapi
    val loading = stringResource(R.string.chat_loading_messages)
    // The transcript's own box: 12dp at either side, the first message 12 under
    // the top (TRANSCRIPT_VERTICAL_PADDING_DP), messages 12 apart.
    Column(
        modifier = modifier
            .fillMaxSize()
            .semantics(mergeDescendants = true) { contentDescription = loading }
            .testTag("chat-skeleton"),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 12.dp).padding(top = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // An assistant paragraph: three lines, the last one short.
            SkeletonLines(widths = listOf(0.94f, 0.88f, 0.52f), color = tokens.subtleBg, tag = "chat-skeleton-lines")
            // A tool card: its 20dp plate, a title line and two body lines.
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("chat-skeleton-card")
                    .clip(RoundedCornerShape(20.dp))
                    .background(tokens.subtleBg)
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SkeletonBar(widthFraction = 0.34f, height = 11.dp, color = colors.divider)
                SkeletonBar(widthFraction = 0.78f, height = 9.dp, color = colors.divider.copy(alpha = 0.6f))
                SkeletonBar(widthFraction = 0.6f, height = 9.dp, color = colors.divider.copy(alpha = 0.6f))
            }
            // The reader's own message: a bubble on the right, two thirds wide.
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth(0.66f)
                        .testTag("chat-skeleton-bubble")
                        .clip(RoundedCornerShape(18.dp))
                        .background(tokens.chatUserBg)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SkeletonBar(widthFraction = 0.9f, height = 9.dp, color = tokens.chatUserFg.copy(alpha = 0.25f))
                    SkeletonBar(widthFraction = 0.55f, height = 9.dp, color = tokens.chatUserFg.copy(alpha = 0.25f))
                }
            }
            // A code block: a header bar on its own fill, then three code lines in
            // the monospace rhythm.
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("chat-skeleton-code")
                    .clip(RoundedCornerShape(14.dp))
                    .background(colors.codeBackground),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.codeHeaderBackground)
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                ) {
                    SkeletonBar(widthFraction = 0.22f, height = 9.dp, color = colors.codeHeaderForeground.copy(alpha = 0.4f))
                }
                Column(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    SkeletonBar(widthFraction = 0.62f, height = 9.dp, color = colors.divider)
                    SkeletonBar(widthFraction = 0.84f, height = 9.dp, color = colors.divider)
                    SkeletonBar(widthFraction = 0.44f, height = 9.dp, color = colors.divider)
                }
            }
            // One more paragraph: the agent's answer under the card.
            SkeletonLines(widths = listOf(0.9f, 0.72f), color = tokens.subtleBg, tag = "chat-skeleton-lines-2")
        }
    }
}

/** Paragraph lines of the skeleton — the widths of a paragraph's lines, as fractions. */
@Composable
private fun SkeletonLines(widths: List<Float>, color: Color, tag: String) {
    Column(Modifier.testTag(tag), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        widths.forEach { width -> SkeletonBar(widthFraction = width, height = 12.dp, color = color) }
    }
}

/** One placeholder line: a rounded bar, never shorter than a word. */
@Composable
private fun SkeletonBar(widthFraction: Float, height: Dp, color: Color) {
    Box(
        modifier = Modifier
            .fillMaxWidth(widthFraction)
            .height(height)
            .clip(RoundedCornerShape(height / 2))
            .background(color),
    )
}

/**
 * The failure state (web `MessageLoadFailure`): what went wrong, and the one
 * action that asks again. [retrying] is a retry already out — the button says
 * so and does nothing until the attempt settles (web `disabled`, `Retrying…`),
 * so a second tap cannot put a third sync behind the second.
 */
@Composable
internal fun LoadFailed(retrying: Boolean = false, onRetry: () -> Unit) {
    Column(
        modifier = Modifier.fillMaxSize().padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(text = stringResource(R.string.chat_load_failed_title), style = MaterialTheme.typography.titleMedium)
        Spacer(modifier = Modifier.size(8.dp))
        Text(
            text = stringResource(R.string.chat_load_failed_hint),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(modifier = Modifier.size(12.dp))
        TextButton(
            onClick = onRetry,
            enabled = !retrying,
            modifier = Modifier.testTag("chat-load-failed-retry"),
        ) {
            Text(stringResource(if (retrying) R.string.chat_retrying else R.string.chat_retry))
        }
    }
}

@Composable
private fun EmptyChat() {
    Column(
        modifier = Modifier.fillMaxSize().padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(text = stringResource(R.string.chat_empty_title), style = MaterialTheme.typography.titleMedium)
        Spacer(modifier = Modifier.size(8.dp))
        Text(
            text = stringResource(R.string.chat_empty_hint),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** How long the not-found sentence is read before the screen returns to the list. */
internal const val SESSION_NOT_FOUND_RETURN_DELAY_MS = 1_500L

/** Web `LoadingState` for a session that is not there: a spinner and its one sentence, `text-sm`. */
@Composable
private fun SessionNotFound() {
    Column(
        modifier = Modifier.fillMaxSize().padding(32.dp).testTag("chat-session-not-found"),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        CircularProgressIndicator()
        Spacer(modifier = Modifier.size(12.dp))
        Text(
            text = stringResource(R.string.chat_session_not_found_returning),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

// ------------------------------------------------------------- notices --

/** The name the notice of a stop is shown under (web `noticeKey`). */
internal const val STOP_NOTICE_TOAST = "stop-notice"

/** Whether the composer's card is under a line about a send it could not make (web `sendError ? 'ring-1 ring-red-500' : ''`). */
internal val LocalComposerSendError = staticCompositionLocalOf { false }

/** Puts up a toast that says just this, for as long as a toast stays (as the web's toasts that have nothing under their title). */
internal fun HapiToastHostState.showNotice(title: String) = show(HapiToastWords(title = title))

/**
 * Remembers the call's audio route for this screen (P6d): created once per
 * application context, engaged while [live], and put back when the screen goes
 * away so nothing is left holding `MODE_IN_COMMUNICATION`.
 *
 * [onFocusLost] runs on the framework's focus-listener thread — keep it to
 * ending the session (which stops the controller and, through it, the mic).
 */
@Composable
internal fun rememberVoiceAudioRoute(
    live: Boolean,
    onFocusLost: () -> Unit,
): VoiceAudioRoute {
    val context = LocalContext.current.applicationContext
    val latestOnFocusLost by rememberUpdatedState(onFocusLost)
    val route = remember(context) {
        VoiceAudioRoute(AndroidVoiceAudioSystem(context)) { latestOnFocusLost() }
    }
    LaunchedEffect(route, live) {
        if (live) route.activate() else route.deactivate()
    }
    DisposableEffect(route) {
        onDispose { route.deactivate() }
    }
    return route
}

/**
 * Web `voiceCall`'s visibility guard: while [enabled], leaving the foreground
 * (`ON_STOP` — home, lock screen, another app on top) runs [onStop]. Nothing
 * reopens on the way back in.
 */
@Composable
internal fun VoiceSessionStopOnBackground(
    enabled: Boolean,
    onStop: () -> Unit,
    lifecycleOwner: LifecycleOwner = LocalLifecycleOwner.current,
) {
    val latestOnStop by rememberUpdatedState(onStop)
    DisposableEffect(lifecycleOwner, enabled) {
        val observer = voiceSessionStopObserver(enabled) { latestOnStop() }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
}

/**
 * The observer behind [VoiceSessionStopOnBackground], without composition so the
 * lifecycle wiring itself is testable: `ON_STOP` with a live session stops it,
 * every other state change is ignored.
 */
internal fun voiceSessionStopObserver(
    enabled: Boolean,
    onStop: () -> Unit,
): LifecycleEventObserver = LifecycleEventObserver { _, event ->
    if (enabled && event == Lifecycle.Event.ON_STOP) onStop()
}

/**
 * What a notice of the conversation says in the app's strip of toasts — the
 * web's words, where the web says it with a toast (`addToast`): a title, and
 * under it what went wrong when there is something to say of that. Server /
 * exception detail text is shown verbatim, as on the web — so hub-side
 * wording is never mistranslated.
 *
 * An archive or reopen the hub refused is not a toast: it goes to the app's
 * failure dialog (`ChatHost`).
 *
 * Every word is the web's; what the web says somewhere else (the permission
 * card, over the composer, the failure dialog) is said there.
 */
internal fun chatNoticeToast(context: Context, notice: ChatNotice): HapiToastWords? {
    fun says(res: Int) = HapiToastWords(title = context.getString(res))
    fun failed(titleRes: Int, detail: String?) = HapiToastWords(title = context.getString(titleRes), body = detail.orEmpty())
    // Web: `error instanceof Error ? error.message : t('dialog.error.default')`.
    fun failedOrThat(titleRes: Int, detail: String?) =
        HapiToastWords(title = context.getString(titleRes), body = detail ?: context.getString(R.string.dialog_error_default))
    return when (notice) {
        ChatNotice.QueuedEditKeptDraft -> says(R.string.chat_notice_edit_kept_draft)
        ChatNotice.QueuedAlreadyDelivered -> says(R.string.chat_notice_send_edit_already_invoked)
        // The app's failure dialog says it (web `reportSessionActionFailure`).
        is ChatNotice.ArchiveRefused, is ChatNotice.ReopenRefused -> null
        is ChatNotice.BotArchiveFailed -> failed(R.string.sessions_bot_home_archive_failed, notice.botName)
        is ChatNotice.CancelQueuedFailed -> failed(R.string.chat_notice_cancel_failed, notice.detail)
        // Web `attachment.uploadFailed`: the chip keeps the file and its retry; the toast says the file did not go.
        ChatNotice.AttachmentUploadFailed -> HapiToastWords(
            title = context.getString(R.string.chat_attachment_upload_failed),
            body = context.getString(R.string.chat_attachment_upload_failed_hint),
        )
        // Web `queuedMessages.retryFailed`: a retry of a row whose delivery was unknown has its
        // own title, and the page's own sentence for why there was nothing to retry.
        is ChatNotice.RetryQueuedFailed -> HapiToastWords(
            title = context.getString(R.string.chat_notice_retry_failed),
            body = when (notice.reason) {
                ChatNotice.RetryQueuedFailed.Reason.MISSING -> context.getString(R.string.chat_notice_retry_missing)
                ChatNotice.RetryQueuedFailed.Reason.UNAVAILABLE -> context.getString(R.string.chat_notice_retry_unavailable)
                null -> notice.detail ?: context.getString(R.string.dialog_error_default)
            },
        )
        // Web `queuedMessages.steerFailed`, `deliverNowFailed`: the title, and the hub's reason under it.
        is ChatNotice.SteerFailed -> failed(R.string.chat_notice_steer_failed, notice.detail)
        ChatNotice.DeliverNowUnavailable -> says(R.string.chat_notice_deliver_now_unavailable)
        is ChatNotice.DeliverNowFailed -> failed(R.string.chat_notice_deliver_now_failed, notice.detail)
        // Web `reportChangeNotConfirmed`: the hub's reason (or that the server could not be reached), and a way to ask again.
        is ChatNotice.ChangeNotConfirmed -> HapiToastWords(
            title = context.getString(R.string.session_config_unconfirmed),
            body = notice.refusal.words(context),
            action = HapiToastAction(context.getString(R.string.chat_retry)) { notice.retry() },
        )
        // Web `resumeFailure` + `addToast`: the title, and what kept the session from coming back —
        // the page's sentence, the hub's own, or how long the page waited.
        is ChatNotice.ResumeFailed -> HapiToastWords(title = context.getString(notice.failure.title), body = notice.failure.body(context))
        // Web `dialog.error.default` as the title, the reason under it (`handleToggleTranslateInput`); and the shortcut that did not clear.
        is ChatNotice.TranslateInputFailed -> failedOrThat(R.string.dialog_error_default, notice.detail)
        is ChatNotice.ClearConversationFailed -> failedOrThat(R.string.dialog_error_default, notice.detail)
        is ChatNotice.CodexSynced -> HapiToastWords(
            title = if (notice.count <= 0L) {
                context.getString(R.string.chat_sync_no_new)
            } else {
                context.getString(R.string.chat_sync_codex_done, notice.count)
            },
        )
        is ChatNotice.PiSynced -> HapiToastWords(
            title = if (notice.count <= 0L) {
                context.getString(R.string.chat_sync_no_new)
            } else {
                context.getString(R.string.chat_sync_pi_done, notice.count)
            },
        )
        is ChatNotice.SyncFailed -> failedOrThat(R.string.chat_sync_failed, notice.detail)
        ChatNotice.SyncPiDiverged -> says(R.string.chat_sync_pi_diverged)
        ChatNotice.SyncPiActive -> says(R.string.chat_sync_pi_active)
        // Web `tellRefused` when the composer kept its draft, `tellBlocked` otherwise.
        is ChatNotice.SendOutboxFull -> HapiToastWords(
            title = context.getString(R.string.send_blocked_title),
            body = context.getString(if (notice.kept) R.string.send_blocked_outbox_full_kept else R.string.send_blocked_outbox_full),
        )
        ChatNotice.SendCancelled -> says(R.string.chat_notice_send_cancelled)
        ChatNotice.SendCancelledUnconfirmed -> says(R.string.chat_notice_send_cancelled_unconfirmed)
        ChatNotice.SendCancelBusy -> says(R.string.chat_notice_send_cancel_busy)
        ChatNotice.SendCancelPending -> says(R.string.chat_notice_send_cancel_pending)
        ChatNotice.SendCancelNotReached -> says(R.string.chat_notice_send_cancel_not_reached)
        ChatNotice.SendCancelTooLate -> says(R.string.chat_notice_send_cancel_too_late)
        ChatNotice.SendCancelFailed -> says(R.string.chat_notice_send_cancel_failed)
        ChatNotice.SendCancelUnconfirmed -> says(R.string.chat_notice_send_cancel_unconfirmed)
        ChatNotice.SendEditDraftKept -> says(R.string.chat_notice_send_edit_draft_kept)
        ChatNotice.SendEditAlreadyInvoked -> says(R.string.chat_notice_send_edit_already_invoked)
        ChatNotice.SendEditBusyNotRestored -> says(R.string.chat_notice_send_edit_busy_not_restored)
        ChatNotice.SendEditKeptAsUnsent -> says(R.string.chat_notice_send_edit_kept_as_unsent)
        ChatNotice.SendEditNotReachedKept -> says(R.string.chat_notice_send_edit_not_reached_kept)
        // The session's tasks (web `SessionTaskRow`'s toasts).
        ChatNotice.TaskPausedPromptKept -> says(R.string.tasks_paused_prompt_kept)
        is ChatNotice.TaskDeleted -> when (notice.prompt) {
            SessionTaskDeleteResponse.PROMPT_CANCELLED -> says(R.string.tasks_deleted_prompt_cancelled)
            SessionTaskDeleteResponse.PROMPT_UNCONFIRMED -> says(R.string.tasks_deleted_unconfirmed)
            SessionTaskDeleteResponse.PROMPT_TAKEN -> says(R.string.tasks_deleted_prompt_taken)
            else -> says(R.string.tasks_deleted)
        }
        // Web `taskRequestErrorMessage`: the web's sentence for the hub's code, else its own sentence
        // for what was tried, with the hub's under it.
        is ChatNotice.TaskChangeFailed -> HapiToastWords(
            title = notice.refusal?.let { it.words(context) } ?: context.getString(notice.change.words()),
            body = notice.said.orEmpty(),
        )
    }
}

/** The web's sentence for a change to a task that was tried (`tasks.pauseFailed` …). */
private fun ChatNotice.TaskChange.words(): Int = when (this) {
    ChatNotice.TaskChange.PAUSE -> R.string.tasks_pause_failed
    ChatNotice.TaskChange.RESUME -> R.string.tasks_resume_failed
    ChatNotice.TaskChange.RUN_NOW -> R.string.tasks_run_failed
    ChatNotice.TaskChange.DELETE -> R.string.tasks_delete_failed
}

/** The web's own sentence for a reason the hub gives by its code (`composer.taskTooManyActive` …). */
private fun ChatNotice.TaskRefusal.words(context: Context): String = when (this) {
    is ChatNotice.TaskRefusal.TooManyActive -> context.getString(R.string.tasks_too_many_active, count)
    ChatNotice.TaskRefusal.WrongKind -> context.getString(R.string.tasks_wrong_kind)
    ChatNotice.TaskRefusal.InvalidMaxRuns -> context.getString(R.string.tasks_invalid_max_runs)
    ChatNotice.TaskRefusal.PromptPending -> context.getString(R.string.tasks_prompt_pending)
}

/**
 * A Codex session whose models could not be listed, said over the composer
 * (web `SessionChat.tsx`: `px-3 pb-2` around a `rounded-md bg-[var(--app-subtle-bg)]
 * p-3 text-sm text-red-600` block reading "Failed to load Codex models: {error}").
 * The strip it sits in already has the web's `px-3`.
 */
@Composable
internal fun CodexModelsErrorLine(error: String) {
    Text(
        text = stringResource(R.string.session_codex_models_load_failed) + ": " + error,
        style = MaterialTheme.typography.bodyMedium,
        color = HapiPalette.red600,
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 8.dp)
            .background(MaterialTheme.hapiTokens.subtleBg, RoundedCornerShape(6.dp))
            .padding(12.dp),
    )
}

/**
 * The toolbar's model pill label (web `modelValueLabel` off the composer's
 * `availableModelOptions`): the row the session stands on, named as the
 * settings sheet names it. Null while there is no list — a flavor without a
 * model catalog, or one whose load has not answered — so no pill is drawn.
 */
internal fun modelToolbarLabel(config: SessionConfigUi): String? {
    val options = config.modelOptions ?: return null
    val current = if (config.flavor == "claude") ModelCatalog.normalizeClaudeModel(config.model) else config.model
    // A list the hub's catalog answered marks the session's row itself; any other list is compared by value.
    val listMarksCurrent = options.any { it.isCurrent }
    return options.firstOrNull { if (listMarksCurrent) it.isCurrent else it.value == current }?.label
}

/**
 * The same for the effort pill (web `effortValueLabel`): the level the sheet's
 * effort section marks, by the row's own name. Null without that section.
 */
internal fun effortToolbarLabel(config: SessionConfigUi): String? {
    val options = config.effortOptions ?: return null
    val current = if (config.flavor == "claude") ModelCatalog.normalizeClaudeEffort(config.effort) else config.effort
    return options.firstOrNull { it.value == current }?.label
}

/**
 * P6x D — one effort shortcut press, on the flavor's own ladder.
 *
 * The keys used to walk a hardcoded `low/medium/high/max`, which is no
 * flavor's set: codex's top level is `xhigh` (it has no `max`), dsh's is
 * `max` and it has no `medium`, hermes has eight (`none`…`ultra`), and claude
 * starts at `Auto`. The press now moves through the rows the session sheet
 * itself draws — [SessionConfigSections.effortShortcutNext], which is built
 * from the same preset functions the sheet's section is — so a shortcut can
 * only ever land on a level the agent really has.
 *
 * A session whose rows are not ready yet (a catalog-fed flavor still loading)
 * moves nothing at all: the press is still consumed, and no invented level is
 * posted in the meantime.
 */
internal fun applyEffortShortcut(
    config: SessionConfigUi,
    step: SessionConfigSections.EffortStep,
    setEffort: (String?) -> Unit,
) {
    val next = SessionConfigSections.effortShortcutNext(config, step) ?: return
    setEffort(next.value)
}
