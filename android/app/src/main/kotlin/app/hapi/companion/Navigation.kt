package app.hapi.companion

import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavDestination.Companion.hierarchy
import androidx.navigation.NavHostController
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
import app.hapi.companion.feature.agentterminal.AgentTerminalViewModel
import app.hapi.companion.feature.agentterminal.SocketIoAgentTerminalGateway
import app.hapi.companion.feature.chat.attachments.AttachmentPreparer
import app.hapi.companion.feature.chat.attachments.PrepareResult
import app.hapi.companion.feature.chat.attachments.ScratchlistPromoter
import app.hapi.companion.feature.chat.blocks.fetchGeneratedMediaFile
import app.hapi.companion.feature.chat.composer.DictationController
import app.hapi.companion.feature.chat.composer.HapiDictationApi
import app.hapi.companion.feature.chat.composer.MediaRecorderDictation
import app.hapi.companion.feature.files.ApiFilesGateway
import app.hapi.companion.feature.files.DirectoryExpandPrefs
import app.hapi.companion.feature.files.DirectorySortPrefs
import app.hapi.companion.feature.files.FilePaths
import app.hapi.companion.feature.files.FileViewerScreen
import app.hapi.companion.feature.files.FileViewerStrings
import app.hapi.companion.feature.files.FileViewerViewModel
import app.hapi.companion.feature.files.FilesScreen
import app.hapi.companion.feature.files.FilesStrings
import app.hapi.companion.feature.files.FilesViewModel
import app.hapi.companion.feature.files.MarkdownPreviewPrefs
import app.hapi.companion.feature.files.PendingDownloadPrefs
import app.hapi.companion.feature.files.ViewerMode
import app.hapi.companion.feature.home.HomeScreen
import app.hapi.companion.feature.newsession.ApiNewSessionGateway
import app.hapi.companion.feature.newsession.NewSessionPrefs
import app.hapi.companion.feature.newsession.NewSessionScreen
import app.hapi.companion.feature.newsession.NewSessionStrings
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
import app.hapi.companion.feature.sessions.ApiSessionExportFetcher
import app.hapi.companion.feature.sessions.InMemorySessionListOrderStore
import app.hapi.companion.feature.sessions.SessionExportSupport
import app.hapi.companion.feature.sessions.SessionListOrderStore
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.feature.share.ShareScreen
import app.hapi.companion.feature.share.ShareSessionGateway
import app.hapi.companion.feature.share.ShareTarget
import app.hapi.companion.feature.share.ShareTargetController
import app.hapi.companion.feature.settings.DictationSettingsViewModel
import app.hapi.companion.feature.settings.MachinesScreen
import app.hapi.companion.feature.settings.MachinesViewModel
import app.hapi.companion.feature.settings.PasskeysGateway
import app.hapi.companion.feature.settings.PasskeysScreen
import app.hapi.companion.feature.settings.PasskeysViewModel
import app.hapi.companion.feature.settings.RenameMachineGateway
import app.hapi.companion.feature.settings.SettingsGeneralScreen
import app.hapi.companion.feature.settings.SettingsHubScreen
import app.hapi.companion.feature.settings.SettingsViewModel
import app.hapi.companion.feature.settings.StorageScreen
import app.hapi.companion.feature.settings.StorageViewModel
import app.hapi.companion.feature.settings.UsageScreen
import app.hapi.companion.feature.settings.UsageViewModel
import app.hapi.companion.feature.terminal.SharedPrefsTerminalFontPrefs
import app.hapi.companion.feature.terminal.SocketIoTerminalGateway
import app.hapi.companion.feature.terminal.TerminalEventListener
import app.hapi.companion.feature.terminal.TerminalScreen
import app.hapi.companion.feature.terminal.TerminalViewModel
import app.hapi.data.HubSession
import app.hapi.data.auth.AuthTerminalReason
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.protocol.wire.PasskeySummary
import app.hapi.protocol.wire.SessionListOrder
import kotlinx.serialization.json.JsonObject
import java.util.Base64
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.coroutines.cancellation.CancellationException

object Routes {
    const val HOME = "home"
    const val SHARE = "share/{requestId}"
    fun share(requestId: String) = "share/$requestId"

    /** Hex digits for [encodeRouteArg] (uppercase, like JS encodeURIComponent). */
    private val HEX = "0123456789ABCDEF".toCharArray()

    /**
     * Percent-encode a single path-segment route argument: every byte outside
     * the RFC 3986 unreserved set (`A-Za-z0-9-._~`) becomes `%XX`.
     *
     * Navigation matches deep-link routes against the *encoded* URI string and
     * a `{arg}` group cannot span a literal `/`, so a decoded session id like
     * `a/b` interpolated raw (`chat/a/b`) fails to match `chat/{sessionId}`.
     * The library percent-decodes the matched group once when handing it to
     * `entry.arguments` (its `NavUriUtils.decode` == `Uri.decode`, same
     * `%XX`-UTF-8 semantics as the web router), so encoding at interpolation
     * is the whole round trip — consumers keep reading plain decoded ids.
     * Unreserved ids (hub UUIDs) encode to themselves, so existing route
     * strings are unchanged. ChatHost's inspector routes use `Uri.encode`
     * for the same reason.
     */
    fun encodeRouteArg(value: String): String = buildString(value.length) {
        for (byte in value.toByteArray(Charsets.UTF_8)) {
            val c = byte.toInt() and 0xFF
            when {
                c in 'A'.code..'Z'.code || c in 'a'.code..'z'.code || c in '0'.code..'9'.code ||
                    c == '-'.code || c == '.'.code || c == '_'.code || c == '~'.code -> append(c.toChar())
                else -> {
                    append('%')
                    append(HEX[c ushr 4])
                    append(HEX[c and 0xF])
                }
            }
        }
    }

    /** Read-only chat (B-M2d2); `sessionId` is [encodeRouteArg]-encoded in the route. */
    const val CHAT = "chat/{sessionId}"

    fun chat(sessionId: String) = "chat/${encodeRouteArg(sessionId)}"

    /**
     * Whether tapping a session citation should navigate at all, and how.
     *
     * Chat A and chat B share one destination id (`chat/{sessionId}`), and
     * Navigation Compose's `launchSingleTop` matches destination *id* even
     * when the arguments differ — so single-top would REPLACE A's entry with
     * B and Back would skip A (home → A → citation B → Back landed on home).
     * A citation to a DIFFERENT session therefore takes the default push
     * (web SPA `history.pushState` parity: the cited chat sits above the
     * citing one, so Back returns to the citing conversation and its draft).
     *
     * Citing the chat already on top is a no-op instead: pushing an identical
     * entry would add a dead duplicate to the stack.
     */
    fun isSelfCitation(currentSessionId: String?, targetId: String): Boolean = currentSessionId == targetId

    /** Session files browser (B-M4c): Changes / Browse / Search tabs. */
    const val FILES = "chat/{sessionId}/files"

    fun files(sessionId: String) = "chat/${encodeRouteArg(sessionId)}/files"

    /**
     * File viewer (B-M4c). `path` is base64url (no padding) so slashes and
     * specials survive the route pattern — the web twin does the same
     * (`encodeBase64` in `files.tsx`). `staged` picks the diff side, `mode`
     * (`diff`/`file`) the initial mode, `line` a citation line hint.
     */
    const val FILE_VIEWER = "chat/{sessionId}/file?path={path}&staged={staged}&mode={mode}&line={line}"

    fun fileViewer(
        sessionId: String,
        path: String,
        staged: Boolean? = null,
        mode: String? = null,
        line: Int? = null,
    ): String = buildString {
        append("chat/").append(encodeRouteArg(sessionId)).append("/file?path=").append(encodeFilePath(path))
        staged?.let { append("&staged=").append(it) }
        mode?.let { append("&mode=").append(it) }
        line?.let { append("&line=").append(it) }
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

    fun scratchlist(sessionId: String) = "chat/${encodeRouteArg(sessionId)}/scratchlist"

    /** Interactive remote terminal, pushed above its chat. */
    const val TERMINAL = "chat/{sessionId}/terminal"

    fun terminal(sessionId: String) = "chat/${encodeRouteArg(sessionId)}/terminal"

    /** New-session form (B-M3d); optional machine preselect. */
    const val NEW_SESSION = "newSession?machineId={machineId}"

    fun newSession(machineId: String? = null) =
        if (machineId == null) "newSession" else "newSession?machineId=$machineId"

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

    /** Machines management (rename) under settings (web `/settings/machines`). */
    const val SETTINGS_MACHINES = "settings/machines"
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
    val activeHubGraph by graph.activeHubGraph.collectAsState()
    val shares by graph.shareInbox.batches.collectAsState()
    val pendingShare = shares.firstOrNull()
    val shareIntakeFailed by graph.shareIntakeFailed.collectAsState()
    val currentEntry by navController.currentBackStackEntryAsState()
    val navigationScope = rememberCoroutineScope()
    val composedChat = remember { mutableStateOf<ComposedChat?>(null) }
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

    // A push notification was tapped (B-M4a): open that session's chat over
    // home. Multi-hub caveat: the payload names no hub, so the chat opens
    // against the ACTIVE hub — for a session living on another paired hub the
    // screen shows its not-found state (the workers, by contrast, do resolve
    // across hubs; see PushActionRunner). Unpaired app: ignore.
    val pendingOpenSession by graph.pendingOpenSessionId.collectAsState()
    LaunchedEffect(pendingOpenSession) {
        val sessionId = pendingOpenSession ?: return@LaunchedEffect
        graph.pendingOpenSessionId.value = null
        if (graph.hubRegistry.activeHubUrl != null) {
            navController.navigate(Routes.chat(sessionId)) {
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
            if (currentEntry?.arguments?.getString("sessionId") == target.sessionId) return@LaunchedEffect
            // In particular, return to the very same chat holder when sharing
            // to the chat that was already open: preserve its attachment tray.
            if (!navController.popBackStack(Routes.chat(target.sessionId), inclusive = false)) {
                navController.navigate(Routes.chat(target.sessionId)) {
                    popUpTo(Routes.HOME)
                    launchSingleTop = true
                }
            }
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
        AlertDialog(
            onDismissRequest = { graph.shareIntakeFailed.value = false },
            title = { Text(stringResource(R.string.share_error_title)) },
            text = { Text(stringResource(R.string.share_receive_failed)) },
            confirmButton = { TextButton(onClick = { graph.shareIntakeFailed.value = false }) {
                Text(stringResource(R.string.share_ok))
            } },
        )
    } else if (shares.size > 1) {
        AlertDialog(
            onDismissRequest = { navigationScope.launch { graph.runShareAction {
                shares.firstOrNull()?.let { graph.shareInbox.keepOnly(it.id) }
            } } },
            title = { Text(stringResource(R.string.share_replace_title)) },
            text = { Text(stringResource(R.string.share_replace_message)) },
            confirmButton = { TextButton(onClick = {
                navigationScope.launch { graph.runShareAction {
                    shares.lastOrNull()?.let { graph.shareInbox.keepOnly(it.id) }
                } }
            }) { Text(stringResource(R.string.share_replace_current)) } },
            dismissButton = { TextButton(onClick = {
                navigationScope.launch { graph.runShareAction {
                    shares.firstOrNull()?.let { graph.shareInbox.keepOnly(it.id) }
                } }
            }) { Text(stringResource(R.string.share_keep_current)) } },
        )
    }

    NavHost(navController = navController, startDestination = startDestination) {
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
                    navController.popBackStack()
                } } },
            )
        }
        composable(Routes.HOME) {
            val activeHubUrl = registryState.activeHubUrl ?: return@composable
            val hubGraph = activeHubGraph ?: return@composable
            val scope = rememberCoroutineScope()
            val holder = viewModel<SessionListViewModelHolder>(
                key = "sessions",
                factory = viewModelFactory { SessionListViewModelHolder() },
            )
            HomeScreen(
                viewModel = holder.forHub(hubGraph, graph.sessionListOrderPrefs),
                activeHubUrl = activeHubUrl,
                pairedHubs = registryState.hubs,
                onSwitchHub = { hub -> scope.launch { graph.hubRegistry.setActiveHub(hub) } },
                onPairAnotherHub = { navController.navigate(Routes.PAIRING) },
                onSignOut = { scope.launch { graph.signOut(activeHubUrl) } },
                onOpenSession = { sessionId -> navController.navigate(Routes.chat(sessionId)) },
                onNewSession = { navController.navigate(Routes.newSession()) },
                onOpenSettings = { navController.navigate(Routes.SETTINGS) },
                connectionChrome = hubGraph.connectionChrome,
                runnerSkewChrome = hubGraph.runnerSkewChrome,
                sessionExport = remember(hubGraph, graph) {
                    SessionExportSupport(
                        fetcher = ApiSessionExportFetcher(hubGraph.session.api),
                        formatStore = graph.sessionExportFormatStore,
                    )
                },
            )
        }

        composable(Routes.SETTINGS) {
            val hubGraph = activeHubGraph ?: return@composable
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
                dictation = holder.dictation,
                onBack = { navController.popBackStack() },
            )
        }

        composable(Routes.SETTINGS_MACHINES) {
            val hubGraph = activeHubGraph ?: return@composable
            val holder = viewModel<MachinesViewModelHolder>(
                key = "settingsMachines:${hubGraph.hubUrl}",
                factory = viewModelFactory { MachinesViewModelHolder(hubGraph) },
            )
            MachinesScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
            )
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
            val holder = viewModel<StorageViewModelHolder>(
                key = "settingsStorage:${hubGraph.hubUrl}",
                factory = viewModelFactory { StorageViewModelHolder(hubGraph) },
            )
            StorageScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
            )
        }

        composable(
            route = Routes.CHAT,
            arguments = listOf(navArgument("sessionId") { type = NavType.StringType }),
        ) { entry ->
            val sessionId = entry.arguments?.getString("sessionId") ?: return@composable
            val hubGraph = activeHubGraph?.takeIf { it.hubUrl == registryState.activeHubUrl } ?: return@composable
            val appContext = LocalContext.current.applicationContext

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
                        hubGraph, sessionId, appContext,
                        graph.dictationProviderId, graph.dictationLanguage,
                    )
                },
            )
            DisposableEffect(holder) {
                composedChat.value = ComposedChat(hubGraph.hubUrl, holder.viewModel)
                onDispose {
                    if (composedChat.value?.viewModel === holder.viewModel) composedChat.value = null
                }
            }
            val assignedShare = pendingShare?.takeIf { it.target == ShareTarget(hubGraph.hubUrl, sessionId) }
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
            ChatHost(
                viewModel = holder.viewModel,
                media = remember(hubGraph, sessionId, appContext) {
                    ChatMedia(
                        imageLoader = hubGraph.imageLoader,
                        generatedImageUrl = { imageId ->
                            hubGraph.generatedImageUrl(sessionId, imageId)
                        },
                        // Non-image generated media (video/audio/file): same
                        // endpoint, same authed client (JWT + silent 401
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
                        // Markdown images pointing at workspace files
                        // (`![](chart.png)`) load through the session-file
                        // loader for this session. The workspace root used to
                        // containment-check absolute paths (web `workspacePath`)
                        // rides on the media object from ChatScreen, where the
                        // session detail is in scope.
                        sessionFileImageLoader = hubGraph.sessionFileImageLoader,
                        sessionId = sessionId,
                        peerWorkspacePath = { peerId ->
                            val sessions by hubGraph.sessionStore.sessions.collectAsState()
                            sessions.firstOrNull { it.id == peerId }?.metadata?.path
                        },
                    )
                },
                onBack = closeChat,
                onNavigateToSession = { supersededId ->
                    // Resume/reopen handed the conversation to a different id:
                    // replace this chat entry with the superseding session.
                    navController.navigate(Routes.chat(supersededId)) {
                        popUpTo(Routes.CHAT) { inclusive = true }
                    }
                },
                dictation = holder.dictation,
                onOpenFiles = { navController.navigate(Routes.files(sessionId)) },
                onOpenFile = { path, line ->
                    // Chat citations open full mode; the cited line renders as
                    // a hint chip (no per-line highlight — B-M4c trade-off).
                    navController.navigate(Routes.fileViewer(sessionId, path, mode = "file", line = line))
                },
                onOpenSessionFile = { targetId, path, line ->
                    navController.navigate(Routes.fileViewer(targetId, path, mode = "file", line = line))
                },
                onOpenSession = { targetId -> navController.navigateToCitedSession(targetId) },
                onOpenScratchlist = { navController.navigate(Routes.scratchlist(sessionId)) },
                onOpenTerminal = { navController.navigate(Routes.terminal(sessionId)) },
                agentTerminal = holder.agentTerminal,
                sessionExport = remember(hubGraph, graph) {
                    SessionExportSupport(
                        fetcher = ApiSessionExportFetcher(hubGraph.session.api),
                        formatStore = graph.sessionExportFormatStore,
                    )
                },
            )
        }

        composable(
            route = Routes.FILES,
            arguments = listOf(navArgument("sessionId") { type = NavType.StringType }),
        ) { entry ->
            val sessionId = entry.arguments?.getString("sessionId") ?: return@composable
            val hubGraph = activeHubGraph ?: return@composable
            val filesContext = LocalContext.current
            val appContext = filesContext.applicationContext
            val holder = viewModel<FilesViewModelHolder>(
                key = "files:${hubGraph.hubUrl}:$sessionId",
                factory = viewModelFactory {
                    FilesViewModelHolder(
                        hubGraph,
                        sessionId,
                        filesStrings(filesContext),
                        graph.directorySortPrefs,
                        graph.directoryExpandPrefs,
                        graph.pendingDownloadPrefs,
                    )
                },
            )
            // "Add to composer" reuses the chat ViewModel of the entry below
            // this route (same holder key + the chat entry as owner), so the
            // backticked reference lands in the live composer draft, not a
            // stale one. Guarded: without a chat below, the menu item hides
            // (web `canAddToComposer` twin).
            val chatEntry = remember(entry) {
                runCatching { navController.getBackStackEntry(Routes.CHAT) }.getOrNull()
            }
            val chatHolder = chatEntry?.let { owner ->
                viewModel<ChatViewModelHolder>(
                    viewModelStoreOwner = owner,
                    key = "chat:${hubGraph.hubUrl}:$sessionId",
                    factory = viewModelFactory {
                        ChatViewModelHolder(
                            hubGraph, sessionId, appContext,
                            graph.dictationProviderId, graph.dictationLanguage,
                        )
                    },
                )
            }
            FilesScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
                onOpenFile = { path, staged ->
                    navController.navigate(Routes.fileViewer(sessionId, path, staged = staged))
                },
                onAddFileToComposer = chatHolder?.let { chat ->
                    { path ->
                        chat.viewModel.insertComposerText(FilePaths.formatFileReference(path))
                        navController.popBackStack()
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
            ),
        ) { entry ->
            val sessionId = entry.arguments?.getString("sessionId") ?: return@composable
            val hubGraph = activeHubGraph ?: return@composable
            val encodedPath = entry.arguments?.getString("path") ?: return@composable
            val path = Routes.decodeFilePath(encodedPath) ?: return@composable
            val staged = entry.arguments?.getString("staged")?.toBooleanStrictOrNull()
            val mode = when (entry.arguments?.getString("mode")) {
                "diff" -> ViewerMode.DIFF
                "file" -> ViewerMode.FILE
                else -> null
            }
            val line = entry.arguments?.getString("line")?.toIntOrNull()
            val viewerContext = LocalContext.current
            val holder = viewModel<FileViewerViewModelHolder>(
                key = "file:${hubGraph.hubUrl}:$sessionId:$encodedPath:$staged:$mode",
                factory = viewModelFactory {
                    FileViewerViewModelHolder(
                        hubGraph, sessionId, path, staged, mode, line,
                        fileViewerStrings(viewerContext),
                        graph.markdownPreviewPrefs,
                        graph.pendingDownloadPrefs,
                    )
                },
            )
            FileViewerScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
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
            // "Send to composer" reuses the chat ViewModel of the entry below
            // this route (same holder key + the chat entry as owner), so the
            // inserted text lands in the live composer state, not a stale
            // draft. Guarded: without a chat below, the affordance hides.
            val chatEntry = remember(entry) {
                runCatching { navController.getBackStackEntry(Routes.CHAT) }.getOrNull()
            }
            val chatHolder = chatEntry?.let { owner ->
                viewModel<ChatViewModelHolder>(
                    viewModelStoreOwner = owner,
                    key = "chat:${hubGraph.hubUrl}:$sessionId",
                    factory = viewModelFactory {
                        ChatViewModelHolder(
                            hubGraph, sessionId, appContext,
                            graph.dictationProviderId, graph.dictationLanguage,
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
                        chat.viewModel.promoteScratchlistEntryToComposer(scratchEntry)
                        navController.popBackStack()
                    }
                },
                // "Send to queue" stays on this screen (busy state machine +
                // entry delete live in the scratchlist ViewModel); true =
                // hub accepted.
                onSendToQueue = chatHolder?.let { chat -> chat.viewModel::sendScratchlistEntryToQueue },
            )
            // Session supersession from the scratchlist route: a queue
            // promote on an inactive session can resume into a different
            // session id. ChatHost's event collector is out of composition
            // while this destination covers it (no-replay SharedFlow), so
            // the chat ViewModel retains the id as consumable state and it
            // is handled here — after the promote settles (staging, send
            // and the accepted entry delete all live under the busy flag),
            // replace the chat stack with the superseding session so Back
            // never returns to the obsolete id. The claim is a
            // compare-and-set: if Back cancels this wait, ChatHost consumes
            // the retained id on return instead (never both).
            val supersededChat = chatHolder?.viewModel
            val supersededBy = supersededChat?.supersededBySessionId?.collectAsState()?.value
            LaunchedEffect(supersededBy, supersededChat, holder) {
                if (supersededBy != null) {
                    holder.viewModel.busyPromoteEntryId.first { it == null }
                    if (supersededChat.consumeSupersededBySessionId(supersededBy)) {
                        navController.navigate(Routes.chat(supersededBy)) {
                            popUpTo(Routes.CHAT) { inclusive = true }
                        }
                    }
                }
            }
        }

        composable(
            route = Routes.TERMINAL,
            arguments = listOf(navArgument("sessionId") { type = NavType.StringType }),
        ) { entry ->
            val sessionId = entry.arguments?.getString("sessionId") ?: return@composable
            val hubGraph = activeHubGraph ?: return@composable
            val appContext = LocalContext.current.applicationContext
            val holder = viewModel<TerminalViewModelHolder>(
                key = "terminal:${hubGraph.hubUrl}:$sessionId",
                factory = viewModelFactory { TerminalViewModelHolder(hubGraph, sessionId, appContext) },
            )
            TerminalScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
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
            ),
        ) { entry ->
            val hubGraph = activeHubGraph ?: return@composable
            val machineId = entry.arguments?.getString("machineId")
            val formContext = LocalContext.current
            val holder = viewModel<NewSessionViewModelHolder>(
                key = "newSession:${hubGraph.hubUrl}",
                factory = viewModelFactory {
                    NewSessionViewModelHolder(
                        hubGraph, graph.newSessionPrefs, machineId,
                        newSessionStrings(formContext),
                    )
                },
            )
            NewSessionScreen(
                viewModel = holder.viewModel,
                onBack = { navController.popBackStack() },
                onCreated = { sessionId ->
                    // Navigate-replace: the form pops so back from the new
                    // chat lands on the session list, not a stale form.
                    navController.navigate(Routes.chat(sessionId)) {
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
                    notice = notice ?: pendingShare?.let { stringResource(R.string.share_pair_first) },
                    onDismissNotice = {
                        if (notice != null) graph.pairingNotice.value = null
                        else pendingShare?.let { batch -> navigationScope.launch { graph.runShareAction { graph.shareInbox.discard(batch.id) } } }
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
                NavigateHomeOnSuccess(navController, state)

                ManualEntryScreen(
                    state = state,
                    onPair = viewModel::pair,
                    onBack = { navController.popBackStack() },
                    onDismissError = viewModel::dismissError,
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

    fun forHub(hubGraph: HubGraph, orderStore: SessionListOrderStore): SessionListViewModel {
        model?.takeIf { graph === hubGraph }?.let { return it }
        model?.stop()
        scope?.cancel()
        val nextScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        graph = hubGraph
        scope = nextScope
        return SessionListViewModel(
            sessionStore = hubGraph.sessionStore,
            machineStore = hubGraph.machineStore,
            lastSeenStore = hubGraph.lastSeenStore,
            scope = nextScope,
            hubKey = hubGraph.hubUrl,
            connectionState = hubGraph.sseEngine.connectionState(SseSubscriptionKey.Global),
            orderStore = orderStore,
            cursorChatStoreProbe = hubGraph.session.api::getCursorChatStoreStatus,
        ).also { model = it }
    }

    override fun onCleared() {
        model?.stop()
        scope?.cancel()
    }
}

/** Same shell for the per-session [ChatViewModel] (+ its dictation controller). */
private class ChatViewModelHolder(
    hubGraph: HubGraph,
    sessionId: String,
    appContext: Context,
    // Defaults keep the holder compilable for callers that predate dictation
    // overrides (e.g. forks with extra chat entry points): null flows mean
    // auto provider + auto language, i.e. the pre-override behavior.
    dictationProviderId: StateFlow<String?> = MutableStateFlow(null),
    dictationLanguage: StateFlow<String?> = MutableStateFlow(null),
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val attachmentPreparer = AttachmentPreparer(appContext)

    val viewModel = ChatViewModel(
        sessionId = sessionId,
        api = hubGraph.session.api,
        sessionStore = hubGraph.sessionStore,
        machineStore = hubGraph.machineStore,
        lastSeenStore = hubGraph.lastSeenStore,
        messageWindows = hubGraph.messageWindows,
        sseEngine = hubGraph.sseEngine,
        syncTargets = hubGraph.syncTargets,
        scope = scope,
        drafts = hubGraph.chatDrafts,
        scratchlist = hubGraph.scratchlistStore,
        recentSkills = hubGraph.recentSkills(sessionId),
        lifecycleForeground = hubGraph.lifecycleForeground,
        globalConnectionNotice = hubGraph.connectionChrome.notice,
        // Scratchlist promote seams (web `scratchlistAttachmentFlow.ts`):
        // hub blob fetch + the Android pick pipeline for rehydration.
        scratchlistBlobFetcher = ScratchlistPromoter.AttachmentFetcher { id, attachmentId ->
            try {
                hubGraph.session.api.getScratchlistAttachment(id, attachmentId)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
        },
        scratchlistPickPreparer = ScratchlistPromoter.PickPreparer { attachment, bytes, mimeType ->
            val resolved = mimeType.takeIf { it.isNotBlank() } ?: attachment.mimeType
            when (val prepared = attachmentPreparer.prepareFetched(attachment.filename, resolved, bytes)) {
                is PrepareResult.Ready -> prepared.attachment
                else -> null
            }
        },
    )

    /**
     * Holder-scoped so a recording survives rotation; [onCleared] discards
     * any take still open when the screen goes away for good. The provider /
     * language overrides read the app-graph caches live, so settings changes
     * apply from the next take without recreating the chat.
     */
    val dictation = DictationController(
        api = HapiDictationApi(hubGraph.session.api),
        recorder = MediaRecorderDictation(appContext),
        scope = scope,
        preferredProviderId = { dictationProviderId.value },
        languageCode = { dictationLanguage.value },
    )

    /**
     * Agent PTY panel, chat-embedded. Lives with the chat VM so the
     * socket (and its unsubscribe-on-destroy) follows the chat screen's
     * lifetime, not the panel's show/hide toggles. Lazy: it only connects
     * once the panel is first opened (web connects at hidden mount).
     */
    val agentTerminal = AgentTerminalViewModel(
        sessionId = sessionId,
        sessionStore = hubGraph.sessionStore,
        gatewayFactory = { listener: app.hapi.companion.feature.agentterminal.AgentTerminalEventListener ->
            SocketIoAgentTerminalGateway(
                baseUrl = hubGraph.hubUrl,
                sessionId = sessionId,
                tokenProvider = { hubGraph.session.freshTerminalToken() },
                listener = listener,
                scope = scope,
                httpClient = hubGraph.terminalHttpClient,
            )
        },
        scope = scope,
    )

    // Tear down the agent PTY immediately if the active hub switches or signs
    // out before navigation pops this chat entry; disposed in onCleared() so
    // HubGraph.scope never retains a closed holder.
    private val hubCloseHandle = hubGraph.scope.coroutineContext[Job]?.invokeOnCompletion {
        agentTerminal.close()
    }

    override fun onCleared() {
        hubCloseHandle?.dispose()
        dictation.cancel()
        // Leaving the chat for good (not rotation): un-sent uploaded
        // attachments are discarded after a best-effort hub delete (B-M3f;
        // attachments are not part of drafts v1).
        viewModel.discardAttachments()
        viewModel.stop()
        // Best-effort unsubscribe + socket stop before the scope dies (the
        // hub also idles the stream on socket-level disconnect).
        agentTerminal.close()
        scope.cancel()
    }
}

/** Shell for the files browser (B-M4c); keyed per hub+session. */
private class FilesViewModelHolder(
    hubGraph: HubGraph,
    sessionId: String,
    strings: FilesStrings,
    sortPrefs: DirectorySortPrefs,
    expandPrefs: DirectoryExpandPrefs,
    pendingDownloadPrefs: PendingDownloadPrefs,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val pendingOwner = "files:${hubGraph.hubUrl}:$sessionId"

    val viewModel = FilesViewModel(
        sessionId = sessionId,
        gateway = ApiFilesGateway(hubGraph.session.api),
        scope = scope,
        strings = strings,
        sortSource = sortPrefs.sort,
        onSortChanged = { sort -> sortPrefs.setSort(sort) },
        expandedSource = expandPrefs.expandedPaths(hubGraph.hubUrl, sessionId),
        onExpandedChanged = { paths -> expandPrefs.setExpandedPaths(hubGraph.hubUrl, sessionId, paths) },
        pendingDownloadSource = pendingDownloadPrefs.pendingDownload(pendingOwner),
        onPendingDownloadChanged = { request -> pendingDownloadPrefs.setPendingDownload(pendingOwner, request) },
        sessions = hubGraph.sessionStore.sessions,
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
    markdownPrefs: MarkdownPreviewPrefs,
    pendingDownloadPrefs: PendingDownloadPrefs,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    // Include path so two stacked viewers of different files never collide.
    private val pendingOwner = "viewer:${hubGraph.hubUrl}:$sessionId:$path"

    val viewModel = FileViewerViewModel(
        sessionId = sessionId,
        path = path,
        initialStaged = staged,
        initialMode = mode,
        focusLine = line,
        gateway = ApiFilesGateway(hubGraph.session.api),
        scope = scope,
        strings = strings,
        // The pref stores the non-default Source choice (web twin); the VM
        // state is the preview flag, so flip at the seam.
        markdownPreviewSource = markdownPrefs.source.map { source -> !source },
        onMarkdownPreviewChanged = { preview -> markdownPrefs.setSource(!preview) },
        pendingDownloadSource = pendingDownloadPrefs.pendingDownload(pendingOwner),
        onPendingDownloadChanged = { request -> pendingDownloadPrefs.setPendingDownload(pendingOwner, request) },
    )

    override fun onCleared() {
        scope.cancel()
    }
}

/**
 * Shells for the settings graph (B-M4e). Settings/usage/storage are hub-scoped
 * (keys include the hub origin): a hub switch swaps in fresh state.
 */
private class SettingsViewModelHolder(
    graph: AppGraph,
    hubGraph: HubGraph,
    /** The hub directory needs only the owner gate; skip its About `/health` probe. */
    probeHealth: Boolean = true,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = SettingsViewModel(
        themePrefs = graph.themePrefs,
        languagePrefs = graph.languagePrefs,
        hubUrl = hubGraph.hubUrl,
        currentJwt = {
            // Store reads may block (EncryptedSharedPreferences) and the
            // fallback exchange is network I/O.
            withContext(Dispatchers.IO) {
                hubGraph.session.authenticator.currentJwt() ?: hubGraph.session.ensureFreshToken()
            }
        },
        fetchHealth = { hubGraph.session.api.health() },
        scope = scope,
        probeHealth = probeHealth,
        fetchCursorRetry = { hubGraph.session.api.getHubSettings().autoBridgeTransientModelErrors },
        updateCursorRetry = { hubGraph.session.api.setCursorAutoRetry(it).autoBridgeTransientModelErrors },
        fetchFollowUpDefault = { hubGraph.session.api.getHubSettings().followUpDefault },
        updateFollowUpDefault = { hubGraph.session.api.setFollowUpDefault(it).followUpDefault },
        fetchSessionSummaries = { hubGraph.session.api.getHubSettings() },
        setSummaryContract = { hubGraph.session.api.setSessionSummaryContract(it) },
        fallbackUrlsFlow = graph.hubRegistry.state.map { it.fallbackUrlsFor(hubGraph.hubUrl) }.distinctUntilChanged(),
        activeBaseUrlFlow = hubGraph.endpointRouter.activeBaseUrl,
        saveFallbackUrls = { urls -> graph.hubRegistry.setFallbackUrls(hubGraph.hubUrl, urls) },
    )

    /** Dictation provider/language rows: app-wide prefs + this hub's providers. */
    val dictation = DictationSettingsViewModel(
        prefs = graph.dictationPrefs,
        api = HapiDictationApi(hubGraph.session.api),
        scope = scope,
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

/** Shell for the machines screen; live store keeps names current after rename. */
private class MachinesViewModelHolder(hubGraph: HubGraph) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = MachinesViewModel(
        machineStore = hubGraph.machineStore,
        renameGateway = RenameMachineGateway { machineId, displayName ->
            hubGraph.session.api.renameMachine(machineId, displayName)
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
        loadQuotas = hubGraph.session.api::getUsageQuotas,
        scope = scope,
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
    )

    override fun onCleared() {
        viewModel.stop()
        scope.cancel()
    }
}

/**
 * Token for the `/terminal` socket.io namespaces (user terminal and agent
 * PTY), re-fetched on EVERY connection attempt. The namespace handshake is the
 * only auth check there is — no 401 re-auth path — so an expired cached JWT
 * would be re-submitted until the retry budget is gone; ensureFreshToken()
 * returns the cached JWT only while it is provably fresh and re-exchanges an
 * expired one. Store reads may block and the exchange is network I/O (same
 * pattern as the settings holder).
 */
private suspend fun HubSession.freshTerminalToken(): String? =
    withContext(Dispatchers.IO) { ensureFreshToken() }

/** Shell for the interactive remote terminal. */
private class TerminalViewModelHolder(
    hubGraph: HubGraph,
    sessionId: String,
    appContext: Context,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = TerminalViewModel(
        sessionId = sessionId,
        sessionStore = hubGraph.sessionStore,
        // Factory-injection solves VM↔gateway ordering: the gateway gets the
        // event listener the VM constructs it with.
        gatewayFactory = { listener: TerminalEventListener ->
            SocketIoTerminalGateway(
                baseUrl = hubGraph.hubUrl,
                sessionId = sessionId,
                tokenProvider = { hubGraph.session.freshTerminalToken() },
                listener = listener,
                scope = scope,
                httpClient = hubGraph.terminalHttpClient,
            )
        },
        fontPrefs = SharedPrefsTerminalFontPrefs(appContext),
        terminalIds = hubGraph.terminalIds,
        scope = scope,
    )

    // Tear down immediately if the active hub switches or signs out before
    // navigation pops this back-stack entry; disposed in onCleared() so
    // HubGraph.scope never retains a closed holder.
    private val hubCloseHandle = hubGraph.scope.coroutineContext[Job]?.invokeOnCompletion {
        viewModel.close()
        scope.cancel()
    }

    override fun onCleared() {
        hubCloseHandle?.dispose()
        viewModel.close()
        scope.cancel()
    }
}

/** Shell for the create form (B-M3d); draft persistence survives via prefs. */
private class NewSessionViewModelHolder(
    hubGraph: HubGraph,
    prefs: NewSessionPrefs,
    initialMachineId: String?,
    strings: NewSessionStrings,
) : ViewModel() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    val viewModel = NewSessionViewModel(
        gateway = ApiNewSessionGateway(hubGraph.session.api),
        machineStore = hubGraph.machineStore,
        prefs = prefs,
        scope = scope,
        initialMachineId = initialMachineId,
        strings = strings,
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

private val hubScopedSessionRoutes =
    setOf(Routes.CHAT, Routes.FILES, Routes.FILE_VIEWER, Routes.SCRATCHLIST, Routes.TERMINAL)

@Composable
internal fun HandleActiveHubNavigation(navController: NavHostController, activeHubUrl: String?) {
    // Restore the Hub alongside the back stack: the effect also runs on
    // first composition, which by itself does not indicate a Hub switch.
    var lastHandledHubUrl by rememberSaveable { mutableStateOf(activeHubUrl) }
    LaunchedEffect(activeHubUrl) {
        val hubChanged = lastHandledHubUrl != activeHubUrl
        lastHandledHubUrl = activeHubUrl
        if (activeHubUrl == null) {
            val onPairing = navController.currentDestination
                ?.hierarchy?.any { it.route == Routes.PAIRING } == true
            if (!onPairing) {
                navController.navigateClearingBackStack(Routes.PAIRING)
            }
        } else if (hubChanged) {
            val currentEntry = navController.currentBackStackEntry
            val currentRoute = currentEntry?.destination?.route
            if (currentRoute in hubScopedSessionRoutes) {
                navController.popBackStack(Routes.HOME, inclusive = false)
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

/**
 * Open a cited session from inside a chat. The cited chat is PUSHED above the
 * citing one so Back returns to the citing conversation and its unsent draft
 * (web SPA `history.pushState` parity) — unlike the supersede callback, which
 * replaces this entry.
 *
 * Plain `navigate(route)` on purpose. Every chat shares the destination id
 * `chat/{sessionId}`, and Navigation Compose's `launchSingleTop` matches the
 * destination *id* even when the arguments differ, so a single-top push would
 * REPLACE the citing chat with the cited one and Back would skip it
 * (home → A → citation B → Back landed on home).
 *
 * A citation to a session that is ALREADY on the back stack (A → B → citation
 * back to A) returns to that entry instead of pushing a second one, the way
 * the share flow does. Each entry owns its own `ChatViewModelHolder`: with two
 * `A` entries, the upper one sent the draft (store cleared) while the lower one
 * still held the same text in memory and offered it again on Back — a double
 * send. The web keeps one live chat per session id and re-reads the draft on
 * mount; one entry per session is the native equivalent, at the price of Back
 * from the returned-to chat going to what was under it rather than to the chat
 * the citation was tapped in. Self-citations (the current chat) are dropped by
 * the caller ([Routes.isSelfCitation]) and here: an identical entry on top
 * would only add a dead duplicate.
 */
internal fun NavHostController.navigateToCitedSession(targetId: String) {
    val current = currentBackStackEntry
    if (current?.destination?.route == Routes.CHAT && current.arguments?.getString("sessionId") == targetId) return
    val route = Routes.chat(targetId)
    // Argument-aware in Navigation 2.9 (`hasRoute` + matching args), so this
    // finds the top-most entry for exactly this decoded id, encoded or not.
    if (!popBackStack(route, inclusive = false)) navigate(route)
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
    searchFailed = context.getString(R.string.files_error_search),
    downloadFailedTitle = context.getString(R.string.files_download_failed),
    downloadFailedDefault = context.getString(R.string.files_download_failed_default),
)

/** Resource-resolved [FileViewerStrings] (B-M5a Strings seam). */
private fun fileViewerStrings(context: Context) = FileViewerStrings(
    loadDiffFailed = context.getString(R.string.files_error_load_diff),
    readFileFailed = context.getString(R.string.files_error_read_file),
    downloadFailedDefault = context.getString(R.string.files_download_failed_default),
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
    noAvailableAgents = context.getString(R.string.new_session_error_no_available_agents),
    selectedAgentUnavailable = context.getString(R.string.new_session_error_selected_agent_unavailable),
    agyNotListed = context.getString(R.string.new_session_agy_not_listed),
    opencodeLoadFailedDetail = context.getString(R.string.new_session_error_opencode_models_detail),
    opencodeDefaultLabel = context.getString(R.string.new_session_opencode_default),
    selectVariant = context.getString(R.string.new_session_select_variant),
    grokAutoUnavailable = context.getString(R.string.new_session_grok_auto_unavailable),
    grokAutoUnavailableDesc = context.getString(R.string.new_session_grok_auto_unavailable_desc),
)
