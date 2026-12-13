package app.hapi.companion

import android.content.Context
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavDestination.Companion.hierarchy
import androidx.navigation.NavHostController
import androidx.navigation.NavOptionsBuilder
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.navigation
import androidx.navigation.compose.rememberNavController
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.navArgument
import app.hapi.companion.di.AppGraph
import app.hapi.companion.di.HubGraph
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.di.viewModelFactory
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.feature.chat.ChatHost
import app.hapi.companion.feature.chat.ChatViewModel
import app.hapi.companion.feature.chat.SessionActionsDialogs
import app.hapi.companion.feature.chat.SessionActionsMenuButton
import app.hapi.companion.feature.chat.rememberSessionActionsState
import app.hapi.companion.feature.chat.ForkPreviewDialog
import app.hapi.companion.feature.chat.ForkPreviewErrorDialog
import app.hapi.companion.feature.chat.HistoryActionConfirmDialog
import app.hapi.companion.feature.chat.PendingHistoryAction
import app.hapi.companion.feature.chat.InSessionMatchMemoryCache
import app.hapi.companion.feature.chat.attachments.AttachmentPreparer
import app.hapi.companion.feature.chat.blocks.fetchGeneratedMediaFile
import app.hapi.companion.feature.chat.composer.AudioRecordStreamingSource
import app.hapi.companion.feature.chat.composer.DataStoreMentionPrefs
import app.hapi.companion.feature.chat.composer.DeepgramRealtimeDictationEngine
import app.hapi.companion.feature.chat.composer.DictationController
import app.hapi.companion.feature.chat.composer.HapiDictationApi
import app.hapi.companion.feature.chat.composer.OkHttpProviderSocketFactory
import app.hapi.companion.feature.chat.voice.OkHttpVoiceAssistantSocketFactory
import app.hapi.companion.feature.chat.voice.VoiceAssistantController
import app.hapi.companion.feature.settings.VoiceInputMode
import app.hapi.companion.feature.settings.VoicePrefs
import app.hapi.companion.feature.settings.DisplayPrefs
import app.hapi.companion.feature.settings.ChatSettingsViewModel
import app.hapi.companion.feature.settings.DataStoreChatPrefs
import app.hapi.companion.feature.settings.AndroidVoicePreviewPlayer
import app.hapi.companion.feature.settings.MachinesScreen
import app.hapi.companion.feature.settings.ModelCatalogViewModel
import app.hapi.companion.feature.settings.DisplayViewModel
import app.hapi.companion.feature.settings.SessionListStatusMode
import app.hapi.companion.feature.settings.SettingsDisplayScreen
import app.hapi.companion.feature.settings.LocalWideSettings
import app.hapi.companion.feature.settings.SettingsAboutScreen
import app.hapi.companion.feature.settings.SettingsHubCatalog
import app.hapi.companion.feature.settings.SettingsHubState
import app.hapi.companion.feature.settings.SettingsWideLayout
import app.hapi.companion.feature.settings.isWideSettings
import app.hapi.companion.feature.settings.settingsCategoryRoute
import app.hapi.companion.feature.settings.RenameMachineGateway
import app.hapi.companion.feature.settings.MachinesViewModel
import app.hapi.companion.feature.settings.SessionRestartGateway
import app.hapi.companion.feature.settings.SettingsChatScreen
import app.hapi.companion.feature.settings.SettingsModelsScreen
import app.hapi.companion.feature.settings.SettingsVoiceAdvancedScreen
import app.hapi.companion.feature.settings.SettingsShortcutsScreen
import app.hapi.companion.feature.settings.ShortcutsViewModel
import app.hapi.companion.feature.settings.SettingsVoiceScreen
import app.hapi.companion.feature.settings.SettingsVoiceVoicesScreen
import app.hapi.companion.feature.settings.VoiceSettingsViewModel
import app.hapi.companion.feature.settings.isOwnerNamespace
import app.hapi.companion.feature.chat.composer.MediaRecorderDictation
import app.hapi.companion.feature.files.ApiFilesGateway
import app.hapi.companion.feature.files.MissingFileViewerScreen
import app.hapi.companion.feature.files.MissingFilesScreen
import app.hapi.companion.di.hapiDataStore
import app.hapi.companion.feature.files.DirectoryExpandPrefs
import app.hapi.companion.feature.files.DirectorySortPrefs
import app.hapi.companion.feature.files.FileViewerScreen
import app.hapi.companion.feature.files.FileViewerStrings
import app.hapi.companion.feature.files.FileViewerViewModel
import app.hapi.companion.feature.files.FilesScreen
import app.hapi.companion.feature.files.FilesStrings
import app.hapi.companion.feature.files.FilesTabPrefs
import app.hapi.companion.feature.files.filesDirExpandDataStore
import app.hapi.companion.feature.files.FilesViewModel
import app.hapi.companion.feature.files.ViewerMode
import app.hapi.companion.feature.home.HomeScreen
import app.hapi.companion.feature.home.WideFilesPanelPreview
import app.hapi.companion.feature.home.WideFilesPanelPreviewSaver
import app.hapi.companion.feature.home.WidePanelBackHandler
import app.hapi.companion.feature.home.canBrowseDirectories
import app.hapi.companion.feature.home.wideChatFileOpen
import app.hapi.companion.feature.directorybrowser.DirectoryBrowserPage
import app.hapi.companion.feature.directorybrowser.RemoteDirectoryBrowserController
import app.hapi.companion.feature.directorybrowser.RemoteDirectoryPath
import app.hapi.companion.feature.newsession.ApiNewSessionGateway
import app.hapi.companion.feature.newsession.NewSessionPrefs
import app.hapi.companion.feature.newsession.NewSessionScreen
import app.hapi.companion.feature.newsession.NewSessionStrings
import app.hapi.companion.feature.newsession.LocalImportStrings
import app.hapi.companion.feature.newsession.localImportStrings
import app.hapi.protocol.wire.LocalImportFlavor
import app.hapi.companion.feature.newsession.NewSessionViewModel
import app.hapi.companion.feature.pairing.ManualEntryScreen
import app.hapi.companion.feature.pairing.PairingScreen
import app.hapi.companion.feature.pairing.PasskeySignInScreen
import app.hapi.companion.feature.passkey.CredentialManagerPasskeyPlatform
import app.hapi.companion.feature.passkey.findActivity
import app.hapi.companion.feature.pairing.PairingError
import app.hapi.companion.feature.pairing.PairingUiState
import app.hapi.companion.feature.pairing.PairingViewModel
import app.hapi.companion.feature.pairing.QrScanScreen
import app.hapi.companion.feature.scratchlist.ContentResolverAttachmentImporter
import app.hapi.companion.feature.scratchlist.ScratchlistMedia
import app.hapi.companion.feature.scratchlist.ScratchlistScreen
import app.hapi.companion.feature.scratchlist.ScratchlistViewModel
import app.hapi.companion.feature.sessions.ApiSessionContentSearchGateway
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.feature.sessions.InMemorySessionListOrderStore
import app.hapi.companion.feature.sessions.SessionListOrderStore
import app.hapi.companion.feature.sessions.SessionGroupCollapsePrefs
import app.hapi.companion.feature.sessions.SessionGroupDisplayPrefs
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.feature.sessions.modelUnavailableReasonRes
import app.hapi.companion.feature.share.ShareScreen
import app.hapi.companion.feature.share.ShareSessionGateway
import app.hapi.companion.feature.share.ShareTarget
import app.hapi.companion.feature.share.ShareTargetController
import app.hapi.companion.feature.settings.PasskeysGateway
import app.hapi.companion.feature.settings.PasskeysScreen
import app.hapi.companion.feature.settings.PasskeysViewModel
import app.hapi.companion.feature.settings.SettingsGeneralScreen
import app.hapi.companion.feature.settings.SettingsHubScreen
import app.hapi.companion.feature.settings.SettingsViewModel
import app.hapi.companion.feature.settings.StorageScreen
import app.hapi.companion.feature.settings.StorageViewModel
import app.hapi.companion.feature.settings.UsageScreen
import app.hapi.companion.feature.settings.UsageViewModel
import app.hapi.companion.feature.terminal.TerminalFontPrefs
import app.hapi.companion.feature.terminal.SocketIoTerminalGateway
import app.hapi.companion.feature.terminal.TerminalScreen
import app.hapi.companion.feature.terminal.TerminalViewModel
import app.hapi.data.auth.AuthTerminalReason
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.protocol.wire.PasskeySummary
import app.hapi.protocol.wire.SessionRestartAllRequest
import app.hapi.protocol.wire.SessionRestartPlanCounts
import app.hapi.protocol.wire.SessionRestartStaleJob
import app.hapi.protocol.wire.SessionRestartCancelResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunStarted
import app.hapi.protocol.wire.SessionListOrder
import kotlinx.serialization.json.JsonObject
import java.util.Base64
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.coroutines.cancellation.CancellationException
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiMotion
import app.hapi.companion.ui.components.ProvideReducedMotion
import app.hapi.companion.ui.components.rememberReducedMotion
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton


object Routes {
    const val HOME = "home"
    const val SHARE = "share/{requestId}"
    fun share(requestId: String) = "share/$requestId"

    /** Read-only chat (B-M2d2). */
    const val CHAT = "chat/{sessionId}?messageId={messageId}&messageQuery={messageQuery}&pendingRequestId={pendingRequestId}&sidebar={sidebar}"

    /**
     * The chat route for [sessionId].
     *
     * [target] is the message / permission card the conversation opens on, and
     * [sidebarHidden] its web `sidebar=hidden` search (`HrefPolicy`'s deep links
     * carry both here, so a link lands where the web's would — and P6z carries
     * it on to every child page of the session, which the web's layout keeps
     * hidden while the reader is inside one).
     */
    fun chat(
        sessionId: String,
        target: ChatOpenTarget? = null,
        sidebarHidden: Boolean = false,
    ): String {
        val destination = target?.normalized()
        val params = buildList {
            destination?.messageId?.let { id ->
                add("messageId=${encodeChatArgument(id)}")
                // `normalized()` only keeps a message id together with its query.
                add("messageQuery=${encodeChatArgument(checkNotNull(destination.messageQuery))}")
            }
            destination?.pendingRequestId?.let { add("pendingRequestId=${encodeChatArgument(it)}") }
            if (sidebarHidden) add("sidebar=${app.hapi.protocol.markdown.SIDEBAR_HIDDEN}")
        }
        val base = "chat/$sessionId"
        return if (params.isEmpty()) base else "$base?${params.joinToString("&")}"
    }

    // StringType reserves the literal "null". Padding survives its parser and
    // is then stripped by target normalization, preserving a search for “null”.
    private fun encodeChatArgument(value: String): String = Uri.encode(if (value == "null") "$value " else value)

    /**
     * Session files browser (B-M4c): Changes / Browse / Search tabs.
     *
     * P6z: every child page of a session carries the chat's `sidebar=hidden`
     * search too. On the web the rail's fold is the layout's state and survives a
     * child navigation (the layout rewrites the URL so a reload keeps it); here
     * the route is the state, so the search rides along
     * ([app.hapi.companion.feature.home.foldsWideWorkspaceSidebar]).
     */
    const val FILES = "chat/{sessionId}/files?sidebar={sidebar}"

    /** Interactive session shell terminal over `/terminal` Socket.IO namespace. */
    const val TERMINAL = "chat/{sessionId}/terminal?sidebar={sidebar}"

    fun terminal(sessionId: String, sidebarHidden: Boolean = false) =
        sidebarQuery("chat/$sessionId/terminal", sidebarHidden)

    fun files(sessionId: String, sidebarHidden: Boolean = false) =
        sidebarQuery("chat/$sessionId/files", sidebarHidden)

    /** [base] plus the web `sidebar=hidden` search, when the rail is folded. */
    private fun sidebarQuery(base: String, sidebarHidden: Boolean): String =
        if (sidebarHidden) "$base?sidebar=${app.hapi.protocol.markdown.SIDEBAR_HIDDEN}" else base

    /**
     * File viewer (B-M4c). `path` is base64url (no padding) so slashes and
     * specials survive the route pattern — the web twin does the same
     * (`encodeBase64` in `files.tsx`). `staged` picks the diff side, `mode`
     * (`diff`/`file`) the initial mode, `line` a citation line hint.
     */
    const val FILE_VIEWER =
        "chat/{sessionId}/file?path={path}&staged={staged}&mode={mode}&line={line}&sidebar={sidebar}"

    fun fileViewer(
        sessionId: String,
        path: String,
        staged: Boolean? = null,
        mode: String? = null,
        line: Int? = null,
        sidebarHidden: Boolean = false,
    ): String = buildString {
        append("chat/").append(sessionId).append("/file?path=").append(encodeFilePath(path))
        staged?.let { append("&staged=").append(it) }
        mode?.let { append("&mode=").append(it) }
        line?.let { append("&line=").append(it) }
        if (sidebarHidden) append("&sidebar=").append(app.hapi.protocol.markdown.SIDEBAR_HIDDEN)
    }

    fun encodeFilePath(path: String): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(path.toByteArray(Charsets.UTF_8))

    fun decodeFilePath(encoded: String): String? = try {
        String(Base64.getUrlDecoder().decode(encoded), Charsets.UTF_8)
    } catch (_: IllegalArgumentException) {
        null
    }

    /** Per-session scratchlist workbench (B-M4d), pushed above its chat. */
    const val SCRATCHLIST = "chat/{sessionId}/scratchlist"

    fun scratchlist(sessionId: String) = "chat/$sessionId/scratchlist"

    /** Workspace browser entry from Home; distinct from a chat's file view. */
    const val BROWSE = "browse"

    /** New-session form (B-M3d); optional machine and directory preselect, and the session rail's fold (P6z). */
    const val NEW_SESSION = "newSession?machineId={machineId}&directory={directory}&sidebar={sidebar}"

    fun newSession(
        machineId: String? = null,
        directory: String? = null,
        sidebarHidden: Boolean = false,
    ): String {
        val params = buildList {
            if (machineId != null) add("machineId=${Uri.encode(machineId)}")
            if (directory != null) add("directory=${Uri.encode(directory)}")
            if (sidebarHidden) add("sidebar=${app.hapi.protocol.markdown.SIDEBAR_HIDDEN}")
        }
        return if (params.isEmpty()) "newSession" else "newSession?${params.joinToString("&")}"
    }

    /** Nested pairing graph (landing ⇄ scan ⇄ manual share one ViewModel). */
    const val PAIRING = "pairing"
    const val PAIRING_LANDING = "pairing/landing"
    const val PAIRING_SCAN = "pairing/scan"
    const val PAIRING_MANUAL = "pairing/manual"
    const val PAIRING_PASSKEY = "pairing/passkey"

    /**
     * Settings hub (category directory) + flat subpage routes (B-M4e → P2
     * hub IA). Usage/Storage are owner-only dashboards reached straight from
     * the hub rows; General holds the uncategorized items.
     */
    const val SETTINGS = "settings"
    const val SETTINGS_GENERAL = "settings/general"
    const val SETTINGS_USAGE = "settings/usage"
    const val SETTINGS_STORAGE = "settings/storage"
    const val SETTINGS_PASSKEYS = "settings/passkeys"
    const val SETTINGS_CHAT = "settings/chat"
    const val SETTINGS_SHORTCUTS = "settings/shortcuts"
    const val SETTINGS_VOICE = "settings/voice"
    const val SETTINGS_VOICE_VOICES = "settings/voice/voices"
    const val SETTINGS_VOICE_ADVANCED = "settings/voice/advanced"
    const val SETTINGS_MODELS = "settings/models"
    const val SETTINGS_DISPLAY = "settings/display"
    const val SETTINGS_MACHINES = "settings/machines"
    const val SETTINGS_ABOUT = "settings/about"
}

/**
 * Root navigation: `pairing` (start when no active hub) ⇄ `home` (session
 * list) → `chat/{sessionId}`. Reacts to the graph's cross-cutting flows —
 * terminal auth events and active-hub removal route back to pairing (with an
 * explanatory banner), pending `hapicompanion://bind` deep links route to the
 * pairing confirm card, and a hub switch pops any open chat (its session
 * belongs to the previous hub).
 */
@Composable
fun HapiNavigation() {
    val graph = LocalAppGraph.current
    val ready by graph.ready.collectAsState()
    if (!ready) {
        // Sub-frame gap while the persisted hub roster loads.
        Surface(modifier = Modifier.fillMaxSize()) {}
        return
    }

    val navController = rememberNavController()
    val registryState by graph.hubRegistry.state.collectAsState()
    val displaySettings by graph.displayPrefs.settings.collectAsState(initial = app.hapi.companion.feature.settings.DisplaySettings())
    val activeHubGraph by graph.activeHubGraph.collectAsState()
    val shares by graph.shareInbox.batches.collectAsState()
    val pendingShare = shares.firstOrNull()
    val shareIntakeFailed by graph.shareIntakeFailed.collectAsState()
    val currentEntry by navController.currentBackStackEntryAsState()
    val navigationScope = rememberCoroutineScope()
    val composedChat = remember { mutableStateOf<ComposedChat?>(null) }

    fun openChatFromHub(
        source: HubGraph,
        sessionId: String,
        target: ChatOpenTarget? = null,
        options: NavOptionsBuilder.() -> Unit = {},
    ) {
        if (graph.hubRegistry.activeHubUrl != source.hubUrl || graph.activeHubGraph.value !== source) return
        navController.navigateHubChat(source.hubUrl, sessionId, target, options)
    }

    val startDestination = remember {
        if (graph.hubRegistry.activeHubUrl == null) Routes.PAIRING else Routes.HOME
    }

    // Silent re-auth gave up for good: back to pairing, with the reason.
    val terminalContext = LocalContext.current
    LaunchedEffect(navController, terminalContext) {
        graph.authTerminals.collect { terminal ->
            if (terminal.hubUrl == graph.hubRegistry.activeHubUrl) {
                graph.pairingNotice.value = terminalContext.getString(terminalNoticeRes(terminal.reason))
                navController.navigateClearingBackStack(Routes.PAIRING)
            }
        }
    }

    // A bind deep link arrived (cold start or onNewIntent): surface the
    // pairing screen; the landing destination consumes the link itself.
    val pendingBind by graph.pendingBindLink.collectAsState()
    LaunchedEffect(pendingBind) {
        if (pendingBind != null) {
            navController.navigateClearingBackStack(Routes.PAIRING)
        }
    }

    // A push notification was tapped (B-M4a): switch to EXTRA_HUB_URL when
    // supplied and paired (preventing multi-hub mixups), then open that
    // session's chat over home while tap-time prefetch runs in parallel.
    val pendingOpenSession by graph.pendingOpenSessionId.collectAsState()
    val pendingOpenHubUrl by graph.pendingOpenSessionHubUrl.collectAsState()
    LaunchedEffect(pendingOpenSession, pendingOpenHubUrl, registryState.activeHubUrl, activeHubGraph) {
        val sessionId = pendingOpenSession ?: return@LaunchedEffect
        val targetHubUrl = pendingOpenHubUrl
            ?.takeIf { it.isNotBlank() }
            ?.let { app.hapi.data.auth.HubUrls.normalize(it) ?: it }
        if (targetHubUrl != null && targetHubUrl in registryState.hubs) {
            if (registryState.activeHubUrl != targetHubUrl) {
                graph.hubRegistry.setActiveHub(targetHubUrl)
                return@LaunchedEffect
            }
            if (activeHubGraph?.hubUrl != targetHubUrl) return@LaunchedEffect
        }
        graph.pendingOpenSessionId.value = null
        graph.pendingOpenSessionHubUrl.value = null
        graph.hubRegistry.activeHubUrl?.let { hubUrl ->
            navController.navigateHubChat(hubUrl, sessionId) {
                // Keep the stack shallow: back always lands on the list.
                popUpTo(Routes.HOME)
                launchSingleTop = true
            }
        }
    }

    HandleActiveHubNavigation(navController, registryState.activeHubUrl)

    // Pending payloads outlive pairing and HubGraph replacement. A target is
    // persisted before navigation, so process restoration follows the same path.
    LaunchedEffect(pendingShare?.id, pendingShare?.target, shares.size, currentEntry, activeHubGraph, registryState.activeHubUrl) {
        val share = pendingShare ?: return@LaunchedEffect
        if (shares.size > 1 || currentEntry == null) return@LaunchedEffect
        if (currentEntry?.destination?.hierarchy?.any { it.route == Routes.PAIRING } == true) return@LaunchedEffect
        val hubUrl = registryState.activeHubUrl
        if (hubUrl == null) {
            navController.navigateClearingBackStack(Routes.PAIRING)
            return@LaunchedEffect
        }
        val target = share.target
        if (target != null) {
            if (target.hubUrl !in registryState.hubs) {
                graph.runShareAction { graph.shareInbox.clearTarget(share.id) }
                return@LaunchedEffect
            }
            if (hubUrl != target.hubUrl) {
                graph.hubRegistry.setActiveHub(target.hubUrl)
                return@LaunchedEffect
            }
            if (activeHubGraph?.hubUrl != hubUrl) return@LaunchedEffect
            val current = currentEntry
            if (current != null && current.arguments?.getString("sessionId") == target.sessionId &&
                (current.destination.route != Routes.CHAT || current.isChatFromHub(hubUrl))
            ) return@LaunchedEffect
            // In particular, return to the very same chat holder when sharing
            // to the chat that was already open: preserve its attachment tray.
            val chatRoute = Routes.chat(target.sessionId)
            val existing = runCatching { navController.getBackStackEntry(chatRoute) }.getOrNull()
            if (existing?.isChatFromHub(hubUrl) != true || !navController.popBackStack(chatRoute, inclusive = false)) {
                navController.navigateHubChat(hubUrl, target.sessionId) {
                    popUpTo(Routes.HOME)
                    launchSingleTop = true
                }
            }
        } else if (graph.pendingNewSessionShareBatchId.value == share.id &&
            currentEntry?.destination?.route == Routes.NEW_SESSION
        ) {
            // The batch is routed through the new-session form (web
            // `?shareTransferId=`): the picker armed it, so this effect must
            // not yank the user back to the picker while the form is open.
            // Leaving the form any other way (system back, navigation) falls
            // through and re-surfaces the picker, like any unbound batch.
            return@LaunchedEffect
        } else if (currentEntry?.destination?.route != Routes.SHARE ||
            currentEntry?.arguments?.getString("requestId") != share.id) {
            graph.runShareAction {
                composedChat.value?.takeIf { it.hubUrl == hubUrl }?.viewModel?.persistComposerDraft()
            }
            navController.navigate(Routes.share(share.id)) {
                if (currentEntry?.destination?.route == Routes.SHARE) popUpTo(Routes.SHARE) { inclusive = true }
                launchSingleTop = true
            }
        }
    }

    if (shareIntakeFailed) {
        HapiAlertDialog(
            onDismissRequest = { graph.shareIntakeFailed.value = false },
            title = { Text(stringResource(R.string.share_error_title)) },
            text = { Text(stringResource(R.string.share_receive_failed)) },
            confirmButton = {
                HapiDialogConfirmButton(stringResource(R.string.share_ok), onClick = { graph.shareIntakeFailed.value = false })
            },
        )
    } else if (shares.size > 1) {
        HapiAlertDialog(
            onDismissRequest = { navigationScope.launch { graph.runShareAction {
                shares.firstOrNull()?.let { graph.shareInbox.keepOnly(it.id) }
            } } },
            title = { Text(stringResource(R.string.share_replace_title)) },
            text = { Text(stringResource(R.string.share_replace_message)) },
            confirmButton = {
                HapiDialogConfirmButton(stringResource(R.string.share_replace_current), onClick = {
                    navigationScope.launch { graph.runShareAction {
                        shares.lastOrNull()?.let { graph.shareInbox.keepOnly(it.id) }
                    } }
                })
            },
            dismissButton = {
                HapiDialogDismissButton(stringResource(R.string.share_keep_current), onClick = {
                    navigationScope.launch { graph.runShareAction {
                        shares.firstOrNull()?.let { graph.shareInbox.keepOnly(it.id) }
                    } }
                })
            },
        )
    }

    // The pages, composed under the app's toasts: every page shows into the one strip, drawn over them (web
    // `ToastProvider` + `ToastContainer`), and a toast the hub pushes is heard here, wherever the user is.
    val density = LocalDensity.current
    val windowInfo = LocalWindowInfo.current
    val screenWidthDp = with(density) { windowInfo.containerSize.width.toDp().value.toInt() }
    val wideFilesAvailable = app.hapi.companion.feature.home.isWideFilesPanelAvailable(screenWidthDp)
    val currentRoute = currentEntry?.destination?.route
    val wideSettingsCategory = settingsCategoryRoute(currentRoute).takeIf { isWideSettings(screenWidthDp) }
    val wideHubUrl = registryState.activeHubUrl
    // Web `router.tsx`: the session list is the rail in the wide workspace and
    // every hub page under it keeps that rail. The wide settings rail is a
    // separate arrangement (branched below).
    //
    // P6y: the conversation's own `sidebar=hidden` search folds the rail away —
    // `shouldShowSessionSidebar` on the web, where a chat-focused URL keeps the
    // rail hidden across reloads. The page then takes the row, with a control
    // that puts the rail back (and writes that back into the route).
    //
    // P6z: not the chat alone. The web's fold is the layout's state, so the
    // session's files, one file, its terminal and the new-session form all stay
    // folded too; each carries the search on its own route here, and this reads
    // whichever page is up.
    val wideSidebarFolded = app.hapi.companion.feature.home.foldsWideWorkspaceSidebar(
        currentRoute,
        currentEntry?.sidebarHidden() == true,
    )
    // The arrangement (rail + page + files column) and the rail inside it are two
    // decisions: folding the rail away keeps the page in the wide workspace, so
    // the files column can still open beside it (web hides the `<nav>` and keeps
    // the panel `<aside>`).
    val wideWorkspacePage = activeHubGraph != null &&
        wideHubUrl != null &&
        app.hapi.companion.feature.home.livesInWideWorkspace(screenWidthDp, currentRoute)
    val showWideSidebar = wideWorkspacePage && !wideSidebarFolded
    val rootStoreOwner = checkNotNull(LocalViewModelStoreOwner.current)
    val openChatId by graph.openChatSessionId.collectAsState()
    var wideFilesSessionId by rememberSaveable { mutableStateOf<String?>(null) }
    // The file open inside the third column (web: `files` ⇄ `file` in the same
    // panel `<aside>`), never a full-pane route.
    // Web keeps the open file in the route (`files` ⇄ `file` inside the same
    // `<aside>`); here it is route-scoped state, saved with the process so a
    // recreation lands in the same column, at the same file.
    var widePreview by rememberSaveable(stateSaver = WideFilesPanelPreviewSaver) {
        mutableStateOf<WideFilesPanelPreview?>(null)
    }
    // True when the column was opened by the chat's own citation rather than by
    // its browser: back then leaves the column for the chat
    // (`widePanelBackFrom`), because the reader never visited a browser.
    var widePanelFromChat by rememberSaveable { mutableStateOf(false) }
    // The one place a page moves to a newer session id: the chat reports a
    // supersession through its events, and the pages that hang off the session —
    // the files browser, the file viewer, the terminal — through their own view
    // models (`SessionFollow`, reading `metadata.supersededBySessionId`). One
    // move, one navigation: those pages are composed together while a push
    // animates (and the wide workspace keeps the chat under the files column), so
    // the second report of the same transition is dropped rather than jumping
    // twice (web `SessionDetailRoute`: one `navigate(replace: true)` per observed
    // transition).
    val followedSessions = remember { SupersededSessionFollow() }
    fun followSupersededSession(source: HubGraph, fromSessionId: String, toSessionId: String) {
        if (fromSessionId == toSessionId) return
        if (graph.hubRegistry.activeHubUrl != source.hubUrl || graph.activeHubGraph.value !== source) return
        // This id has already been handed over once; a page being popped (or its
        // sibling still on screen) must not push a second conversation.
        if (!followedSessions.claim(fromSessionId, toSessionId)) return
        // The wide workspace's files column, and the file open inside it, belong
        // to the session they were opened for: they move with it instead of
        // closing (the web keeps its panel `<aside>` on the same route).
        if (wideFilesSessionId == fromSessionId) wideFilesSessionId = toSessionId
        widePreview?.takeIf { it.sessionId == fromSessionId }?.let { widePreview = it.copy(sessionId = toSessionId) }
        navController.replaceSessionPagesWithChat(source.hubUrl, toSessionId)
    }
    // The wide workspace's rails, dragged (web `useSidebarResize`: 280–600 for the
    // session rail, 320–900 for the files panel). The width lives here, above the
    // layout, so a window resize does not lose it, and is written to DataStore
    // once per gesture — the web writes localStorage when the drag ends too, and
    // app-wide rather than per hub.
    val paneWidthContext = LocalContext.current.applicationContext
    val paneWidthPrefs = remember(paneWidthContext) {
        app.hapi.companion.di.WidePaneWidthPrefs(paneWidthContext.hapiDataStore)
    }
    val paneWidths = remember(paneWidthPrefs) {
        app.hapi.companion.feature.home.WidePaneWidthsState(
            onPersist = { side, widthDp ->
                navigationScope.launch { paneWidthPrefs.setWidth(side, widthDp) }
            },
        )
    }
    LaunchedEffect(paneWidths, paneWidthPrefs) {
        // What was dragged last time; absent widths keep the breakpoint's pair.
        paneWidthPrefs.sidebarWidth.first()?.let { paneWidths.restore(app.hapi.companion.feature.home.WidePaneSide.SIDEBAR, it) }
        paneWidthPrefs.filesPanelWidth.first()?.let { paneWidths.restore(app.hapi.companion.feature.home.WidePaneSide.FILES_PANEL, it) }
    }
    LaunchedEffect(openChatId, wideFilesAvailable, currentRoute) {
        if (!wideFilesAvailable || currentRoute != Routes.CHAT || wideFilesSessionId != openChatId) {
            wideFilesSessionId = null
            widePreview = null
            widePanelFromChat = false
        }
    }
    // A page of its own (chat ⇄ files ⇄ terminal) leaves the preview behind: it
    // belongs to the session list column the user was on.
    LaunchedEffect(currentEntry) {
        widePreview = null
        widePanelFromChat = false
    }

    // ------------------------------------------------------ SPA deep links --
    // A resolved web SPA link (`HrefPolicy.Navigate`) is the web router's job,
    // done here: `/files` and `/file` land in the third column while the window
    // has room for it (web renders both in the panel `<aside>`) and as their own
    // page on a narrower one, and a chat link keeps the search it carried —
    // `sidebar=hidden`, `messageId`/`messageQuery`, `pendingRequestId`.
    //
    // The column is opened as *state* (`wideFilesSessionId`), never as a route:
    // the P6x back-press rule gives the column the only claim on a press while
    // it is up, so opening it must not also push a destination that would take
    // the same press away.
    var pendingWideColumnSession by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingWideColumnPath by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingWideColumnStaged by rememberSaveable { mutableStateOf<String?>(null) }

    fun applyPendingWideColumn() {
        val sessionId = pendingWideColumnSession ?: return
        wideFilesSessionId = sessionId
        val path = pendingWideColumnPath
        widePreview = path?.let {
            WideFilesPanelPreview(sessionId, it, pendingWideColumnStaged?.toBooleanStrictOrNull())
        }
        widePanelFromChat = true
        pendingWideColumnSession = null
        pendingWideColumnPath = null
        pendingWideColumnStaged = null
    }

    fun openWideFilesColumn(
        source: HubGraph,
        route: app.hapi.companion.feature.home.WideSessionRoute,
    ) {
        if (graph.hubRegistry.activeHubUrl != source.hubUrl || graph.activeHubGraph.value !== source) return
        pendingWideColumnSession = route.sessionId
        pendingWideColumnPath = route.encodedPath?.let(Routes::decodeFilePath)
        pendingWideColumnStaged = route.staged?.toString()
        if (currentRoute == Routes.CHAT && openChatId == route.sessionId) {
            // Already on that conversation: the column opens where it stands.
            applyPendingWideColumn()
        } else {
            openChatFromHub(source, route.sessionId) {
                popUpTo(Routes.HOME)
                launchSingleTop = true
            }
        }
    }

    // The column's request waits for its conversation: `openChatId` follows the
    // chat page, which the navigation above is still opening.
    LaunchedEffect(openChatId, currentRoute, pendingWideColumnSession) {
        if (pendingWideColumnSession != null && currentRoute == Routes.CHAT && openChatId == pendingWideColumnSession) {
            applyPendingWideColumn()
        }
    }

    // Kept fresh for the movable host (which freezes its captures).
    val navOpenSpaRoute = rememberUpdatedState(
        newValue = { source: HubGraph, target: String ->
            if (graph.hubRegistry.activeHubUrl == source.hubUrl && graph.activeHubGraph.value === source) {
                when (
                    val destination = app.hapi.companion.feature.home.wideRouteDestination(
                        wideFilesPanel = app.hapi.companion.feature.home.isWideFilesPanelAvailable(screenWidthDp),
                        target = target,
                    )
                ) {
                    is app.hapi.companion.feature.home.WideRouteDestination.Column ->
                        openWideFilesColumn(source, destination.route)
                    is app.hapi.companion.feature.home.WideRouteDestination.Page -> {
                        val parsed = app.hapi.companion.feature.home.parseWideSessionRoute(destination.route)
                        val chatTarget = chatOpenTargetOf(destination.route)
                        if (parsed != null && parsed.page == app.hapi.companion.feature.home.WideSessionPage.CHAT) {
                            // A link into a conversation opens that conversation —
                            // and, when it names a message or a permission card,
                            // pushes an entry that opens on it (web: one URL, one
                            // navigation; the chat's `initialTarget` consumes it).
                            navController.navigateHubChat(source.hubUrl, parsed.sessionId, chatTarget) {
                                launchSingleTop = true
                            }
                        } else {
                            navController.navigate(destination.route) { launchSingleTop = true }
                        }
                    }
                }
            }
        },
    )
    // Every export entry reads its support from the local `hubGraph` in its
    // destination, never an outer value captured across a hub swap; the list,
    // sidebar and chat subtrees are keyed on the graph so an open dialog goes
    // with the fetcher that opened it.

    AppToasts(navController, activeHubGraph) {
    // The pages live in one movable slot: the phone stack, the wide workspace
    // (sidebar + page + files panel) and the wide settings rail each call the
    // same content, so moving the host between arrangements carries its back
    // stack and in-flight transitions instead of rebuilding it. The content is
    // captured once (that is what makes the slot stable), so the few plain
    // values it needs to stay current are handed to it as `rememberUpdatedState`
    // (a `remember { movableContentOf { ... } }` freezes its captures).
    val navRoute = rememberUpdatedState(currentEntry?.destination?.route)
    val navWideWorkspace = rememberUpdatedState(
        app.hapi.companion.feature.home.isWideWorkspace(screenWidthDp),
    )
    val navWideFilesPanel = rememberUpdatedState(
        app.hapi.companion.feature.home.isWideFilesPanelAvailable(screenWidthDp),
    )
    val navHostSlot = remember { movableContentOf<Modifier> { navModifier ->
    // P6f: the device's "Remove animations" reaches every page below this
    // point through LocalReducedMotion; a push then lands in one frame.
    ProvideReducedMotion {
    val reduced = rememberReducedMotion()
    NavHost(
        navController = navController,
        startDestination = startDestination,
        modifier = navModifier,
        enterTransition = { HapiMotion.pushEnter(reduced) },
        exitTransition = { HapiMotion.pushExit(reduced) },
        popEnterTransition = { HapiMotion.popEnter(reduced) },
        popExitTransition = { HapiMotion.popExit(reduced) },
    ) {
        composable(Routes.SHARE, arguments = listOf(navArgument("requestId") { type = NavType.StringType })) { entry ->
            val batch = shares.find { it.id == entry.arguments?.getString("requestId") } ?: return@composable
            val hubGraph = activeHubGraph?.takeIf { it.hubUrl == registryState.activeHubUrl } ?: return@composable
            val holder = viewModel<ShareViewModelHolder>(factory = viewModelFactory { ShareViewModelHolder() })
            val models = holder.forHub(hubGraph)
            val selection by models.target.state.collectAsState()
            LaunchedEffect(selection.resolvedSessionId, batch.id, hubGraph) {
                val sessionId = selection.resolvedSessionId ?: return@LaunchedEffect
                if (graph.hubRegistry.activeHubUrl != hubGraph.hubUrl || graph.activeHubGraph.value !== hubGraph) return@LaunchedEffect
                try {
                    graph.shareInbox.setTarget(batch.id, ShareTarget(hubGraph.hubUrl, sessionId))
                    models.target.consumed()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    graph.shareIntakeFailed.value = true
                }
            }
            ShareScreen(
                batch = batch, hubUrl = hubGraph.hubUrl, pairedHubs = registryState.hubs,
                sessions = models.sessions, target = models.target,
                onSwitchHub = { hub -> navigationScope.launch { graph.hubRegistry.setActiveHub(hub) } },
                onRetryFile = { id -> navigationScope.launch { graph.runShareAction { graph.shareInbox.retry(batch.id, id) } } },
                onRemoveFile = { id -> navigationScope.launch { graph.runShareAction { graph.shareInbox.removeFile(batch.id, id) } } },
                onCancel = { navigationScope.launch { graph.runShareAction {
                    graph.shareInbox.discard(batch.id)
                    graph.pendingNewSessionShareBatchId.value = null
                    navController.popBackStack()
                } } },
                // Web "+ new session": the transfer id rides the route; only a
                // successful spawn may bind the batch (Route creation does not
                // bind it — see NEW_SESSION's onCreated).
                onNewSession = { batchId ->
                    graph.pendingNewSessionShareBatchId.value = batchId
                    navController.navigate(Routes.newSession(sidebarHidden = navController.currentSidebarHidden())) {
                        launchSingleTop = true
                    }
                },
            )
        }
        composable(Routes.HOME) {
            val activeHubUrl = registryState.activeHubUrl ?: return@composable
            val hubGraph = activeHubGraph ?: return@composable
            val scope = rememberCoroutineScope()
            if (navWideWorkspace.value) {
                // Web `SessionsIndexPage` (`router.tsx:505-532`): the empty pane
                // offers new-session and, when this hub has a machine with a
                // workspace root, the directory browser — the same gate the
                // phone list and the wide sidebar read (`canBrowseDirectories`),
                // so no arrangement offers an entry the others hide.
                val machines by hubGraph.machineStore.machines.collectAsState()
                app.hapi.companion.feature.home.WideEmptySessionPane(
                    onNewSession = {
                        navController.navigate(Routes.newSession(sidebarHidden = navController.currentSidebarHidden()))
                    },
                    onBrowse = if (canBrowseDirectories(machines)) {
                        { navController.navigate(Routes.BROWSE) { launchSingleTop = true } }
                    } else null,
                )
            } else {
                val holder = viewModel<SessionListViewModelHolder>(
                    viewModelStoreOwner = rootStoreOwner,
                    key = "sessions",
                    factory = viewModelFactory { SessionListViewModelHolder() },
                )
                // The key (not just the graph read) rebuilds the list, its
                // long-press menu and any open export dialog together on a hub
                // swap — the old hub's fetcher cannot finish a row the new
                // hub is showing.
                key(hubGraph) {
                    val listModel = holder.forHub(
                        hubGraph,
                        graph.sessionListOrderPrefs,
                        graph.displayPrefs,
                        graph.sessionGroupCollapsePrefs,
                        graph.sessionGroupDisplayPrefs,
                    )
                    val machines by listModel.machinesList.collectAsState()
                    HomeScreen(
                        viewModel = listModel,
                        activeHubUrl = activeHubUrl,
                        pairedHubs = registryState.hubs,
                        onSwitchHub = { hub -> scope.launch { graph.hubRegistry.setActiveHub(hub) } },
                        onPairAnotherHub = { navController.navigate(Routes.PAIRING) },
                        onSignOut = { scope.launch { graph.signOut(activeHubUrl) } },
                        onOpenSession = { sessionId, target -> openChatFromHub(hubGraph, sessionId, target) },
                        statusStackMode = displaySettings.statusStackMode,
                        onBrowse = if (canBrowseDirectories(machines)) {
                            { navController.navigate(Routes.BROWSE) { launchSingleTop = true } }
                        } else null,
                        onNewSession = {
                        navController.navigate(Routes.newSession(sidebarHidden = navController.currentSidebarHidden()))
                    },
                        onNewSessionInGroup = { machineId, directory ->
                            navController.navigate(
                                Routes.newSession(
                                    machineId = machineId,
                                    directory = directory,
                                    sidebarHidden = navController.currentSidebarHidden(),
                                ),
                            )
                        },
                        onOpenSettings = { navController.navigate(Routes.SETTINGS) },
                        connectionChrome = hubGraph.connectionChrome,
                        runnerSkewChrome = hubGraph.runnerSkewChrome,
                        sessionExport = hubGraph.sessionExportSupport,
                        fuePrefs = graph.fuePrefs,
                        // An active row's restart from its long-press menu (web `useSessionRestart`), and the run it
                        // stands down for.
                        restartSession = hubGraph.session.api::restartSession,
                        currentRestartRun = hubGraph.session.api::getCurrentSessionRestartRun,
                    )
                    SessionListForkHost(listModel) { openChatFromHub(hubGraph, it) }
                }
            }
        }

        composable(Routes.BROWSE) {
            val hubGraph = activeHubGraph ?: return@composable
            key(hubGraph) {
                HomeBrowseRoute(
                    hubGraph = hubGraph,
                    graph = graph,
                    onBack = { navController.popBackStack() },
                    onStart = { machineId, path ->
                        navController.navigate(
                            Routes.newSession(machineId, path, sidebarHidden = navController.currentSidebarHidden()),
                        ) { launchSingleTop = true }
                    },
                )
            }
        }

        composable(Routes.SETTINGS) {
            val hubGraph = activeHubGraph?.takeIf { it.hubUrl == registryState.activeHubUrl } ?: return@composable
            if (LocalWideSettings.current) {
                SettingsDisplayRoute(graph, hubGraph, onBack = { navController.popBackStack() })
                return@composable
            }
            val holder = viewModel<SettingsViewModelHolder>(
                key = "settings:${hubGraph.hubUrl}",
                factory = viewModelFactory { SettingsViewModelHolder(graph, hubGraph, probeHealth = false) },
            )
            SettingsHubScreen(
                viewModel = holder.viewModel,
                onOpenCategory = { route -> navController.navigate(route) },
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_GENERAL) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<SettingsViewModelHolder>(
                key = "settingsGeneral:${hubGraph.hubUrl}",
                factory = viewModelFactory { SettingsViewModelHolder(graph, hubGraph) },
            )
            SettingsGeneralScreen(
                viewModel = holder.viewModel,
                onOpenMachines = { navController.navigate(Routes.SETTINGS_MACHINES) },
                onOpenVoice = { navController.navigate(Routes.SETTINGS_VOICE) },
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_CHAT) {
            val hubGraph = activeHubGraph ?: return@composable
            // Same app-wide-prefs subpage shape as Display (per-hub key only
            // so a hub swap rebuilds the holder from DataStore).
            val holder = viewModel<ChatSettingsViewModelHolder>(
                key = "settingsChat:${'$'}{hubGraph.hubUrl}",
                factory = viewModelFactory { ChatSettingsViewModelHolder(graph) },
            )
            SettingsChatScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_SHORTCUTS) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<ShortcutsViewModelHolder>(
                key = "settingsShortcuts:${'$'}{hubGraph.hubUrl}",
                factory = viewModelFactory { ShortcutsViewModelHolder(graph) },
            )
            SettingsShortcutsScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_MACHINES) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<MachinesViewModelHolder>(
                key = "settingsMachines:${hubGraph.hubUrl}",
                factory = viewModelFactory { MachinesViewModelHolder(hubGraph) },
            )
            var modelConfigStates by remember(hubGraph) { mutableStateOf(emptyMap<String, String>()) }
            // Web `getNamespaceFromToken(token) === 'default'`: the restart controls are the owner's alone.
            var isOwner by remember(hubGraph) { mutableStateOf(false) }
            LaunchedEffect(hubGraph, navRoute.value) {
                if (navRoute.value == Routes.SETTINGS_MACHINES) {
                    modelConfigStates = try {
                        hubGraph.machineModelConfigStates()
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Exception) {
                        // This auxiliary badge is hidden when the query fails (web: no retry).
                        emptyMap()
                    }
                    isOwner = isOwnerNamespace(settingsAuthValue(hubGraph))
                    // A run another page left going in this namespace is one this page keeps watching.
                    holder.viewModel.restart.resumeCurrentRun()
                }
            }
            MachinesScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
                modelConfigStates = modelConfigStates,
                onOpenModelConfig = if (modelConfigStates.isEmpty()) null else {
                    { navController.navigate(Routes.SETTINGS_MODELS) { launchSingleTop = true } }
                },
                isOwner = isOwner,
            )
        }

        composable(Routes.SETTINGS_DISPLAY) {
            val hubGraph = activeHubGraph ?: return@composable
            SettingsDisplayRoute(graph, hubGraph, onBack = { navController.popBackStack() })
        }

        composable(Routes.SETTINGS_ABOUT) {
            val hubGraph = activeHubGraph?.takeIf { it.hubUrl == registryState.activeHubUrl } ?: return@composable
            val backup = remember(hubGraph) { graph.settingsBackupGateway(hubGraph.hubUrl) }
            key(hubGraph) { SettingsAboutScreen(backup, onBack = { navController.popBackStack() }) }
        }

        composable(Routes.SETTINGS_PASSKEYS) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<PasskeysViewModelHolder>(
                key = "settingsPasskeys:${hubGraph.hubUrl}",
                factory = viewModelFactory { PasskeysViewModelHolder(hubGraph) },
            )
            PasskeysScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_MODELS) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<ModelCatalogViewModelHolder>(
                key = "settingsModels:${hubGraph.hubUrl}",
                factory = viewModelFactory { ModelCatalogViewModelHolder(hubGraph) },
            )
            SettingsModelsScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_VOICE) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<VoiceSettingsViewModelHolder>(
                key = "settingsVoice:${hubGraph.hubUrl}",
                factory = viewModelFactory { VoiceSettingsViewModelHolder(graph, hubGraph) },
            )
            SettingsVoiceScreen(
                viewModel = holder.viewModel,
                onOpenVoices = { navController.navigate(Routes.SETTINGS_VOICE_VOICES) },
                onOpenAdvanced = { navController.navigate(Routes.SETTINGS_VOICE_ADVANCED) },
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_VOICE_VOICES) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<VoiceSettingsViewModelHolder>(
                key = "settingsVoice:${hubGraph.hubUrl}",
                factory = viewModelFactory { VoiceSettingsViewModelHolder(graph, hubGraph) },
            )
            SettingsVoiceVoicesScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_VOICE_ADVANCED) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<VoiceSettingsViewModelHolder>(
                key = "settingsVoice:${hubGraph.hubUrl}",
                factory = viewModelFactory { VoiceSettingsViewModelHolder(graph, hubGraph) },
            )
            SettingsVoiceAdvancedScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_USAGE) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<UsageViewModelHolder>(
                key = "settingsUsage:${hubGraph.hubUrl}",
                factory = viewModelFactory { UsageViewModelHolder(hubGraph) },
            )
            UsageScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_STORAGE) {
            val hubGraph = activeHubGraph ?: return@composable
            // Keyed per hub GRAPH (not only URL): a same-URL re-pair (new
            // credentials, e.g. an owner→non-owner namespace change) builds a
            // fresh ViewModel, so a snapshot from the old authorization can
            // never linger as stale `Data` (the URL-only key would reuse it).
            val holder = viewModel<StorageViewModelHolder>(
                key = "settingsStorage:${hubGraph.hubUrl}:${System.identityHashCode(hubGraph)}",
                factory = viewModelFactory { StorageViewModelHolder(hubGraph) },
            )
            StorageScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
                scopeIdentity = hubGraph,
            )
        }

        composable(
            route = Routes.CHAT,
            arguments = chatNavArguments,
        ) { entry ->
            val sessionId = entry.arguments?.getString("sessionId") ?: return@composable
            val hubGraph = activeHubGraph?.takeIf { it.hubUrl == registryState.activeHubUrl } ?: return@composable
            // NavHost can still compose the outgoing chat after the Hub graph
            // swapped. Never build a holder (or fetch a route target) in that Hub.
            if (!entry.isChatFromHub(hubGraph.hubUrl)) return@composable
            if (entry.chatSourceHub() == null) {
                if (navController.currentBackStackEntry !== entry) return@composable
                SideEffect { entry.bindChatSourceHub(hubGraph.hubUrl) }
            }
            val appContext = LocalContext.current.applicationContext
            val routeTarget = entry.chatOpenTarget()

            // Feed the FCM suppress-when-open rule: while this chat is on
            // screen, its session's pushes stay silent (SSE already shows
            // them). The guard on dispose handles enter-before-exit ordering
            // during supersede navigation (chat B composes before A leaves).
            DisposableEffect(sessionId) {
                graph.openChatSessionId.value = sessionId
                onDispose {
                    if (graph.openChatSessionId.value == sessionId) {
                        graph.openChatSessionId.value = null
                    }
                }
            }
            val holder = viewModel<ChatViewModelHolder>(
                key = "chat:${hubGraph.hubUrl}:$sessionId",
                factory = viewModelFactory {
                    ChatViewModelHolder(
                        hubGraph, graph.voicePrefs, graph.dictationPrefs, sessionId, appContext,
                        initialTarget = routeTarget,
                        targetState = routeTarget?.let { entry.savedStateHandle },
                    )
                },
            )
            val targetConsumed by holder.viewModel.initialTargetConsumed.collectAsState()
            LaunchedEffect(entry, currentEntry, targetConsumed) {
                if (routeTarget != null && targetConsumed && graph.activeHubGraph.value === hubGraph) {
                    navController.replaceConsumedChatTarget(entry, sessionId)
                }
            }
            val voiceSettings by graph.voicePrefs.settings.collectAsState(initial = app.hapi.companion.feature.settings.VoiceSettings())
            val chatShortcuts by graph.chatShortcutsPrefs.shortcuts.collectAsState(initial = app.hapi.companion.feature.settings.ChatShortcuts.DEFAULT)
            DisposableEffect(holder) {
                composedChat.value = ComposedChat(hubGraph.hubUrl, holder.viewModel)
                onDispose {
                    if (composedChat.value?.viewModel === holder.viewModel) composedChat.value = null
                }
            }
            // Read the inbox here: the slot's captures are frozen, and a
            // share can arrive while the chat is already open.
            val assignedShare = shares.firstOrNull()
                ?.takeIf { it.target == ShareTarget(hubGraph.hubUrl, sessionId) }
            val preparer = remember(appContext) { AttachmentPreparer(appContext) }
            LaunchedEffect(holder, assignedShare?.id, shares.size) {
                val batch = assignedShare ?: return@LaunchedEffect
                if (shares.size > 1) return@LaunchedEffect
                try {
                    holder.viewModel.importShare(batch, complete = { failure ->
                        if (failure == null) graph.shareInbox.discard(batch.id)
                        else graph.shareInbox.importFailed(batch.id, failure.fileId, failure.status)
                    }) { file ->
                        preparer.prepare(graph.shareInbox.file(batch.id, file.id), file.filename, file.mimeType, file.id)
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    graph.shareIntakeFailed.value = true
                    graph.runShareAction { graph.shareInbox.clearTarget(batch.id) }
                }
            }
            val closeChat: () -> Unit = { navigationScope.launch { graph.runShareAction {
                assignedShare?.let { graph.shareInbox.discard(it.id) }
                navController.popBackStack()
            } } }
            BackHandler(enabled = assignedShare != null, onBack = closeChat)
            // The whole host is keyed by the hub graph, not only the ViewModel:
            // an exit-animation frame can still compose an old chat entry while
            // the active graph has already moved, and the remembered export
            // dialog must go with the entry (and its fetcher) that opened it.
            key(hubGraph) {
                ChatHost(
                    viewModel = holder.viewModel,
                    media = remember(hubGraph, sessionId, appContext) {
                        // The files route this session's workspace is read through: one
                        // gateway per chat, reused by every markdown relative image
                        // (web `ChatMarkdownImage`'s `readSessionFile`).
                        val workspaceFiles = ApiFilesGateway(hubGraph.session.api)
                        val readWorkspaceImageContent: suspend (String) -> String? = { path ->
                            val response = try {
                                workspaceFiles.readFile(sessionId, path)
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (_: Exception) {
                                null
                            }
                            // 404 / not-a-file / a refused read all arrive as `success = false`:
                            // the caller degrades the image to its link.
                            response?.takeIf { it.success }?.content
                        }
                        ChatMedia(
                            imageLoader = hubGraph.imageLoader,
                            generatedImageUrl = { imageId ->
                                hubGraph.generatedImageUrl(sessionId, imageId)
                            },
                            // Non-image generated media (video/audio/file): same
                            // endpoint, same authed client (auth header + silent 401
                            // re-auth + ETag disk cache) as the image loader.
                            fetchGeneratedMedia = { url, imageId, fileName ->
                                fetchGeneratedMediaFile(
                                    hubGraph.session.imageClient,
                                    url,
                                    appContext.cacheDir,
                                    imageId,
                                    fileName,
                                )
                            },
                            // A relative `![](shots/x.png)` is a file in this session's
                            // workspace, not a hub URL: read it and paint the bytes.
                            readWorkspaceImageContent = readWorkspaceImageContent,
                        )
                    },
                    onBack = closeChat,
                    onNavigateToSession = { supersededId ->
                        // Resume/reopen handed the conversation to a different id:
                        // replace this chat entry with the superseding session —
                        // through the one gate, so a files/terminal page that
                        // reports the same transition cannot jump a second time.
                        followSupersededSession(hubGraph, sessionId, supersededId)
                    },
                    dictation = holder.dictation,
                    voiceAssistant = holder.voiceAssistant,
                    voiceInputMode = voiceSettings.voiceMode,
                    chatShortcuts = chatShortcuts,
                    onOpenFiles = {
                        if (navWideFilesPanel.value) {
                            wideFilesSessionId = if (wideFilesSessionId == sessionId) null else sessionId
                            // The header's toggle is the column's own browser.
                            widePanelFromChat = false
                        } else {
                            // P6z: the child page keeps the rail as this chat has
                            // it — the web's fold is layout state and survives the
                            // navigation there.
                            navController.navigate(Routes.files(sessionId, sidebarHidden = entry.sidebarHidden()))
                        }
                    },
                    onOpenFile = { path, line ->
                        // Web `router.tsx:633-672`: with the third column up, the
                        // cited file opens *there* — `files` ⇄ `file` inside the
                        // same panel `<aside>`, chat untouched, nothing pushed.
                        // Below that width it keeps its own full-pane page (the
                        // cited line renders as a hint chip either way — no
                        // per-line highlight, B-M4c trade-off).
                        //
                        // Both guards the panel's own taps use apply here: the
                        // hub that cited the file must still be the active one
                        // (a swap mid-tap must not write a preview into the new
                        // hub's column), and the column must belong to this
                        // session — `panelSessionId` re-checks
                        // `wideFilesSessionId == openChatId` before drawing.
                        val wide = wideChatFileOpen(
                            wideFilesPanel = navWideFilesPanel.value &&
                                graph.hubRegistry.activeHubUrl == hubGraph.hubUrl &&
                                graph.activeHubGraph.value === hubGraph,
                            sessionId = sessionId,
                            path = path,
                        )
                        if (wide != null) {
                            wideFilesSessionId = wide.sessionId
                            widePreview = wide.preview
                            // Nothing was browsed: back leaves the column for
                            // this chat instead of landing in a browser the
                            // reader never saw.
                            widePanelFromChat = true
                        } else {
                            navController.navigate(
                                Routes.fileViewer(
                                    sessionId, path, mode = "file", line = line,
                                    sidebarHidden = entry.sidebarHidden(),
                                ),
                            )
                        }
                    },
                    onOpenScratchlist = { navController.navigate(Routes.scratchlist(sessionId)) },
                    onOpenSession = { targetId, target -> openChatFromHub(hubGraph, targetId, target) },
                    // Web router parity: a markdown link to another page of this app
                    // (`/settings/voice`, `/sessions/<id>/files`, `/browse`, …) is a
                    // push of the app's own route, not an external browser. The
                    // opener keeps what the link carried (P6y): a session's files go
                    // to the third column on a wide window, and a message target or a
                    // folded rail ride the chat route. Same hub-identity guard as the
                    // file links above: a link tapped in the exit animation of the
                    // old hub's chat must not land in the newly-active hub's graph.
                    onOpenSpaRoute = { target -> navOpenSpaRoute.value(hubGraph, target) },
                    onOpenTerminal = {
                        navController.navigate(Routes.terminal(sessionId, sidebarHidden = entry.sidebarHidden()))
                    },
                    // First-sighting acknowledgements (web `useFue`): the composer's
                    // three badges and the rename dialog's title padlock.
                    fuePrefs = graph.fuePrefs,
                    sessionExport = hubGraph.sessionExportSupport,
                    // Web `onShowMoreModels`: the hub owner's model rows lead into the
                    // catalog's tick list *in this conversation* (P6r) — a tick writes the
                    // hub's catalog and this page's picker is asked for its rows again, so
                    // nothing is pushed and the chat stays under it. The hub's own catalog
                    // routes ride on the session's api.
                    modelCatalogApi = hubGraph.session.api,
                    // A session the hub has no record of leaves for the list
                    // (web: `/sessions`, replacing) — the list is HOME here,
                    // whatever was opened on the way to the chat.
                    onSessionNotFound = {
                        navigationScope.launch { graph.runShareAction {
                            assignedShare?.let { graph.shareInbox.discard(it.id) }
                            if (!navController.popBackStack(Routes.HOME, inclusive = false)) navController.popBackStack()
                        } }
                    },
                )
            }
        }

        composable(
            route = Routes.TERMINAL,
            arguments = sessionPageNavArguments,
        ) { entry ->
            val sessionId = entry.arguments?.getString("sessionId") ?: return@composable
            val hubGraph = activeHubGraph?.takeIf { it.hubUrl == registryState.activeHubUrl } ?: return@composable
            val appContext = LocalContext.current.applicationContext
            val holder = viewModel<TerminalViewModelHolder>(
                key = "terminal:${hubGraph.hubUrl}:$sessionId",
                factory = viewModelFactory { TerminalViewModelHolder(hubGraph, sessionId, graph.terminalFontPrefs) },
            )
            // "Quote into the composer" (web `appendTerminalExcerptToComposerDraft`):
            // the excerpt lands in the live composer of the chat entry below this
            // route — same holder key, that entry as owner — never a stale draft,
            // and only when that entry is this session's; without it the
            // affordance hides. Same-hub/session guard, append-only, no send.
            val terminalChatHolder = remember(entry, sessionId, hubGraph.hubUrl) {
                runCatching { navController.getBackStackEntry(Routes.CHAT) }.getOrNull()
                    ?.takeIf { it.arguments?.getString("sessionId") == sessionId && it.isChatFromHub(hubGraph.hubUrl) }
            }?.let { owner ->
                viewModel<ChatViewModelHolder>(
                    viewModelStoreOwner = owner,
                    key = "chat:${hubGraph.hubUrl}:$sessionId",
                    factory = viewModelFactory {
                        val target = owner.chatOpenTarget()
                        ChatViewModelHolder(
                            hubGraph, graph.voicePrefs, graph.dictationPrefs, sessionId, appContext,
                            initialTarget = target,
                            targetState = target?.let { owner.savedStateHandle },
                        )
                    },
                )
            }
            // The hub handed this conversation to a newer id while the shell is
            // open: this route leaves for it (web `SessionDetailRoute`'s replace,
            // old chat included). Reported once, by the view model.
            val terminalFollow by holder.viewModel.followTarget.collectAsState()
            LaunchedEffect(terminalFollow) {
                terminalFollow?.let { followSupersededSession(hubGraph, sessionId, it) }
            }
            TerminalScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
                onAppendToComposer = terminalChatHolder?.let { chat ->
                    { excerpt ->
                        // Same hub-identity guard as the share/chat paths: an
                        // exit-animation frame must not append into a chat
                        // holder of a hub that is no longer active.
                        if (graph.hubRegistry.activeHubUrl == hubGraph.hubUrl &&
                            graph.activeHubGraph.value === hubGraph
                        ) {
                            chat.viewModel.appendComposerParagraph(excerpt)
                            navController.popBackStack()
                        }
                    }
                },
            )
        }

        composable(
            route = Routes.FILES,
            arguments = sessionPageNavArguments,
        ) { entry ->
            val sessionId = entry.arguments?.getString("sessionId") ?: return@composable
            val hubGraph = activeHubGraph ?: return@composable
            val filesContext = LocalContext.current
            val appContext = filesContext.applicationContext
            val sortPrefs = graph.directorySortPrefs
            val tabPrefs = remember(hubGraph) { FilesTabPrefs(filesContext.hapiDataStore) }
            val expandPrefs = remember(hubGraph) { DirectoryExpandPrefs(filesContext.filesDirExpandDataStore) }
            val holder = viewModel<FilesViewModelHolder>(
                key = "files:${hubGraph.hubUrl}:$sessionId",
                factory = viewModelFactory {
                    FilesViewModelHolder(hubGraph, sessionId, filesStrings(filesContext), sortPrefs, tabPrefs, expandPrefs)
                },
            )
            // The page's header is the conversation's own (web `SessionHeader` on the files route), and "add to composer"
            // drops into the live composer: both come from the chat ViewModel of the entry below this route (the
            // scratchlist route's way: same holder key, the chat entry as owner). Only when that entry is this
            // session's; without it the page has a plain header and no such menu item.
            val chatHolder = remember(entry, sessionId, hubGraph.hubUrl) {
                runCatching { navController.getBackStackEntry(Routes.CHAT) }.getOrNull()
                    ?.takeIf { it.arguments?.getString("sessionId") == sessionId && it.isChatFromHub(hubGraph.hubUrl) }
            }?.let { owner ->
                viewModel<ChatViewModelHolder>(
                    viewModelStoreOwner = owner,
                    key = "chat:${hubGraph.hubUrl}:$sessionId",
                    factory = viewModelFactory {
                        val target = owner.chatOpenTarget()
                        ChatViewModelHolder(
                            hubGraph, graph.voicePrefs, graph.dictationPrefs, sessionId, appContext,
                            initialTarget = target,
                            targetState = target?.let { owner.savedStateHandle },
                        )
                    },
                )
            }
            // Only the header of the conversation is read, not its whole state: the conversation may be streaming
            // under this page, and a token should not recompose a list of files.
            val chatModel = chatHolder?.viewModel
            val chatHeader by remember(chatModel) { derivedStateOf { chatModel?.uiState?.value?.header } }
            // Web `SessionChat.tsx:2679` offers the files entry only for a session with a
            // workspace path; a route that arrives anyway (a restored stack, a deep link)
            // keeps its back affordance instead of a page with nothing to list.
            if (chatHeader?.hasWorkspacePath == false) {
                MissingFilesScreen(onBack = { navController.popBackStack() })
                return@composable
            }
            // The session's ⋮ menu and its dialogs (web `files.tsx:554` draws `SessionHeader`,
            // whose `SessionActionMenu` is the one the conversation has). One host for this page,
            // so a dialog it opens survives the page's own reloads; without a conversation under
            // this page there is nobody to wire the menu to — only the page's own actions are left.
            val header = chatHeader
            val sessionActions = rememberSessionActionsState(sessionId)
            val developerMode = if (chatModel != null) chatModel.developerMode.collectAsState().value else false
            val actions: (@Composable () -> Unit)? = if (chatModel != null && header != null) {
                {
                    SessionActionsMenuButton(
                        actions = sessionActions,
                        header = header,
                        sessionExport = hubGraph.sessionExportSupport,
                        developerMode = developerMode,
                        onReopen = chatModel::reopenSession,
                        // The web draws the session's own header on this route (`files.tsx:554`), so the restart row and
                        // its reason are the conversation's, not a copy of them.
                        restart = chatModel.restart.collectAsState().value,
                        onRestart = chatModel::askRestart,
                        onRestartMenuOpen = chatModel::probeRestartRun,
                    )
                    SessionActionsDialogs(
                        actions = sessionActions,
                        viewModel = chatModel,
                        sessionExport = hubGraph.sessionExportSupport,
                        // Same first-sighting badge the conversation's own host draws
                        // (web `SessionHeader` is the one component on both pages).
                        fuePrefs = graph.fuePrefs,
                    )
                }
            } else {
                null
            }
            // Same rule as the terminal's: a conversation handed to a newer id
            // takes this page (and the chat under it) to that id instead of
            // leaving the reader on a session the hub has replaced.
            val filesFollow by holder.viewModel.followTarget.collectAsState()
            LaunchedEffect(filesFollow) {
                filesFollow?.let { followSupersededSession(hubGraph, sessionId, it) }
            }
            FilesScreen(
                viewModel = holder.viewModel,
                header = header,
                hubUrl = hubGraph.hubUrl,
                actions = actions,
                onAddFileToComposer = chatModel?.let { model ->
                    { path ->
                        // The page hands the reference as the web writes it (`formatFileReference`: the path in backticks).
                        model.insertComposerText(path)
                        navController.popBackStack()
                    }
                },
                onBack = { navController.popBackStack() },
                onOpenFile = { path, staged ->
                    // Same browse-origin rule as the phone route: directory/
                    // search rows open content mode; and the hub-identity
                    // guard keeps an exit-animation tap from routing into the
                    // newly-active hub.
                    if (graph.hubRegistry.activeHubUrl == hubGraph.hubUrl &&
                        graph.activeHubGraph.value === hubGraph
                    ) {
                        navController.navigate(
                            Routes.fileViewer(
                                sessionId, path, staged = staged,
                                mode = if (staged == null) "file" else null,
                                sidebarHidden = entry.sidebarHidden(),
                            )
                        )
                    }
                },
            )
        }

        composable(
            route = Routes.FILE_VIEWER,
            arguments = listOf(
                navArgument("sessionId") { type = NavType.StringType },
                navArgument("path") {
                    type = NavType.StringType
                    nullable = true
                    defaultValue = null
                },
                navArgument("staged") {
                    type = NavType.StringType
                    nullable = true
                    defaultValue = null
                },
                navArgument("mode") {
                    type = NavType.StringType
                    nullable = true
                    defaultValue = null
                },
                navArgument("line") {
                    type = NavType.StringType
                    nullable = true
                    defaultValue = null
                },
                sidebarNavArgument,
            ),
        ) { entry ->
            val sessionId = entry.arguments?.getString("sessionId") ?: return@composable
            val hubGraph = activeHubGraph ?: return@composable
            val encodedPath = entry.arguments?.getString("path")
            // A missing/undecodable path keeps the page's back affordance
            // instead of a blank route body (web renders its missing-file
            // notice).
            val path = encodedPath?.let(Routes::decodeFilePath)
            if (path == null) {
                MissingFileViewerScreen(onBack = { navController.popBackStack() })
                return@composable
            }
            val staged = entry.arguments?.getString("staged")?.toBooleanStrictOrNull()
            val mode = when (entry.arguments?.getString("mode")) {
                "diff" -> ViewerMode.DIFF
                "file" -> ViewerMode.FILE
                else -> null
            }
            val line = entry.arguments?.getString("line")?.toIntOrNull()
            val viewerContext = LocalContext.current
            // Workspace root (web `useSession` metadata.path) for the markdown
            // relative-link/image containment checks.
            val workspacePath = remember(hubGraph, sessionId) {
                hubGraph.sessionStore.currentDetail(sessionId)?.metadata?.path
            }
            val holder = viewModel<FileViewerViewModelHolder>(
                key = "file:${hubGraph.hubUrl}:$sessionId:$encodedPath:$staged:$mode",
                factory = viewModelFactory {
                    FileViewerViewModelHolder(
                        hubGraph, sessionId, path, staged, mode, line,
                        fileViewerStrings(viewerContext),
                        workspacePath = workspacePath,
                    )
                },
            )
            // A file is read through its session's workspace: when the hub hands
            // that conversation to a newer id, the viewer follows it like the
            // files page does, whole route replaced.
            val viewerFollow by holder.viewModel.followTarget.collectAsState()
            LaunchedEffect(viewerFollow) {
                viewerFollow?.let { followSupersededSession(hubGraph, sessionId, it) }
            }
            FileViewerScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
                imageLoader = hubGraph.imageLoader,
                // Markdown relative links from this file's preview open the
                // same session's file viewer in content mode (the target is
                // already containment-checked by the ViewModel's resolver).
                // Same hub-identity guard as the chat/share paths: an
                // exit-animation frame of the old hub's viewer must not route
                // a link into the newly-active hub's session.
                onOpenFile = { targetPath ->
                    if (graph.hubRegistry.activeHubUrl == hubGraph.hubUrl &&
                        graph.activeHubGraph.value === hubGraph
                    ) {
                        navController.navigate(
                            Routes.fileViewer(
                                sessionId, targetPath, mode = "file",
                                sidebarHidden = entry.sidebarHidden(),
                            ),
                        )
                    }
                },
            )
        }

        composable(
            route = Routes.SCRATCHLIST,
            arguments = listOf(navArgument("sessionId") { type = NavType.StringType }),
        ) { entry ->
            val sessionId = entry.arguments?.getString("sessionId") ?: return@composable
            val hubGraph = activeHubGraph ?: return@composable
            val appContext = LocalContext.current.applicationContext
            val holder = viewModel<ScratchlistViewModelHolder>(
                key = "scratchlist:${hubGraph.hubUrl}:$sessionId",
                factory = viewModelFactory { ScratchlistViewModelHolder(hubGraph, sessionId, appContext) },
            )
            // P6x C: the hub handed this conversation to a newer id while the
            // workbench is open — a resume, a reopen, a merge. This route leaves
            // for it (web `SessionDetailRoute`'s replace) through the one gate
            // the chat, the files browser, the viewer and the terminal report
            // to: it dedupes the second report of the same transition, and it
            // carries the wide workspace's third column across with the move.
            val scratchFollow by holder.viewModel.followTarget.collectAsState()
            LaunchedEffect(scratchFollow) {
                scratchFollow?.let { followSupersededSession(hubGraph, sessionId, it) }
            }
            // "Send to composer" reuses the chat ViewModel of the entry below
            // this route (same holder key + the chat entry as owner), so the
            // inserted text lands in the live composer state, not a stale
            // draft. Guarded: without a chat below, the affordance hides.
            //
            // The conversation a note is sent into is the one this page is on —
            // or, while a hand-over is being applied, the one it is moving to:
            // the tap must land in the new session's composer, never in the one
            // the hub has just retired.
            val chatSessionId = scratchFollow ?: sessionId
            val chatEntry = remember(entry, chatSessionId, hubGraph.hubUrl) {
                runCatching { navController.getBackStackEntry(Routes.CHAT) }.getOrNull()
                    ?.takeIf { it.arguments?.getString("sessionId") == chatSessionId && it.isChatFromHub(hubGraph.hubUrl) }
            }
            val chatHolder = chatEntry?.let { owner ->
                viewModel<ChatViewModelHolder>(
                    viewModelStoreOwner = owner,
                    key = "chat:${hubGraph.hubUrl}:$chatSessionId",
                    factory = viewModelFactory {
                        val target = owner.chatOpenTarget()
                        ChatViewModelHolder(
                            hubGraph, graph.voicePrefs, graph.dictationPrefs, chatSessionId, appContext,
                            initialTarget = target,
                            targetState = target?.let { owner.savedStateHandle },
                        )
                    },
                )
            }
            ScratchlistScreen(
                viewModel = holder.viewModel,
                media = remember(hubGraph, sessionId) {
                    ScratchlistMedia(hubGraph.imageLoader) { attachmentId ->
                        hubGraph.scratchlistAttachmentUrl(sessionId, attachmentId)
                    }
                },
                onBack = { navController.popBackStack() },
                onSendToComposer = chatHolder?.let { chat ->
                    { scratchEntry ->
                        chat.viewModel.insertComposerText(scratchEntry.text)
                        navController.popBackStack()
                    }
                },
            )
        }

        composable(
            route = Routes.NEW_SESSION,
            arguments = listOf(
                navArgument("machineId") {
                    type = NavType.StringType
                    nullable = true
                    defaultValue = null
                },
                navArgument("directory") {
                    type = NavType.StringType
                    nullable = true
                    defaultValue = null
                },
                sidebarNavArgument,
            ),
        ) { entry ->
            val hubGraph = activeHubGraph ?: return@composable
            val machineId = entry.arguments?.getString("machineId")
            val directory = entry.arguments?.getString("directory")
            val formContext = LocalContext.current
            val holder = viewModel<NewSessionViewModelHolder>(
                key = "newSession:${'$'}{hubGraph.hubUrl}",
                factory = viewModelFactory {
                    NewSessionViewModelHolder(
                        hubGraph, graph.newSessionPrefs, machineId, directory,
                        newSessionStrings(formContext),
                        importStrings = { flavor -> localImportStrings(formContext, flavor) },
                    )
                },
            )
            NewSessionScreen(
                viewModel = holder.viewModel,
                onBack = {
                    // Backing out of the form without creating: drop any share
                    // batch routed through it (web handleCancel deletes the
                    // transfer) and fall back to the picker below, which keeps
                    // the batch selectable for an existing session.
                    if (graph.pendingNewSessionShareBatchId.value != null) {
                        graph.pendingNewSessionShareBatchId.value = null
                    }
                    navController.popBackStack()
                },
                onCreated = { sessionId ->
                    val shareBatchId = graph.pendingNewSessionShareBatchId.value
                    graph.pendingNewSessionShareBatchId.value = null
                    if (shareBatchId != null &&
                        graph.hubRegistry.activeHubUrl == hubGraph.hubUrl &&
                        graph.activeHubGraph.value === hubGraph
                    ) {
                        // Creation success is the only moment a share batch may
                        // bind (web `handleSuccess` → setSharePendingTransfer):
                        // bind, then let the top-level pending-share navigation
                        // open the chat whose import effect seeds the composer
                        // and consumes the batch exactly once.
                        navigationScope.launch {
                            // runShareAction serializes against the other share
                            // mutations and maps a failure onto the intake
                            // toast (a failed bind leaves the batch unbound,
                            // selectable again on the picker below).
                            graph.runShareAction {
                                graph.shareInbox.setTarget(shareBatchId, ShareTarget(hubGraph.hubUrl, sessionId))
                            }
                        }
                    }
                    // Navigate-replace: the form pops so back from the new
                    // chat lands on the session list, not a stale form.
                    openChatFromHub(hubGraph, sessionId) {
                        popUpTo(Routes.HOME)
                        launchSingleTop = true
                    }
                },
            )
        }

        navigation(startDestination = Routes.PAIRING_LANDING, route = Routes.PAIRING) {
            composable(Routes.PAIRING_LANDING) { entry ->
                val viewModel = pairingViewModel(navController, entry)
                val state by viewModel.state.collectAsState()
                val prefill by viewModel.prefill.collectAsState()
                val notice by graph.pairingNotice.collectAsState()
                // Pre-pairing language switch (web `LoginPrompt`'s LanguageSwitcher, P6b): committed
                // through the same store Settings writes, so MainActivity's per-app locale chain
                // recreates the activity and the pairing pages come back translated.
                val pairingLanguage by graph.appLanguage.collectAsState()

                // Consume the deep link into the shared pairing ViewModel.
                LaunchedEffect(pendingBind) {
                    pendingBind?.let { link ->
                        viewModel.prefillFromLink(link)
                        graph.pendingBindLink.value = null
                    }
                }
                NavigateHomeOnSuccess(navController, state)
                val context = LocalContext.current
                // Passkey sign-in starts the single system sheet right here.
                // A passkey failure (incl. "enter the Hub address") continues
                // on the passkey screen, which shares this ViewModel's state.
                // Plain remember: returning to this screen must not re-navigate.
                var passkeyStarted by remember { mutableStateOf(false) }
                LaunchedEffect(state, passkeyStarted) {
                    if (!passkeyStarted || state == PairingUiState.Validating) return@LaunchedEffect
                    passkeyStarted = false
                    if ((state as? PairingUiState.Error)?.error is PairingError.Passkey) {
                        navController.navigate(Routes.PAIRING_PASSKEY)
                    }
                }

                PairingScreen(
                    state = state,
                    prefill = prefill,
                    notice = notice ?: shares.firstOrNull()?.let { stringResource(R.string.share_pair_first) },
                    language = pairingLanguage,
                    onSetLanguage = { chosen -> graph.scope.launch { graph.languagePrefs.setLanguage(chosen) } },
                    onDismissNotice = {
                        if (notice != null) graph.pairingNotice.value = null
                        else shares.firstOrNull()?.let { batch -> navigationScope.launch { graph.runShareAction { graph.shareInbox.discard(batch.id) } } }
                    },
                    onScanQr = { navController.navigate(Routes.PAIRING_SCAN) },
                    onManualEntry = { navController.navigate(Routes.PAIRING_MANUAL) },
                    onPasskeySignIn = {
                        context.findActivity()?.let { activity ->
                            passkeyStarted = true
                            viewModel.signInWithPasskey(null, CredentialManagerPasskeyPlatform(activity))
                        }
                    },
                    onPairPrefill = viewModel::pairFromPrefill,
                    onSwitchToPrefilledHub = viewModel::switchToPrefilledHub,
                    onDismissPrefill = viewModel::dismissPrefill,
                    onDismissError = viewModel::dismissError,
                )
            }

            composable(Routes.PAIRING_SCAN) { entry ->
                val viewModel = pairingViewModel(navController, entry)
                val state by viewModel.state.collectAsState()
                NavigateHomeOnSuccess(navController, state)

                QrScanScreen(
                    state = state,
                    onPairLink = { link -> viewModel.pair(link.hubUrl, link.accessToken) },
                    onManualEntry = { navController.navigate(Routes.PAIRING_MANUAL) },
                    onBack = { navController.popBackStack() },
                    onDismissError = viewModel::dismissError,
                )
            }

            composable(Routes.PAIRING_MANUAL) { entry ->
                val viewModel = pairingViewModel(navController, entry)
                val state by viewModel.state.collectAsState()
                // A deep link that landed on the pairing graph before this screen
                // did fills the two fields on the first frame (web: "paste a
                // pairing link into either field to fill both values").
                val prefill by viewModel.prefill.collectAsState()
                NavigateHomeOnSuccess(navController, state)

                ManualEntryScreen(
                    state = state,
                    onPair = viewModel::pair,
                    onBack = { navController.popBackStack() },
                    onDismissError = viewModel::dismissError,
                    prefill = prefill,
                    // A link pasted into either field is the same pairing the
                    // deep-link path remembers: the shared ViewModel keeps it.
                    onPrefillLink = viewModel::prefillFromLink,
                )
            }

            composable(Routes.PAIRING_PASSKEY) { entry ->
                val viewModel = pairingViewModel(navController, entry)
                val state by viewModel.state.collectAsState()
                val prefill by viewModel.prefill.collectAsState()
                val context = LocalContext.current
                NavigateHomeOnSuccess(navController, state)

                PasskeySignInScreen(
                    state = state,
                    initialHubUrl = prefill?.hubUrl.orEmpty(),
                    onSignIn = { hubUrl ->
                        // The system sheet needs the hosting Activity.
                        context.findActivity()?.let { activity ->
                            viewModel.signInWithPasskey(hubUrl, CredentialManagerPasskeyPlatform(activity))
                        }
                    },
                    onBack = { navController.popBackStack() },
                    onDismissError = viewModel::dismissError,
                )
            }
        }
    }
    }
    }
    }
    val wideHubGraph = activeHubGraph
    if (wideSettingsCategory != null && wideHubGraph != null && wideHubGraph.hubUrl == wideHubUrl) {
        var isOwner by remember(wideHubGraph) { mutableStateOf(false) }
        LaunchedEffect(wideHubGraph) {
            isOwner = isOwnerNamespace(settingsAuthValue(wideHubGraph))
        }
        val topLevel = currentRoute == Routes.SETTINGS || currentRoute == wideSettingsCategory
        fun backFromWideSettings() {
            if (!topLevel || !navController.popBackStack(Routes.SETTINGS, inclusive = true)) navController.popBackStack()
        }
        SettingsWideLayout(
            entries = SettingsHubCatalog.visibleEntries(SettingsHubState(isOwner)),
            selectedRoute = wideSettingsCategory,
            onOpenCategory = { route ->
                if (route != currentRoute) {
                    if (route == Routes.SETTINGS_DISPLAY) {
                        // The index itself hosts Display in wide mode; keep the narrow index in the stack.
                        if (currentRoute != Routes.SETTINGS) navController.popBackStack(Routes.SETTINGS, inclusive = false)
                    } else {
                        navController.navigate(route) {
                            popUpTo(Routes.SETTINGS)
                            launchSingleTop = true
                        }
                    }
                }
            },
            onBack = ::backFromWideSettings,
        ) { navHostSlot(Modifier.fillMaxSize()) }
        BackHandler(enabled = topLevel, onBack = ::backFromWideSettings)
    } else if (wideWorkspacePage && wideHubGraph != null && wideHubUrl != null) {
        val sidebarScope = rememberCoroutineScope()
        val sidebarHolder = viewModel<SessionListViewModelHolder>(
            viewModelStoreOwner = rootStoreOwner,
            key = "sessions",
            factory = viewModelFactory { SessionListViewModelHolder() },
        )
        val sidebarVm = sidebarHolder.forHub(
            wideHubGraph,
            graph.sessionListOrderPrefs,
            graph.displayPrefs,
            graph.sessionGroupCollapsePrefs,
            graph.sessionGroupDisplayPrefs,
        )
        val sidebarMachines by sidebarVm.machinesList.collectAsState()
        LaunchedEffect(sidebarVm, openChatId) {
            sidebarVm.setSelectedSessionId(openChatId)
        }
        // The session whose files the third column shows, when the layout has
        // room for it and the open chat is the one asked for.
        val panelSessionId = wideFilesSessionId
            ?.takeIf { wideFilesAvailable && currentRoute == Routes.CHAT && it == openChatId }
        // The third column keeps the panel: the browser, or the file opened in
        // it (web `SessionDetailRoute` renders `files` ⇄ `file` in one
        // `<aside>`). Only leaving the session closes it.
        val panelPreview = widePreview?.takeIf { it.sessionId == panelSessionId }
        // P6x: the column's claim on back starts when the column does — its
        // browser counts, not only a file open inside it. Before, a press with
        // nothing open in the column fell through to the host, which popped the
        // conversation the column hangs off. `widePanelBackFrom` still decides
        // where a file goes (to its browser, or out for a cited one); the two
        // outcomes never both run.
        WidePanelBackHandler(
            panelSessionId = panelSessionId,
            preview = panelPreview,
            fromChatReference = widePanelFromChat,
            // A file picked in the column's browser backs out to that browser.
            onBackFromFile = { widePreview = null },
            // The column itself goes — the file the chat cited, or the browser
            // with nothing open in it; the conversation under it stays put.
            onClosePanel = {
                widePreview = null
                wideFilesSessionId = null
                widePanelFromChat = false
            },
        )
        app.hapi.companion.feature.home.WideWorkspaceScaffold(
            screenWidthDp = screenWidthDp,
            widths = paneWidths,
            sidebar = {
                // Keyed on the graph: a hub swap rebuilds the whole sidebar
                // list, its open menu and any export dialog with it, so the
                // new fetcher can never finish a row the old hub started.
                key(wideHubGraph) {
                    HomeScreen(
                        viewModel = sidebarVm,
                        activeHubUrl = wideHubUrl,
                        pairedHubs = registryState.hubs,
                        onSwitchHub = { hub -> sidebarScope.launch { graph.hubRegistry.setActiveHub(hub) } },
                        onPairAnotherHub = { navController.navigate(Routes.PAIRING) },
                        onSignOut = { sidebarScope.launch { graph.signOut(wideHubUrl) } },
                        onOpenSession = { sessionId, target ->
                            openChatFromHub(wideHubGraph, sessionId, target) {
                                popUpTo(Routes.HOME)
                                launchSingleTop = true
                            }
                        },
                        statusStackMode = displaySettings.statusStackMode,
                        onBrowse = if (canBrowseDirectories(sidebarMachines)) {
                            { navController.navigate(Routes.BROWSE) { launchSingleTop = true } }
                        } else null,
                        onNewSession = {
                        navController.navigate(Routes.newSession(sidebarHidden = navController.currentSidebarHidden()))
                    },
                        onNewSessionInGroup = { machineId, directory ->
                            navController.navigate(
                                Routes.newSession(
                                    machineId = machineId,
                                    directory = directory,
                                    sidebarHidden = navController.currentSidebarHidden(),
                                ),
                            )
                        },
                        onOpenSettings = { navController.navigate(Routes.SETTINGS) },
                        connectionChrome = wideHubGraph.connectionChrome,
                        runnerSkewChrome = wideHubGraph.runnerSkewChrome,
                        // Same active-hub support as the phone list: the wide
                        // sidebar's menu is the same web action menu.
                        sessionExport = wideHubGraph.sessionExportSupport,
                        fuePrefs = graph.fuePrefs,
                        restartSession = wideHubGraph.session.api::restartSession,
                        currentRestartRun = wideHubGraph.session.api::getCurrentSessionRestartRun,
                    )
                    SessionListForkHost(sidebarVm) { sessionId ->
                        openChatFromHub(wideHubGraph, sessionId) {
                            popUpTo(Routes.HOME)
                            launchSingleTop = true
                        }
                    }
                }
            },
            panel = if (panelSessionId == null) null else {
                {
                    val panelContext = LocalContext.current
                    val panelSortPrefs = graph.directorySortPrefs
                    val panelTabPrefs = remember(wideHubGraph) { FilesTabPrefs(panelContext.hapiDataStore) }
                    val panelExpandPrefs = remember(wideHubGraph) { DirectoryExpandPrefs(panelContext.filesDirExpandDataStore) }
                    val panelFilesHolder = viewModel<FilesViewModelHolder>(
                        viewModelStoreOwner = rootStoreOwner,
                        key = "filesPanel:${wideHubGraph.hubUrl}:$panelSessionId",
                        factory = viewModelFactory {
                            FilesViewModelHolder(
                                wideHubGraph,
                                panelSessionId,
                                filesStrings(panelContext),
                                panelSortPrefs,
                                panelTabPrefs,
                                panelExpandPrefs,
                            )
                        },
                    )
                    val chatVm = composedChat.value?.takeIf { it.hubUrl == wideHubGraph.hubUrl }?.viewModel
                    val chatHeader by remember(chatVm) { derivedStateOf { chatVm?.uiState?.value?.header } }
                    app.hapi.companion.feature.home.WideFilesPanelBody(
                        preview = panelPreview,
                        browser = {
                            FilesScreen(
                                viewModel = panelFilesHolder.viewModel,
                                header = chatHeader,
                                hubUrl = wideHubGraph.hubUrl,
                                // Web `filesPanel?.inPanel` (`files.tsx:538-552`): the column draws
                                // its own 40dp head — "文件" and the ✕ that closes it — instead of
                                // the conversation's header, so the ⋮ menu has no place here either.
                                inPanel = true,
                                onClose = {
                                    wideFilesSessionId = null
                                    widePanelFromChat = false
                                },
                                onAddFileToComposer = chatVm?.let { model ->
                                    { path -> model.insertComposerText(path) }
                                },
                                onBack = {
                                    wideFilesSessionId = null
                                    widePanelFromChat = false
                                },
                                onOpenFile = { path, staged ->
                                    // Same browse-origin rule + hub-identity
                                    // guard as the phone route; the target stays
                                    // in this column (no full-pane viewer).
                                    if (graph.hubRegistry.activeHubUrl == wideHubGraph.hubUrl &&
                                        graph.activeHubGraph.value === wideHubGraph
                                    ) {
                                        widePreview = WideFilesPanelPreview(panelSessionId, path, staged)
                                        // Picked in the browser: back returns to it.
                                        widePanelFromChat = false
                                    }
                                },
                            )
                        },
                        viewer = { preview ->
                            WidePanelFileViewer(
                                hubGraph = wideHubGraph,
                                preview = preview,
                                onBack = { widePreview = null },
                                onOpenFile = { targetPath ->
                                    if (graph.hubRegistry.activeHubUrl == wideHubGraph.hubUrl &&
                                        graph.activeHubGraph.value === wideHubGraph
                                    ) {
                                        widePreview = WideFilesPanelPreview(panelSessionId, targetPath, null)
                                    }
                                },
                            )
                        },
                    )
                }
            },
            content = navHostSlot,
            sidebarVisible = showWideSidebar,
            // The chat page's rail fold (web `router.tsx`'s `sidebar=hidden`):
            // the route carries the state, so it outlives a recreation and a
            // link back into the page finds the rail as the reader left it.
            onToggleSidebar = if (
                currentEntry != null && currentRoute in app.hapi.companion.feature.home.wideWorkspaceSidebarRoutes
            ) {
                {
                    val entry = checkNotNull(currentEntry)
                    navController.setSidebarHidden(entry, hidden = !wideSidebarFolded)
                }
            } else {
                null
            },
        )
    } else {
        navHostSlot(Modifier.fillMaxSize())
    }
    }
}

/**
 * The file opened from the wide workspace's files panel, drawn inside that
 * column (web: the `file` route under the same panel `<aside>` as `files`).
 * The same viewer as the full-pane route, but closing it returns to the list
 * instead of popping a destination, and the sidebar, list and preview stay on
 * screen together.
 */
@Composable
private fun WidePanelFileViewer(
    hubGraph: HubGraph,
    preview: WideFilesPanelPreview,
    onBack: () -> Unit,
    onOpenFile: (String) -> Unit,
) {
    val viewerContext = LocalContext.current
    // Workspace root (web `useSession` metadata.path) for the markdown
    // relative-link/image containment checks, as the full-pane route does.
    val workspacePath = remember(hubGraph, preview.sessionId) {
        hubGraph.sessionStore.currentDetail(preview.sessionId)?.metadata?.path
    }
    val holder = viewModel<FileViewerViewModelHolder>(
        key = "panelFile:${hubGraph.hubUrl}:${preview.sessionId}:${preview.path}:${preview.staged}",
        factory = viewModelFactory {
            FileViewerViewModelHolder(
                hubGraph,
                preview.sessionId,
                preview.path,
                preview.staged,
                // Directory/search rows open content mode; a change row opens
                // the diff, exactly like the phone's panel tap.
                mode = if (preview.staged == null) ViewerMode.FILE else null,
                line = null,
                strings = fileViewerStrings(viewerContext),
                workspacePath = workspacePath,
            )
        },
    )
    FileViewerScreen(
        viewModel = holder.viewModel,
        onBack = onBack,
        imageLoader = hubGraph.imageLoader,
        onOpenFile = onOpenFile,
    )
}

@Composable
private fun HomeBrowseRoute(
    hubGraph: HubGraph,
    graph: AppGraph,
    onBack: () -> Unit,
    onStart: (String, String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val fallbackError = stringResource(R.string.directory_browser_error)
    val showHidden = remember(hubGraph) { mutableStateOf(false) }
    val controller = remember(hubGraph, fallbackError) {
        RemoteDirectoryBrowserController(
            scope = scope,
            listDirectory = hubGraph.session.api::listMachineDirectory,
            fallbackError = fallbackError,
            includeHiddenProvider = { showHidden.value },
            onIncludeHiddenChange = { value ->
                showHidden.value = value
                graph.scope.launch { runCatching { graph.directoryBrowserPrefs.writeShowHidden(value) } }
            },
        )
    }
    val browserState by controller.state.collectAsState()
    DisposableEffect(controller) { onDispose { controller.close() } }
    LaunchedEffect(controller) {
        val store = hubGraph.machineStore
        var refreshing = true
        showHidden.value = graph.directoryBrowserPrefs.readShowHidden()
        // Web `WorkspaceBrowser` reads `hapi:lastMachineId` on mount: the page opens on the machine the new-session
        // form used last (`NewSessionPrefs.lastMachineId`), falling back to the first browsable machine when that name
        // no longer exists — a stale id is not an error, it is just a machine that is not here.
        val rememberedMachineId = try {
            graph.newSessionPrefs.readPrefs().lastMachineId
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            null
        }
        fun applyMachines() {
            val machines = store.machines.value
            val current = controller.state.value
            val loading = refreshing && machines.isEmpty()
            if (!current.open || (current.machineId == null && machines.isNotEmpty())) {
                controller.open(machines, machinesLoading = loading, rememberedMachineId = rememberedMachineId)
            } else if (current.machines != machines || current.machinesLoading != loading) {
                controller.setMachines(machines, loading = loading)
            }
        }
        applyMachines()
        launch {
            try {
                store.refresh()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Keep the snapshot if a refresh fails.
            }
            refreshing = false
            applyMachines()
        }
        store.machines.collect { applyMachines() }
    }
    DirectoryBrowserPage(
        state = browserState,
        onBack = onBack,
        onMachineSelected = controller::selectMachine,
        onRootSelected = controller::selectRoot,
        onNavigate = controller::navigate,
        onNavigateEntry = controller::navigateEntry,
        onNavigateUp = controller::navigateUp,
        onRefresh = controller::refresh,
        onIncludeHiddenChange = controller::setIncludeHidden,
        onStart = {
            val current = controller.state.value
            val machineId = current.machineId
            val path = current.path
            if (machineId != null && current.roots.any { RemoteDirectoryPath.isWithinRoot(path, it) }) {
                onStart(machineId, path)
            }
        },
    )
}

@Composable
private fun SessionListForkHost(viewModel: SessionListViewModel, onForked: (String) -> Unit) {
    val navigate by rememberUpdatedState(onForked)
    LaunchedEffect(viewModel) { viewModel.forkedSessionIds.collect { navigate(it) } }
    val current by viewModel.sessionFork.collectAsState()
    val state = current ?: return
    val preview = state.preview
    val error = state.error
    when {
        preview != null -> ForkPreviewDialog(
            view = preview,
            prefixMayHaveMore = preview.prefixTruncated,
            stale = state.stale,
            loading = state.loading,
            pending = state.confirming,
            refusal = state.refusal,
            onCancel = viewModel::dismissSessionFork,
            onConfirm = viewModel::confirmSessionFork,
        )
        error != null -> ForkPreviewErrorDialog(
            error = error,
            loading = state.loading,
            onRetry = viewModel::retrySessionForkPreview,
            onDismiss = viewModel::dismissSessionFork,
        )
        else -> HistoryActionConfirmDialog(
            action = PendingHistoryAction.ForkCurrent,
            pending = state.loading || state.confirming,
            refusal = state.refusal,
            onConfirm = viewModel::confirmSessionFork,
            onDismiss = viewModel::dismissSessionFork,
        )
    }
}

private data class ComposedChat(val hubUrl: String, val viewModel: ChatViewModel)

private suspend fun AppGraph.runShareAction(action: suspend () -> Unit) {
    try {
        action()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        shareIntakeFailed.value = true
    }
}

private data class ShareModels(val sessions: SessionListViewModel, val target: ShareTargetController)

private class ShareViewModelHolder : ViewModel() {
    private var graph: HubGraph? = null
    private var scope: CoroutineScope? = null
    private var models: ShareModels? = null

    fun forHub(hub: HubGraph): ShareModels {
        models?.takeIf { graph === hub }?.let { return it }
        models?.sessions?.stop()
        scope?.cancel()
        val nextScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        scope = nextScope
        graph = hub
        val gateway = object : ShareSessionGateway {
            override suspend fun isActive(sessionId: String) = hub.sessionStore.loadSessionDetail(sessionId).active
            override suspend fun reopen(sessionId: String): String {
                val response = hub.sessionStore.reopenSession(sessionId)
                if (response.sessionId != sessionId) {
                    hub.messageWindows.seed(sessionId, response.sessionId)
                    hub.chatDrafts.move(sessionId, response.sessionId)
                }
                return response.sessionId
            }
        }
        return ShareModels(
            SessionListViewModel(
                hub.sessionStore, hub.machineStore, hub.lastSeenStore, nextScope, hub.hubUrl,
                // The picker keeps the base order, not Home's sort preference.
                orderStore = InMemorySessionListOrderStore(SessionListOrder.Base),
            ),
            ShareTargetController(gateway, nextScope),
        ).also { models = it }
    }

    override fun onCleared() {
        models?.sessions?.stop()
        scope?.cancel()
    }
}

// ------------------------------------------------------ ViewModel holders --

/**
 * Androidx-lifecycle shell around the plain [SessionListViewModel]: survives
 * config changes with the nav entry. Retain only the current graph: returning
 * to the same URL creates a new HubGraph and must not revive a closed store
 * or its old filter. The global SSE pipe still belongs to HubGraph.
 */
private class SessionListViewModelHolder : ViewModel() {
    private var graph: HubGraph? = null
    private var scope: CoroutineScope? = null
    private var model: SessionListViewModel? = null
    private var prefetcher: app.hapi.companion.feature.sessions.EagerSessionPrefetcher? = null

    fun forHub(
        hubGraph: HubGraph,
        orderStore: SessionListOrderStore,
        displayPrefs: DisplayPrefs,
        groupCollapsePrefs: SessionGroupCollapsePrefs,
        groupDisplayPrefs: SessionGroupDisplayPrefs,
    ): SessionListViewModel {
        model?.takeIf { graph === hubGraph }?.let { return it }
        prefetcher?.stop()
        model?.stop()
        scope?.cancel()
        val nextScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        graph = hubGraph
        scope = nextScope
        prefetcher = app.hapi.companion.feature.sessions.EagerSessionPrefetcher(
            sessionsFlow = hubGraph.sessionStore.sessions,
            displaySettingsFlow = displayPrefs.settings,
            networkProfileFlow = hubGraph.networkProfileMonitor.profile,
            prefetchSession = hubGraph::prefetchSessionTailNow,
            scope = nextScope,
        )
        return SessionListViewModel(
            sessionStore = hubGraph.sessionStore,
            machineStore = hubGraph.machineStore,
            lastSeenStore = hubGraph.lastSeenStore,
            scope = nextScope,
            hubKey = hubGraph.hubUrl,
            connectionState = hubGraph.sseEngine.connectionState(SseSubscriptionKey.Global),
            // A: the hub's clock (REST `serverTime` + SSE heartbeats), not the phone's wall clock —
            // grouping, relative times and the stale-job judgement all read it.
            nowMs = hubGraph.hubClock::now,
            // ... and the same clock only when it actually has a sample: everything that *claims*
            // (the presence mark, the job line's stale suffix, the in-progress buckets, the delete
            // prompt) reads this, so a cold start with no sample claims nothing. `nowMs` keeps
            // drawing ages (`HubClock.hubNowMs`).
            hubNowMs = { hubGraph.hubClock.hubNowMs },
            orderStore = orderStore,
            // The Display settings' list preferences, as the web reads them
            // (`pinInProgressSessions` in its "working & pending" mode,
            // `sessionPreviewLimit`, and `sessionListStatusMode`).
            pinInProgressSessions = displayPrefs.settings.map { it.pinInProgressSessions }.distinctUntilChanged(),
            pinInProgressModeFlow = displayPrefs.settings.map { it.pinInProgressMode }.distinctUntilChanged(),
            keepUnreadSessionsVisibleFlow = displayPrefs.settings.map { it.keepUnreadSessionsVisible }.distinctUntilChanged(),
            compactRowsFlow = displayPrefs.settings.map { it.compactRows }.distinctUntilChanged(),
            showPresenceBadgeFlow = displayPrefs.settings.map { it.showPresenceBadge }.distinctUntilChanged(),
            smoothIndicatorsFlow = displayPrefs.settings.map { it.smoothIndicators }.distinctUntilChanged(),
            sessionPreviewLimit = displayPrefs.settings.map { it.sessionPreviewLimit }.distinctUntilChanged(),
            detailedStatus = displayPrefs.settings
                .map { it.sessionListStatusMode == SessionListStatusMode.DETAILED }
                .distinctUntilChanged(),
            // Per-group collapse and display settings (web `collapseOverrides`
            // / `groupSettings`): persisted per hub, as the web's localStorage is.
            groupCollapsePrefs = groupCollapsePrefs,
            groupDisplayPrefs = groupDisplayPrefs,
            features = hubGraph.features,
            onRefreshFeatures = hubGraph::refreshFeaturesAsync,
            botStore = hubGraph.botStore,
            botAgentAvailability = hubGraph.session.api::getMachineAgentAvailability,
            fetchScratchlistSessionIds = hubGraph.session.api::getScratchlistSessionIds,
            onSyncCodex = hubGraph.session.api::syncCodexSession,
            onSyncPi = hubGraph.session.api::importPiSessions,
            // The list's message-content search rides this hub's own client;
            // the share picker deliberately stays metadata-only.
            contentSearchGateway = ApiSessionContentSearchGateway(hubGraph.session.api),
            sessionForkApi = hubGraph.session.api,
        ).also { model = it }
    }

    override fun onCleared() {
        prefetcher?.stop()
        model?.stop()
        scope?.cancel()
    }
}

private const val CHAT_TARGET_CONSUMED = "chatTargetConsumed"
private const val CHAT_SOURCE_HUB = "chatSourceHub"

/**
 * The web `sidebar=hidden` search every session page carries (P6z): nullable, so
 * a route built without it is the plain page.
 */
internal val sidebarNavArgument = navArgument("sidebar") {
    type = NavType.StringType
    nullable = true
    defaultValue = null
}

internal val chatNavArguments = listOf(
    navArgument("sessionId") { type = NavType.StringType },
) + listOf("messageId", "messageQuery", "pendingRequestId").map { name ->
    navArgument(name) {
        type = NavType.StringType
        nullable = true
        defaultValue = null
    }
} + sidebarNavArgument

/** A session child page's arguments: which session, and whether its rail is folded. */
internal val sessionPageNavArguments = listOf(
    navArgument("sessionId") { type = NavType.StringType },
) + sidebarNavArgument

internal fun NavBackStackEntry.chatOpenTarget(): ChatOpenTarget? = arguments?.let {
    ChatOpenTarget(it.getString("messageId"), it.getString("messageQuery"), it.getString("pendingRequestId")).normalized()
}

/**
 * The chat route's web `sidebar=hidden` search (P6y): the reader folded the
 * session rail away, and the page keeps that state for as long as the URL does
 * (web `router.tsx` replaces the history entry so a reload restores it too).
 */
internal fun NavBackStackEntry.sidebarHidden(): Boolean =
    arguments?.getString("sidebar") == app.hapi.protocol.markdown.SIDEBAR_HIDDEN

/**
 * The fold of the page on screen right now, read at the moment of a tap (P6z):
 * a page pushed from the rail or the list keeps the rail as the reader sees it,
 * and the click-time read is what lets the movable host's frozen captures still
 * answer it.
 */
internal fun NavHostController.currentSidebarHidden(): Boolean =
    currentBackStackEntry?.sidebarHidden() == true

/**
 * Fold or unfold the session rail on this chat page — web `router.tsx`'s
 * `showSidebar` / the `sidebar=hidden` effect, done as the route's search so
 * the state survives a process recreation and a deep link out of this page.
 *
 * `launchSingleTop` reuses the entry (its ViewModel, its reader, its consumed
 * open-target), as [replaceConsumedChatTarget] does; the hub binding lives in
 * the entry's saved state, so it stays.
 */
internal fun NavHostController.setSidebarHidden(entry: NavBackStackEntry, hidden: Boolean) {
    if (entry.sidebarHidden() == hidden) return
    val target = entry.routeWithSidebar(hidden) ?: return
    navigate(target) { launchSingleTop = true }
}

/**
 * [entry]'s own page, respelled with the rail folded or unfolded (P6z): every
 * session page keeps the search it was opened with — a chat its message target,
 * a file its path and diff side, the new-session form its machine and directory
 * — so folding the rail never costs the reader where they were.
 *
 * Null for a page whose route carries no fold at all (the settings pages, the
 * session list itself).
 */
internal fun NavBackStackEntry.routeWithSidebar(hidden: Boolean): String? {
    val sessionId = arguments?.getString("sessionId")
    return when (destination.route) {
        Routes.CHAT -> Routes.chat(sessionId.orEmpty(), chatOpenTarget(), sidebarHidden = hidden)
        Routes.FILES -> Routes.files(sessionId.orEmpty(), sidebarHidden = hidden)
        Routes.TERMINAL -> Routes.terminal(sessionId.orEmpty(), sidebarHidden = hidden)
        Routes.FILE_VIEWER -> {
            val encoded = arguments?.getString("path") ?: return null
            val path = Routes.decodeFilePath(encoded) ?: return null
            Routes.fileViewer(
                sessionId = sessionId.orEmpty(),
                path = path,
                staged = arguments?.getString("staged")?.toBooleanStrictOrNull(),
                mode = arguments?.getString("mode"),
                line = arguments?.getString("line")?.toIntOrNull(),
                sidebarHidden = hidden,
            )
        }
        Routes.NEW_SESSION -> Routes.newSession(
            machineId = arguments?.getString("machineId"),
            directory = arguments?.getString("directory"),
            sidebarHidden = hidden,
        )
        else -> null
    }
}

/**
 * The `ChatOpenTarget` a `chat/<id>?…` route string names, if any — the reading
 * needed before navigating a resolved deep link, so a link that points at a
 * message pushes an entry that opens on it instead of reusing the chat's current
 * position (web: the same URL is one navigation there).
 */
internal fun chatOpenTargetOf(route: String): ChatOpenTarget? {
    val uri = Uri.parse(route)
    return ChatOpenTarget(
        messageId = uri.getQueryParameter("messageId"),
        messageQuery = uri.getQueryParameter("messageQuery"),
        pendingRequestId = uri.getQueryParameter("pendingRequestId"),
    ).normalized()
}

/**
 * Which supersession moves a page, once each: the chat and the page hanging off
 * it can both report the same transition (a push animates with both composed,
 * and the wide workspace draws the chat under the files column), and a page that
 * is being popped may still collect one event.
 *
 * Any page of the replaced session says it; the first claim is the move, the rest
 * are the same move. Keyed by the id being left, so a conversation that is
 * replaced twice (A → B → C) is still followed twice (web `SessionDetailRoute`:
 * one `navigate(replace: true)` per observed transition).
 */
internal class SupersededSessionFollow {
    private val claimed = mutableSetOf<String>()

    /** True the first time [fromSessionId] is reported as handed to [toSessionId]. */
    fun claim(fromSessionId: String, toSessionId: String): Boolean {
        if (fromSessionId == toSessionId) return false
        return claimed.add(fromSessionId)
    }
}

/**
 * Replace the pages that hang off a session — its chat, and the files browser /
 * file viewer / terminal pushed above it — with the conversation the hub handed
 * that session to.
 *
 * This is one route replacement, not an id edit: the new chat takes the old
 * chat's place and everything of the replaced session goes with it, so back from
 * the new conversation lands where the old chat would have landed (web
 * `SessionDetailRoute`: `navigate(to: '/sessions/$id', replace: true)`). A stack
 * that reaches such a page without a chat under it (a restored or shared link
 * straight to `…/files`) has only that page to take out.
 */
internal fun NavHostController.replaceSessionPagesWithChat(hubUrl: String, sessionId: String) {
    val chatBelow = runCatching { getBackStackEntry(Routes.CHAT) }.getOrNull()
    val pageRoute = currentDestination?.route
    navigateHubChat(hubUrl, sessionId) {
        when {
            chatBelow != null -> popUpTo(Routes.CHAT) { inclusive = true }
            pageRoute != null && pageRoute != Routes.CHAT -> popUpTo(pageRoute) { inclusive = true }
        }
    }
}

internal fun NavHostController.navigateHubChat(
    hubUrl: String,
    sessionId: String,
    target: ChatOpenTarget? = null,
    options: NavOptionsBuilder.() -> Unit = {},
) {
    navigate(Routes.chat(sessionId, target)) {
        options()
        // popUpTo(Home) may do nothing after a notification opened chat over
        // pairing. A new target must not reuse the old holder's consumed state.
        if (target != null) launchSingleTop = false
    }
    currentBackStackEntry?.takeIf { it.destination.route == Routes.CHAT }?.bindChatSourceHub(hubUrl)
}

private fun NavBackStackEntry.chatSourceHub(): String? = savedStateHandle.get<String>(CHAT_SOURCE_HUB)

private fun NavBackStackEntry.bindChatSourceHub(hubUrl: String) {
    savedStateHandle[CHAT_SOURCE_HUB] = hubUrl
}

internal fun NavBackStackEntry.isChatFromHub(hubUrl: String): Boolean {
    if (lifecycle.currentState == Lifecycle.State.DESTROYED) return false
    // Plain routes from older saved stacks / Hub toasts can claim the active
    // Hub on their first render. Never invent a source for an existing target.
    return chatSourceHub()?.let { it == hubUrl } ?: (chatOpenTarget() == null)
}

/** Replace only the current entry's arguments, preserving its ViewModel and reader. */
internal fun NavHostController.replaceConsumedChatTarget(entry: NavBackStackEntry, sessionId: String) {
    if (currentBackStackEntry !== entry || entry.chatOpenTarget() == null) return
    val hubUrl = entry.chatSourceHub() ?: return
    navigateHubChat(hubUrl, sessionId) { launchSingleTop = true }
}

/** Process-wide 30 s in-session search cache (web's query cache). */
private val chatInSessionMatchCache = InSessionMatchMemoryCache()

/** Same shell for the per-session [ChatViewModel] (+ its dictation controller). */
private class ChatViewModelHolder(
    hubGraph: HubGraph,
    voicePrefs: VoicePrefs,
    dictationPrefs: app.hapi.companion.feature.chat.composer.DictationPrefs,
    sessionId: String,
    appContext: Context,
    initialTarget: ChatOpenTarget? = null,
    targetState: SavedStateHandle? = null,
    /**
     * Web `canEditCatalog`: the signed-in token's namespace is the hub's own
     * — read where the settings pages read it (off the UI thread, a fresh
     * token first), null-when-failing as there.
     */
    catalogEditor: (suspend () -> Boolean)? = { settingsAuthValue(hubGraph)?.let(::isOwnerNamespace) == true },
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = ChatViewModel(
        sessionId = sessionId,
        api = hubGraph.session.api,
        sessionStore = hubGraph.sessionStore,
        machineStore = hubGraph.machineStore,
        lastSeenStore = hubGraph.lastSeenStore,
        messageWindows = hubGraph.messageWindows,
        sseEngine = hubGraph.sseEngine,
        syncTargets = hubGraph.syncTargets,
        agyCatalogs = hubGraph.agyCatalogs,
        scope = scope,
        drafts = hubGraph.chatDrafts,
        scratchlist = hubGraph.scratchlistStore,
        abortedSends = hubGraph.abortedSends,
        // Ages of the hub's own rows (heartbeats) come from the hub's clock, never the device's.
        hubNow = hubGraph.hubClock::now,
        hubClaimNow = { hubGraph.hubClock.hubNowMs },
        sendOutbox = hubGraph.sendOutbox,
        sessionTasks = hubGraph.sessionTasks,
        lifecycleForeground = hubGraph.lifecycleForeground,
        globalConnectionNotice = hubGraph.connectionChrome.notice,
        chatPrefs = DataStoreChatPrefs(appContext.hapiDataStore),
        agentQuotas = hubGraph.session.api::getMachineAgentQuotas,
        onSyncCodex = hubGraph.session.api::syncCodexSession,
        onSyncPi = hubGraph.session.api::importPiSessions,
        // One session onto the build its machine's runner starts now (web `useSessionRestart`), and the run of every
        // session that the menu row stands down for.
        restartSession = hubGraph.session.api::restartSession,
        currentRestartRun = hubGraph.session.api::getCurrentSessionRestartRun,
        sharedFeatures = hubGraph.features,
        refreshFeatures = hubGraph::refreshFeatures,
        // The hub-wide sessionSummaryInChat flag follows the shared
        // hub-settings state (web: the 30s query flips it hot).
        sharedHubSettings = hubGraph.hubSettings,
        // Session-visit telemetry (web `useSessionVisitTelemetry`): the SDK
        // is fail-silent; level 0 (old hub / collection off) captures
        // nothing.
        telemetry = hubGraph.telemetry,
        botStore = hubGraph.botStore,
        botApi = hubGraph.session.api,
        hubKey = hubGraph.hubUrl,
        inSessionMatchCache = chatInSessionMatchCache,
        catalogEditor = catalogEditor,
        mentionPrefs = DataStoreMentionPrefs(appContext.hapiDataStore),
        initialTarget = initialTarget?.takeUnless { targetState?.get<Boolean>(CHAT_TARGET_CONSUMED) == true },
    )

    init {
        // A target can go stale while Files or another destination covers this entry.
        // Remember consumption even if a state save beats the visible route replacement.
        if (targetState != null) scope.launch(Dispatchers.Main) {
            viewModel.initialTargetConsumed.first { it }
            targetState[CHAT_TARGET_CONSUMED] = true
        }
    }

    /**
     * The dictation settings the controller re-resolves against (web
     * `useVoiceInputPreferences`: provider, language, transcription mode),
     * cached into sync getters — DataStore emissions land here once and the
     * controller's preference cache invalidates on the next take.
     */
    @Volatile private var dictationProviderId: String? = null
    @Volatile private var dictationLanguage: String? = null
    @Volatile private var dictationMode: String? = null

    init {
        scope.launch { dictationPrefs.providerId.collect { dictationProviderId = it } }
        scope.launch { dictationPrefs.language.collect { dictationLanguage = it } }
        scope.launch { voicePrefs.settings.collect { dictationMode = it.transcriptionMode } }
    }

    /**
     * Holder-scoped so a recording survives rotation; [onCleared] discards
     * any take still open when the screen goes away for good. The realtime
     * engine (deepgram over the hub's realtime-token + OkHttp websocket with
     * PCM16 mic capture) rides the same provider/mode/language resolution —
     * the web's `useRealtimeDictation` plumbing, holder-injected.
     */
    val dictation = DictationController(
        api = HapiDictationApi(hubGraph.session.api),
        recorder = MediaRecorderDictation(appContext),
        scope = scope,
        preferredProviderId = { dictationProviderId },
        languageCode = { dictationLanguage },
        preferredMode = { dictationMode },
        realtimeEngine = DeepgramRealtimeDictationEngine(
            api = hubGraph.session.api,
            socketFactory = OkHttpProviderSocketFactory(hubGraph.terminalHttpClient),
            audioFactory = { AudioRecordStreamingSource() },
        ),
    )

    val voiceAssistant = VoiceAssistantController(
        voiceApi = hubGraph.session.api,
        voicePrefs = voicePrefs,
        dictationPrefs = dictationPrefs,
        baseUrlProvider = { hubGraph.endpointRouter.activeBaseUrl.value },
        credentialProvider = {
            withContext(Dispatchers.IO) {
                hubGraph.session.authenticator.currentJwt() ?: hubGraph.session.ensureFreshToken()
            }
        },
        socketFactory = OkHttpVoiceAssistantSocketFactory(hubGraph.terminalHttpClient),
        onSendAgentMessage = { msg -> viewModel.sendVoiceMessage(msg) },
        onResolvePermission = { requestId, allow ->
            viewModel.resolvePermission(
                requestId,
                if (allow) app.hapi.companion.feature.chat.PermissionAction.Allow else app.hapi.companion.feature.chat.PermissionAction.Deny,
            )
        },
        scope = scope,
        // Web `registerVoiceHooksStore`: the context the connect payload and the
        // permission tool read — the session header, the window messages and
        // the pending requests the chat already holds.
        contextProvider = { viewModel.voiceContextSnapshot() },
    )

    init {
        // Web `voiceHooks` from `SessionChat`'s effects: new messages, new
        // permission requests and the ready edge flow into the live voice
        // session as the chat's context changes. The controller diffs them and
        // stays quiet while no voice session is up.
        scope.launch {
            viewModel.voiceContext.collect { voiceAssistant.onContextChanged(it) }
        }
    }

    override fun onCleared() {
        voiceAssistant.stop()
        dictation.cancel()
        // Leaving the chat for good (not rotation): un-sent uploaded
        // attachments are discarded after a best-effort hub delete (B-M3f;
        // attachments are not part of drafts v1).
        viewModel.discardAttachments()
        viewModel.stop()
        scope.cancel()
    }
}

/** Shell for the per-session interactive [TerminalViewModel]; keyed per hub+session. */
private class TerminalViewModelHolder(
    hubGraph: HubGraph,
    sessionId: String,
    fontPrefs: TerminalFontPrefs,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    private var gateway: SocketIoTerminalGateway? = null

    val viewModel = TerminalViewModel(
        sessionId = sessionId,
        sessionStore = hubGraph.sessionStore,
        gatewayFactory = { listener ->
            SocketIoTerminalGateway(
                baseUrlProvider = { hubGraph.endpointRouter.currentBaseUrl },
                sessionId = sessionId,
                tokenProvider = { hubGraph.session.ensureFreshToken() },
                listener = listener,
                scope = scope,
                httpClient = hubGraph.terminalHttpClient,
            ).also { created ->
                gateway = created
                created.setLifecycleForeground(hubGraph.lifecycleForeground.value)
                hubGraph.networkRoute.value?.let { route ->
                    created.onNetworkChanged(available = route.networkId != null, routeChanged = false)
                }
            }
        },
        fontPrefs = fontPrefs,
        scope = scope,
    )

    init {
        scope.launch {
            hubGraph.lifecycleForeground.collect { foreground ->
                gateway?.setLifecycleForeground(foreground)
            }
        }
        scope.launch {
            var previousRoute = hubGraph.networkRoute.value
            hubGraph.networkRoute.collect { route ->
                if (route == null) return@collect
                val routeChanged = previousRoute != null && previousRoute != route
                previousRoute = route
                gateway?.onNetworkChanged(available = route.networkId != null, routeChanged = routeChanged)
            }
        }
        scope.launch {
            hubGraph.endpointRouter.activeBaseUrl.drop(1).collect {
                gateway?.onEndpointChanged()
            }
        }
    }

    override fun onCleared() {
        viewModel.close()
        scope.cancel()
    }
}

/** Shell for the files browser (B-M4c); keyed per hub+session. */
private class FilesViewModelHolder(
    hubGraph: HubGraph,
    sessionId: String,
    strings: FilesStrings,
    // What the web keeps in localStorage (`hapi-directory-sort`, `hapi-files-tab`) and in sessionStorage
    // (`hapi-dir-expanded-<session>`): the page reads them on start and writes on every change.
    sortPrefs: DirectorySortPrefs,
    tabPrefs: FilesTabPrefs,
    expandPrefs: DirectoryExpandPrefs,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = FilesViewModel(
        sessionId = sessionId,
        gateway = ApiFilesGateway(hubGraph.session.api),
        scope = scope,
        strings = strings,
        sortSource = sortPrefs.sort,
        onSortChanged = sortPrefs::setSort,
        tabSource = tabPrefs.tab,
        onTabChanged = tabPrefs::setTab,
        expandedSource = expandPrefs.expandedPaths(hubGraph.hubUrl, sessionId),
        // The session's own path names the tree's root row and prefixes the absolute path a row can be copied as.
        sessions = hubGraph.sessionStore.sessions,
        onExpandedChanged = { expanded -> expandPrefs.setExpandedPaths(hubGraph.hubUrl, sessionId, expanded) },
    )

    override fun onCleared() {
        scope.cancel()
    }
}

/** Shell for the single-file viewer (B-M4c). */
private class FileViewerViewModelHolder(
    hubGraph: HubGraph,
    sessionId: String,
    path: String,
    staged: Boolean?,
    mode: ViewerMode?,
    line: Int?,
    strings: FileViewerStrings,
    workspacePath: String? = null,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = FileViewerViewModel(
        sessionId = sessionId,
        path = path,
        initialStaged = staged,
        initialMode = mode,
        focusLine = line,
        gateway = ApiFilesGateway(hubGraph.session.api),
        scope = scope,
        strings = strings,
        workspacePath = workspacePath,
        // Only for `metadata.supersededBySessionId`: a file follows the session
        // whose workspace it is read from (P6w).
        sessions = hubGraph.sessionStore.sessions,
    )

    override fun onCleared() {
        scope.cancel()
    }
}

/**
 * Shells for the settings graph (B-M4e). Settings/usage/storage are hub-scoped
 * (keys include the hub origin): a hub switch swaps in fresh state.
 */
@Composable
private fun SettingsDisplayRoute(graph: AppGraph, hubGraph: HubGraph, onBack: () -> Unit) {
    val holder = viewModel<DisplayViewModelHolder>(
        key = "settingsDisplay:${hubGraph.hubUrl}",
        factory = viewModelFactory { DisplayViewModelHolder(graph) },
    )
    SettingsDisplayScreen(viewModel = holder.viewModel, onBack = onBack)
}

private class DisplayViewModelHolder(graph: AppGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val viewModel = DisplayViewModel(graph.displayPrefs, scope)

    override fun onCleared() {
        scope.cancel()
    }
}

private class ChatSettingsViewModelHolder(graph: AppGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val viewModel = ChatSettingsViewModel(graph.chatPrefs, scope)

    override fun onCleared() {
        scope.cancel()
    }
}

private class ShortcutsViewModelHolder(graph: AppGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val viewModel = ShortcutsViewModel(graph.chatShortcutsPrefs, scope)

    override fun onCleared() {
        scope.cancel()
    }
}

private class ModelCatalogViewModelHolder(hubGraph: HubGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val viewModel = ModelCatalogViewModel(hubGraph.session.api, scope)

    override fun onCleared() {
        scope.cancel()
    }
}

private class VoiceSettingsViewModelHolder(graph: AppGraph, hubGraph: HubGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val player = AndroidVoicePreviewPlayer()
    val viewModel = VoiceSettingsViewModel(
        voicePrefs = graph.voicePrefs,
        dictationPrefs = graph.dictationPrefs,
        voiceApi = hubGraph.session.api,
        dictationApi = HapiDictationApi(hubGraph.session.api),
        isOwner = false,
        scope = scope,
        previewPlayer = player,
        resolveIsOwner = {
            withContext(Dispatchers.IO) {
                val jwt = hubGraph.session.authenticator.currentJwt() ?: hubGraph.session.ensureFreshToken()
                isOwnerNamespace(jwt)
            }
        },
    )

    override fun onCleared() {
        player.stop()
        scope.cancel()
    }
}

private class MachinesViewModelHolder(hubGraph: HubGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = MachinesViewModel(
        machineStore = hubGraph.machineStore,
        renameGateway = RenameMachineGateway { machineId, displayName ->
            scope.launch {
                hubGraph.session.api.renameMachine(machineId, displayName)
            }
        },
        scope = scope,
        sessionStore = hubGraph.sessionStore,
        // The five restart endpoints (web `useSessionRestartAll`'s `api`): a run the hub carries
        // out itself, watched by asking it how it goes.
        restartGateway = object : SessionRestartGateway {
            override suspend fun runAll(request: SessionRestartAllRequest): SessionRestartRunStarted =
                hubGraph.session.api.runSessionRestartAll(request)

            override suspend fun currentRun(): SessionRestartRun? =
                hubGraph.session.api.getCurrentSessionRestartRun()

            override suspend fun run(runId: String): SessionRestartRun =
                hubGraph.session.api.getSessionRestartRun(runId)

            override suspend fun cancelRun(runId: String): SessionRestartCancelResponse =
                hubGraph.session.api.cancelSessionRestartRun(runId)

            // P6s: what a run *would* do before anyone presses the button, and the one stale meter the operator can
            // clear from the confirm.
            override suspend fun plan(request: SessionRestartAllRequest): SessionRestartPlanCounts =
                hubGraph.session.api.previewSessionRestartAll(request)

            override suspend fun clearStale(meter: SessionRestartStaleJob) {
                hubGraph.session.api.clearRestartStaleJob(meter.sessionId, meter)
            }
        },
    )

    override fun onCleared() {
        viewModel.restart.close()
        scope.cancel()
    }
}

/** Encrypted preference reads and the fallback exchange both run off the UI thread. */
private suspend fun settingsAuthValue(hubGraph: HubGraph): String? = withContext(Dispatchers.IO) {
    try {
        hubGraph.session.ensureFreshToken()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }
}

private class SettingsViewModelHolder(
    graph: AppGraph,
    hubGraph: HubGraph,
    /** The hub directory skips General's `/health` probe. */
    probeHealth: Boolean = true,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = SettingsViewModel(
        themePrefs = graph.themePrefs,
        languagePrefs = graph.languagePrefs,
        hubUrl = hubGraph.hubUrl,
        authValueProvider = { settingsAuthValue(hubGraph) },
        fetchHealth = { hubGraph.session.api.health() },
        fetchHubSettings = { hubGraph.session.api.getHubSettings() },
        putHubSettings = { request -> hubGraph.session.api.updateHubSettings(request) },
        fetchFeatures = { hubGraph.refreshFeatures() },
        patchFeatures = { request -> hubGraph.patchFeatures(request) },
        scope = scope,
        probeHealth = probeHealth,
        fetchCursorRetry = { hubGraph.session.api.getPublicHubSettings().autoBridgeTransientModelErrors },
        updateCursorRetry = { hubGraph.session.api.setCursorAutoRetry(it).autoBridgeTransientModelErrors },
        fallbackUrlsFlow = graph.hubRegistry.state.map { it.fallbackUrlsFor(hubGraph.hubUrl) }.distinctUntilChanged(),
        activeBaseUrlFlow = hubGraph.endpointRouter.activeBaseUrl,
        saveFallbackUrls = { urls -> graph.hubRegistry.setFallbackUrls(hubGraph.hubUrl, urls) },
    )

    override fun onCleared() {
        scope.cancel()
    }
}

private class PasskeysViewModelHolder(hubGraph: HubGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = PasskeysViewModel(
        gateway = object : PasskeysGateway {
            override val hubUrl: String = hubGraph.hubUrl
            private val api = hubGraph.session.api
            override suspend fun list(): List<PasskeySummary> = api.getPasskeys().passkeys
            override suspend fun registerOptions(): String = api.passkeyRegisterOptions()
            override suspend fun registerVerify(response: JsonObject, name: String?) =
                api.passkeyRegisterVerify(response, name)
            override suspend fun delete(id: String) = api.deletePasskey(id)
        },
        scope = scope,
    )

    override fun onCleared() {
        scope.cancel()
    }
}

private class UsageViewModelHolder(hubGraph: HubGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = UsageViewModel(
        gateway = hubGraph.session.api::getUsageSummary,
        quotaStore = hubGraph.usageQuotaStore,
        scope = scope,
        foreground = hubGraph.lifecycleForeground,
        networkAvailable = hubGraph.networkRoute.map { it == null || it.networkId != null },
    )

    override fun onCleared() {
        scope.cancel()
    }
}

private class StorageViewModelHolder(hubGraph: HubGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = StorageViewModel(
        gateway = hubGraph.session.api::getSqliteStorageUsage,
        scope = scope,
    )

    override fun onCleared() {
        scope.cancel()
    }
}

/** Shell for the per-session scratchlist workbench (B-M4d). */
private class ScratchlistViewModelHolder(
    hubGraph: HubGraph,
    sessionId: String,
    appContext: Context,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = ScratchlistViewModel(
        sessionId = sessionId,
        store = hubGraph.scratchlistStore,
        scope = scope,
        importer = ContentResolverAttachmentImporter(appContext),
        // The session's row carries `metadata.supersededBySessionId`: the page
        // moves with the conversation when the hub hands it to a newer id
        // (P6x C; same source as the files browser, the viewer and the terminal).
        sessions = hubGraph.sessionStore.sessions,
    )

    override fun onCleared() {
        viewModel.stop()
        scope.cancel()
    }
}

/** Shell for the create form (B-M3d); draft persistence survives via prefs. */
private class NewSessionViewModelHolder(
    hubGraph: HubGraph,
    prefs: NewSessionPrefs,
    initialMachineId: String?,
    initialDirectory: String?,
    strings: NewSessionStrings,
    importStrings: (LocalImportFlavor) -> LocalImportStrings,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = NewSessionViewModel(
        gateway = ApiNewSessionGateway(hubGraph.session.api),
        machineStore = hubGraph.machineStore,
        prefs = prefs,
        scope = scope,
        initialMachineId = initialMachineId,
        initialDirectory = initialDirectory,
        strings = strings,
        importStrings = importStrings,
        // Web `refetchSessions` after a history import brought something in.
        refreshSessions = { hubGraph.sessionStore.refresh() },
        // `machine-agy-models-updated`: the agy rows of the open form follow the machine's listing.
        agyCatalogs = hubGraph.agyCatalogs,
    )

    override fun onCleared() {
        scope.cancel()
    }
}

/**
 * The one [PairingViewModel], scoped to the pairing nav-graph entry so the
 * landing/scan/manual destinations share pairing state and it is cleared as
 * soon as the graph pops.
 */
@Composable
private fun pairingViewModel(
    navController: NavHostController,
    entry: NavBackStackEntry,
): PairingViewModel {
    val graph = LocalAppGraph.current
    val parentEntry = remember(entry) { navController.getBackStackEntry(Routes.PAIRING) }
    return viewModel(
        viewModelStoreOwner = parentEntry,
        factory = viewModelFactory {
            PairingViewModel(
                clientFactory = graph.pairingClientFactory,
                credentialStore = graph.credentialStore,
                registry = graph.hubRegistry,
                onRepaired = { graph.invalidateActiveHub() },
            )
        },
    )
}

/** Pairing finished: clear any stale notice and land on home, stack reset. */
@Composable
private fun NavigateHomeOnSuccess(navController: NavHostController, state: PairingUiState) {
    val graph = LocalAppGraph.current
    LaunchedEffect(state) {
        if (state is PairingUiState.Success) {
            graph.pairingNotice.value = null
            navController.navigateClearingBackStack(Routes.HOME)
        }
    }
}

internal val hubScopedSessionRoutes = setOf(
    Routes.CHAT,
    Routes.TERMINAL,
    Routes.FILES,
    Routes.FILE_VIEWER,
    Routes.SCRATCHLIST,
)

@Composable
internal fun HandleActiveHubNavigation(navController: NavHostController, activeHubUrl: String?) {
    // Restore the Hub alongside the back stack: the effect also runs on
    // first composition, which by itself does not indicate a Hub switch.
    var lastHandledHubUrl by rememberSaveable { mutableStateOf(activeHubUrl) }
    LaunchedEffect(activeHubUrl) {
        val hubChanged = lastHandledHubUrl != activeHubUrl
        lastHandledHubUrl = activeHubUrl
        val currentEntry = navController.currentBackStackEntry
        val currentRoute = currentEntry?.destination?.route
        if (activeHubUrl == null) {
            val onPairing = navController.currentDestination
                ?.hierarchy?.any { it.route == Routes.PAIRING } == true
            if (!onPairing) {
                navController.navigateClearingBackStack(Routes.PAIRING)
            }
        } else if (hubChanged || (currentRoute == Routes.CHAT && currentEntry?.isChatFromHub(activeHubUrl) != true)) {
            if (currentRoute in hubScopedSessionRoutes) {
                if (!navController.popBackStack(Routes.HOME, inclusive = false)) {
                    navController.navigateClearingBackStack(Routes.HOME)
                }
            } else if (
                currentRoute == Routes.SHARE &&
                navController.previousBackStackEntry?.destination?.route in hubScopedSessionRoutes
            ) {
                // The pending share lives in the inbox. Keep its picker open, but
                // don't let Cancel or Back reveal a session from the old Hub.
                val requestId = currentEntry?.arguments?.getString("requestId") ?: return@LaunchedEffect
                if (!navController.popBackStack(Routes.HOME, inclusive = false)) {
                    // A notification can open chat directly over pairing, without Home.
                    navController.navigateClearingBackStack(Routes.HOME)
                }
                navController.navigate(Routes.share(requestId))
            }
        }
    }
}

private fun NavHostController.navigateClearingBackStack(route: String) {
    navigate(route) {
        popUpTo(0) { inclusive = true }
        launchSingleTop = true
    }
}

/** Why the app fell back to pairing (resolved with a Context at the emit site). */
private fun terminalNoticeRes(reason: AuthTerminalReason): Int = when (reason) {
    AuthTerminalReason.ACCESS_TOKEN_REJECTED -> R.string.pairing_notice_token_revoked
    AuthTerminalReason.PASSKEY_SESSION_INVALID -> R.string.pairing_notice_passkey_session_invalid
    AuthTerminalReason.RETRY_EXHAUSTED -> R.string.pairing_notice_retry_exhausted
    AuthTerminalReason.MISSING_CREDENTIALS -> R.string.pairing_notice_missing_credentials
}

/** Resource-resolved [FilesStrings] (B-M5a Strings seam). */
private fun filesStrings(context: Context) = FilesStrings(
    gitStatusUnavailable = context.getString(R.string.files_error_git_status),
    unstagedDiffUnavailable = context.getString(R.string.files_error_unstaged_diff),
    stagedDiffUnavailable = context.getString(R.string.files_error_staged_diff),
    unknownError = context.getString(R.string.files_error_unknown),
    listDirectoryFailed = context.getString(R.string.files_error_list),
    listDirectoryFailedWithDetail = context.getString(R.string.files_error_list_detail),
    searchFailed = context.getString(R.string.files_error_search),
    searchFailedWithDetail = context.getString(R.string.files_error_search_detail),
    gitStatusUnavailableWithDetail = context.getString(R.string.files_error_git_status_detail),
)

/** Resource-resolved [FileViewerStrings] (B-M5a Strings seam). */
private fun fileViewerStrings(context: Context) = FileViewerStrings(
    loadDiffFailed = context.getString(R.string.files_error_load_diff),
    readFileFailed = context.getString(R.string.files_error_read_file),
)

/** Resource-resolved [NewSessionStrings] (B-M5a Strings seam). */
private fun newSessionStrings(context: Context) = NewSessionStrings(
    worktreeMissing = context.getString(R.string.new_session_error_worktree_missing),
    directoryMissing = context.getString(R.string.new_session_error_directory_missing),
    directoryMissingConfirm = context.getString(R.string.new_session_error_directory_missing_confirm),
    createFailed = context.getString(R.string.new_session_error_create),
    codexModelsFailed = context.getString(R.string.new_session_error_codex_models),
    modelsFailedDetail = context.getString(R.string.new_session_error_models_detail),
    worktreeNameInvalid = context.getString(R.string.new_session_error_worktree_name),
    directoryOutsideWorkspaceRoots = context.getString(R.string.new_session_error_directory_outside_workspace_roots),
    directoryLookupFailed = context.getString(R.string.directory_browser_error),
    agentAvailabilityFailed = context.getString(R.string.new_session_error_agent_availability),
    runnerUpgradeRequired = context.getString(R.string.new_session_error_runner_upgrade_required),
    selectedAgentUnavailable = context.getString(R.string.new_session_error_selected_agent_unavailable),
    grokAutoUnavailable = context.getString(R.string.new_session_grok_auto_unavailable),
    modelDefault = context.getString(R.string.new_session_model_default),
    claudeModelNotListed = context.getString(R.string.new_session_model_not_listed),
    modelUnavailableReason = { reasonCode -> context.getString(modelUnavailableReasonRes(reasonCode)) },
)
