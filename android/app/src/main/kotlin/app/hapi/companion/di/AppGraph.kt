package app.hapi.companion.di

import android.content.Context
import androidx.datastore.preferences.preferencesDataStore
import app.hapi.companion.BuildConfig
import app.hapi.companion.fcm.AppBadgeNotifier
import app.hapi.companion.fcm.RegisterDeviceWorker
import app.hapi.companion.feature.directorybrowser.DataStoreDirectoryBrowserPrefs
import app.hapi.companion.feature.directorybrowser.DirectoryBrowserPrefs
import app.hapi.companion.feature.chat.composer.DataStoreDictationPrefs
import app.hapi.companion.feature.chat.composer.DictationPrefs
import app.hapi.companion.feature.files.DirectoryExpandPrefs
import app.hapi.companion.feature.files.DirectorySortPrefs
import app.hapi.companion.feature.files.MarkdownPreviewPrefs
import app.hapi.companion.feature.files.filesDirExpandDataStore
import app.hapi.companion.feature.newsession.CodexImportedSessionsStore
import app.hapi.companion.feature.newsession.DataStoreCodexImportedSessionsStore
import app.hapi.companion.feature.newsession.DataStoreNewSessionPrefs
import app.hapi.companion.feature.newsession.NewSessionPrefs
import app.hapi.companion.feature.telemetry.telemetryAppVersion
import app.hapi.companion.feature.telemetry.telemetryIdentity
import app.hapi.companion.feature.sessions.SessionDisplayPrefs
import app.hapi.companion.feature.sessions.SessionGroupCollapsePrefs
import app.hapi.companion.feature.sessions.SessionGroupDisplayPrefs
import app.hapi.companion.feature.pairing.PairingClient
import app.hapi.companion.feature.pairing.PairingClientFactory
import app.hapi.companion.feature.sessions.DataStoreSessionExportFormatStore
import app.hapi.companion.feature.sessions.SessionExportFormatStore
import app.hapi.companion.feature.settings.AppLanguage
import app.hapi.companion.feature.settings.ChatPrefs
import app.hapi.companion.feature.sessions.DataStoreFuePrefs
import app.hapi.companion.feature.sessions.FuePrefs
import app.hapi.companion.feature.settings.CodeWrapPrefs
import app.hapi.companion.feature.settings.DataStoreChatPrefs
import app.hapi.companion.feature.settings.DataStoreDisplayPrefs
import app.hapi.companion.feature.settings.ChatShortcutsPrefs
import app.hapi.companion.feature.settings.DataStoreChatShortcutsPrefs
import app.hapi.companion.feature.settings.DataStorePushNotificationPrefs
import app.hapi.companion.feature.settings.DataStoreVoicePrefs
import app.hapi.companion.feature.settings.DisplayPrefs
import app.hapi.companion.feature.settings.VoicePrefs
import app.hapi.companion.feature.settings.LanguagePrefs
import app.hapi.companion.feature.settings.PushNotificationPrefs
import app.hapi.companion.feature.settings.SessionHeaderMetadata
import app.hapi.companion.feature.settings.SettingsBackupGateway
import app.hapi.companion.feature.settings.SystemUpdateInstaller
import app.hapi.companion.feature.settings.UpdateInstaller
import app.hapi.companion.feature.settings.ThemePrefs
import app.hapi.companion.feature.sessions.SessionListOrderPrefs
import app.hapi.companion.feature.sessions.SessionBadgeCounter
import app.hapi.companion.feature.sessions.SessionBadgeUpdate
import app.hapi.companion.feature.terminal.DataStoreTerminalFontPrefs
import app.hapi.companion.feature.share.ArmedShareSeed
import app.hapi.companion.feature.share.ContentResolverShareReader
import app.hapi.companion.feature.share.ShareHandoff
import app.hapi.companion.feature.share.ShareInbox
import app.hapi.companion.feature.share.SharedInput
import java.io.File
import kotlin.coroutines.cancellation.CancellationException
import app.hapi.data.push.EncryptedPrefsPushIdentityStore
import app.hapi.data.update.UpdateChecker
import app.hapi.data.update.UpdateDownloader
import app.hapi.data.store.MachineLabelStore
import app.hapi.data.push.PushIdentityManager
import app.hapi.data.push.PushMessageDecoder
import app.hapi.companion.push.PushBinding
import app.hapi.data.api.HapiApi
import app.hapi.data.auth.AuthEvents
import app.hapi.data.auth.AuthTerminalReason
import app.hapi.data.auth.CredentialStore
import app.hapi.data.auth.EncryptedPrefsCredentialStore
import app.hapi.data.auth.HubRegistry
import app.hapi.data.auth.HubRegistryStorage
import app.hapi.data.auth.HubUrls
import app.hapi.data.clock.MonotonicClock
import app.hapi.data.push.ApiPushDeviceGateway
import app.hapi.data.push.DeviceRegistrar
import app.hapi.data.push.PushActionRunner
import app.hapi.data.push.PushHubAccess
import app.hapi.protocol.pairing.BindLink
import app.hapi.protocol.wire.AuthResponse
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.HubHealthResponse
import app.hapi.protocol.wire.PasskeyLoginResponse
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import okhttp3.OkHttpClient

/** One terminal auth failure, re-emitted off OkHttp threads as a flow. */
data class AuthTerminal(
    val hubUrl: String,
    val reason: AuthTerminalReason,
)

/** Process-wide Preferences DataStore (hub roster + app settings + the files page's remembered tab and sort). */
internal val Context.hapiDataStore by preferencesDataStore(
    name = "hapi_prefs",
    produceMigrations = { context -> listOf(BackupPrefsMigration(context, context.sessionGroupCollapseDataStore)) },
)

/**
 * Process-singleton graph, hand-rolled (no Hilt by design — see plan track B).
 * Constructed once in [app.hapi.companion.HapiApp]; Compose reads it via
 * [LocalAppGraph]; per-active-hub types live in [HubGraph], swapped by this
 * class whenever `HubRegistry.state`'s active hub changes.
 *
 * Call [start] right after construction: it loads the persisted roster
 * ([ready] flips true) and then keeps [activeHubGraph] in sync with the
 * registry.
 */
class AppGraph(context: Context) {

    private val appContext = context.applicationContext

    /** App-lifetime scope; nothing here is ever torn down before the process. */
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** The protocol-configured Json (lenient, ignores unknown keys). */
    val json: Json = HapiJson

    val shareIntakeFailed = MutableStateFlow(false)
    val shareInbox = ShareInbox(File(appContext.noBackupFilesDir, "share-inbox"),
        ContentResolverShareReader(appContext.contentResolver), scope,
        onFailure = { shareIntakeFailed.value = true })

    fun receiveShare(input: SharedInput) {
        if (input.isEmpty) {
            shareIntakeFailed.value = true
            return
        }
        scope.launch {
            try {
                shareInbox.receive(input)
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                shareIntakeFailed.value = true
            }
        }
    }

    val hubRegistryStorage: HubRegistryStorage =
        DataStoreHubRegistryStorage(appContext.hapiDataStore)

    val credentialStore: CredentialStore = EncryptedPrefsCredentialStore(appContext)

    val hubRegistry: HubRegistry = HubRegistry(hubRegistryStorage)

    /**
     * Create-form persistence (last machine / recent paths / draft), app-wide
     * like the web's localStorage twin — machine ids are globally unique, so
     * hub scoping is unnecessary.
     */
    val newSessionPrefs: NewSessionPrefs = DataStoreNewSessionPrefs(appContext.hapiDataStore)

    /**
     * Directory-browser show-hidden choice (web
     * `hapi:workspaceBrowserShowHidden` localStorage twin), read at every
     * browser open and written on every toggle.
     */
    val directoryBrowserPrefs: DirectoryBrowserPrefs =
        DataStoreDirectoryBrowserPrefs(appContext.hapiDataStore)

    /**
     * Dictation provider + language choices (web `hapi-transcription-provider`
     * / `hapi-voice-lang` localStorage twins), app-wide: a stale provider id
     * on another hub self-heals through the first-standard fallback.
     */
    val dictationPrefs: DictationPrefs = DataStoreDictationPrefs(appContext.hapiDataStore)

    val voicePrefs: VoicePrefs = DataStoreVoicePrefs(appContext.hapiDataStore)

    /**
     * The General page's push switch (web `hapi.push.disabled`, inverted).
     * Off closes [deviceRegistrar]'s token source below: every automatic
     * registration path then reads "push unavailable" and no-ops, exactly as
     * a build without Firebase would.
     */
    val pushNotificationPrefs: PushNotificationPrefs = DataStorePushNotificationPrefs(appContext.hapiDataStore)

    /**
     * Machine id → name cache (web `useMachineLabels`' `hapi-machine-labels`
     * localStorage twin): the app-wide store, so a machine that goes offline
     * keeps its name across hub switches, and a settings import refreshes
     * every reader. Also the key the settings backup transfers.
     */
    val machineLabelStore: MachineLabelStore = MachineLabelStore(appContext.hapiDataStore, scope)

    val chatShortcutsPrefs: ChatShortcutsPrefs = DataStoreChatShortcutsPrefs(appContext.hapiDataStore)

    /**
     * Eagerly-cached dictation prefs for non-suspend consumers
     * ([DictationController][app.hapi.companion.feature.chat.composer.DictationController]
     * reads them via sync getters per take). May briefly read null on a cold
     * process before the first DataStore emission — the auto-detect/hub-order
     * default, benign for the first take.
     */
    val dictationProviderId: StateFlow<String?> = dictationPrefs.providerId
        .stateIn(scope, SharingStarted.Eagerly, null)

    val dictationLanguage: StateFlow<String?> = dictationPrefs.language
        .stateIn(scope, SharingStarted.Eagerly, null)
    /**
     * Codex import markers (thread id → imported-at), the DataStore twin of
     * the web's localStorage `hapi.codexImportedSessions`. App-wide
     * for the same reason as [newSessionPrefs].
     */
    val codexImportedSessionsStore: CodexImportedSessionsStore =
        DataStoreCodexImportedSessionsStore(appContext.hapiDataStore, scope)

    /** Appearance choice (B-M4e); MainActivity reads it at setContent. */
    val themePrefs: ThemePrefs = ThemePrefs(appContext.hapiDataStore)

    /** Code-block word-wrap toggle (web useCodeWrap / localStorage 'hapi-code-wrap' twin); default off. */
    val codeWrapPrefs: CodeWrapPrefs = CodeWrapPrefs(appContext.hapiDataStore)

    /**
     * First-sighting acknowledgements (web `useFue`, localStorage
     * `hapi.fue.v1.<feature>` twins) — the session list's sort & filter menu
     * and search scope endcap. App-wide like those keys, and carried by the
     * settings backup so a dismissed explainer stays dismissed.
     */
    val fuePrefs: FuePrefs = DataStoreFuePrefs(appContext.hapiDataStore)

    /**
     * Files-screen sort choice (web localStorage `hapi-directory-sort` twin),
     * app-wide: one sort preference across every session's files screen.
     */
    val directorySortPrefs: DirectorySortPrefs = DirectorySortPrefs(appContext.hapiDataStore)

    /** One store for the terminal view, Display settings, and backups. */
    val terminalFontPrefs = DataStoreTerminalFontPrefs(appContext.hapiDataStore)

    /**
     * Browse-tree expanded directories, per hub+session (web sessionStorage
     * `hapi-dir-expanded` twin); own DataStore — expand toggles are bursty
     * writes (chat-drafts precedent).
     */
    val directoryExpandPrefs: DirectoryExpandPrefs = DirectoryExpandPrefs(appContext.filesDirExpandDataStore)

    /**
     * Markdown preview/source choice for the file viewer (web localStorage
     * `hapi.filePreview.markdownMode.v1` twin), app-wide like the web.
     */
    val markdownPreviewPrefs: MarkdownPreviewPrefs = MarkdownPreviewPrefs(appContext.hapiDataStore)

    /** Session-list sort + Active first, app-wide like web's localStorage view keys. */
    val sessionListOrderPrefs: SessionListOrderPrefs = SessionListOrderPrefs(appContext.hapiDataStore)

    /** Language choice (B-M5a: applied via per-app locales; Settings writes it). */
    val languagePrefs: LanguagePrefs = LanguagePrefs(appContext.hapiDataStore)

    /** Session-list display prefs (directory grouping toggle; web localStorage twin). */
    val sessionDisplayPrefs: SessionDisplayPrefs = DataStoreSessionDisplayPrefs(appContext.hapiDataStore)

    /**
     * Directory-group collapse overrides for the session list. Own DataStore
     * (`session_group_collapse`): the writes are bursty per-toggle, kept out
     * of `hapi_prefs` (`chat_drafts` precedent).
     */
    val sessionGroupCollapsePrefs: SessionGroupCollapsePrefs =
        DataStoreSessionGroupCollapsePrefs(appContext.sessionGroupCollapseDataStore)

    /** Per-group pin and renamed display name (web `lib/groupSettings.ts`), backed up per Hub. */
    val sessionGroupDisplayPrefs: SessionGroupDisplayPrefs =
        DataStoreSessionGroupDisplayPrefs(appContext.hapiDataStore)


    /** Export-dialog format choice (web localStorage twin; sessions feature reads it). */
    val sessionExportFormatStore: SessionExportFormatStore =
        DataStoreSessionExportFormatStore(appContext.hapiDataStore)

    /**
     * Display preferences (P2 Display subpage): font scale + header metadata
     * + session-list preferences, defaults mirroring the web `/settings/display`
     * hooks. Same app-wide store as theme/language (web localStorage twin).
     */
    val displayPrefs: DisplayPrefs = DataStoreDisplayPrefs(appContext.hapiDataStore)

    /**
     * Chat preferences (P2 Chat subpage): composer Enter behavior, the
     * reasoning/tool-card collapse defaults, and the two surface-color
     * presets — the web `/settings/chat` twins. Same app-wide store as
     * theme/language/display; MainActivity feeds the composition locals.
     */
    val chatPrefs: ChatPrefs = DataStoreChatPrefs(appContext.hapiDataStore)

    /**
     * Eagerly-cached metadata gates for the chat headers (appLanguage
     * precedent): each session's ChatViewModel combines this flow so its
     * header subtitle re-renders when a Display switch flips, without each
     * nav entry scoping its own read.
     */
    val sessionHeaderMetadata: StateFlow<SessionHeaderMetadata> = displayPrefs.settings
        .map { it.headerMetadata }
        .stateIn(scope, SharingStarted.Eagerly, SessionHeaderMetadata())

    /**
     * Eagerly-cached language for non-composable surfaces (B-M5a): FCM
     * notifications and WorkManager updates resolve strings from the
     * application context, which appcompat's per-app locales do not retarget
     * on API < 33 — they wrap it via `localizedForAppLanguage` instead. May
     * briefly read [AppLanguage.SYSTEM] on a cold process before the first
     * DataStore emission (a system-locale notification once — benign).
     */
    val appLanguage: StateFlow<AppLanguage> = languagePrefs.language
        .stateIn(scope, SharingStarted.Eagerly, AppLanguage.SYSTEM)

    internal fun settingsBackupGateway(hubUrl: String) = SettingsBackupGateway(hubUrl, appContext.hapiDataStore)

    private val mutableAuthTerminals = MutableSharedFlow<AuthTerminal>(extraBufferCapacity = 16)

    /**
     * Terminal auth failures for any hub (re-pair required). Fired by OkHttp
     * worker threads via [authEvents]; navigation collects and routes to the
     * pairing screen with an explanatory banner.
     */
    val authTerminals: SharedFlow<AuthTerminal> = mutableAuthTerminals.asSharedFlow()

    /** The [AuthEvents] sink every [HubSession][app.hapi.data.HubSession] gets. */
    val authEvents: AuthEvents = AuthEvents { hubUrl, reason ->
        mutableAuthTerminals.tryEmit(AuthTerminal(hubUrl, reason))
    }

    /**
     * The most recent unconsumed `hapicompanion://bind` deep link.
     * MainActivity posts (cold start + onNewIntent); the pairing screen
     * consumes and clears.
     */
    val pendingBindLink = MutableStateFlow<BindLink?>(null)

    /**
     * Session id from a tapped push notification, waiting for navigation
     * (the internal intent route — no public URI). MainActivity posts;
     * `HapiNavigation` consumes, clears, and opens the chat.
     */
    val pendingOpenSessionId = MutableStateFlow<String?>(null)

    /**
     * Optional target hub URL carried by a tapped push notification
     * ([app.hapi.companion.fcm.PushNotifications.EXTRA_HUB_URL]) so multi-hub
     * notifications switch to the originating hub instead of opening against
     * whichever hub happened to be active.
     */
    val pendingOpenSessionHubUrl = MutableStateFlow<String?>(null)

    /**
     * Tap-time concurrent prefetch triggered when [MainActivity] handles a
     * notification open intent: starts `HubGraph.prefetchSessionTail(sessionId)`
     * in parallel with Compose navigation, switching hubs first when [hubUrl]
     * names another paired hub.
     */
    fun prefetchSessionTail(sessionId: String, hubUrl: String? = null) {
        if (sessionId.isBlank()) return
        val targetHubUrl = hubUrl?.takeIf { it.isNotBlank() }?.let { HubUrls.normalize(it) ?: it }
        val current = mutableActiveHubGraph.value
        if (current != null && (targetHubUrl == null || current.hubUrl == targetHubUrl)) {
            current.prefetchSessionTail(sessionId)
            return
        }
        scope.launch {
            awaitReady()
            val resolvedHub = targetHubUrl?.takeIf { it in hubRegistry.state.value.hubs }
            if (resolvedHub != null && hubRegistry.activeHubUrl != resolvedHub) {
                hubRegistry.setActiveHub(resolvedHub)
            }
            val graph = if (resolvedHub != null) {
                activeHubGraph.first { it?.hubUrl == resolvedHub }
            } else {
                activeHubGraph.first { it != null }
            }
            graph?.prefetchSessionTail(sessionId)
        }
    }

    // ------------------------------------------------------- share-into-app --
    // Slice A: the Android shape of the web PWA's share_target transfer.
    // No IDB transfer store exists here, so the payload rides in these
    // process-lived slots: MainActivity posts the parsed hand-off, the
    // picker consumes it, and the armed seed is consumed inside the chat.

    /**
     * The most recent unconsumed system share (ACTION_SEND/-MULTIPLE), parsed
     * by [SystemShareReader][app.hapi.companion.feature.share.SystemShareReader].
     * MainActivity posts (cold start + onNewIntent); `HapiNavigation` opens
     * the hand-off picker, whose ViewModel consumes and clears it.
     */
    val pendingShare = MutableStateFlow<ShareHandoff?>(null)

    /**
     * A share bound to the session it must land in. Armed when the user picks
     * a target (or finishes the new-session form); consumed by the chat's
     * ShareSeedConsumer once that session is active and drafts are restored.
     */
    val pendingShareSeed = MutableStateFlow<ArmedShareSeed?>(null)

    /**
     * A share waiting for the new-session form to finish (web
     * `?shareTransferId=`): the picker posts it, the form's `onCreated` moves
     * it into [pendingShareSeed]; backing out of the form clears it.
     */
    val pendingNewSessionShare = MutableStateFlow<ShareHandoff?>(null)

    /**
     * The ShareInbox batch id routed through the new-session form (web's
     * `shareTransferId` route search twin): the share picker arms it before
     * navigating to the form; a successful spawn binds the batch's
     * [ShareTarget] (creation success is the only moment a batch may bind),
     * and backing out clears it. While armed, the top-level pending-share
     * navigation stays suppressed so the picker does not yank the user back.
     */
    val pendingNewSessionShareBatchId = MutableStateFlow<String?>(null)

    /**
     * Follow the conversation, not the dead id: when a chat is superseded
     * (resume/reopen), an armed seed for [fromSessionId] re-binds to
     * [toSessionId] (web `sharePendingState.ts` retarget).
     */
    fun retargetPendingShareSeed(fromSessionId: String, toSessionId: String) {
        val current = pendingShareSeed.value ?: return
        if (fromSessionId.isEmpty() || toSessionId.isEmpty() || fromSessionId == toSessionId) return
        if (current.sessionId != fromSessionId) return
        pendingShareSeed.value = current.copy(sessionId = toSessionId)
    }

    /**
     * Drop an armed seed when its session's screen is gone for good (holder
     * cleared) — the web drops the pending transfer on tab close. Rotation
     * keeps holders alive, so this only fires on real exit.
     */
    fun abandonPendingShareSeed(sessionId: String) {
        if (pendingShareSeed.value?.sessionId == sessionId) pendingShareSeed.value = null
    }

    /**
     * The session id of the currently composed chat screen, or null. Feeds
     * the FCM suppress-when-open rule (`shouldSuppressPush`): while that
     * exact session is on screen in the foreground, the in-app SSE stream
     * already shows the event, so no OS notification is posted for it.
     */
    val openChatSessionId = MutableStateFlow<String?>(null)

    /** One-line banner for the pairing screen ("signed out because …"). */
    val pairingNotice = MutableStateFlow<String?>(null)

    /**
     * Bare client for the pre-pairing endpoints (`GET /health`,
     * `POST /api/auth`, passkey sign-in) — no interceptors: there are no
     * credentials yet.
     */
    private val pairingHttpClient: OkHttpClient = OkHttpClient.Builder()
        .dns(app.hapi.data.net.Ipv4PreferredDns.INSTANCE)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    /** Builds the pairing probe for a candidate hub URL (normalized upstream). */
    val pairingClientFactory: PairingClientFactory = PairingClientFactory { hubUrl ->
        val api = HapiApi(hubUrl = hubUrl, client = pairingHttpClient)
        object : PairingClient {
            override suspend fun health(): HubHealthResponse = api.health()
            override suspend fun authenticate(accessToken: String): AuthResponse =
                api.authenticate(accessToken)
            override suspend fun passkeyLoginVerify(response: JsonObject): PasskeyLoginResponse =
                api.passkeyLoginVerify(response)
        }
    }

    // ------------------------------------------------------ click-to-update --

    /**
     * Bare client for the public release feed (GitHub REST + asset download):
     * no hub, no credentials, IPv4-first DNS like the pairing client (the same
     * dual-stack stall applies to `api.github.com`). The read timeout is the
     * download's, so it is generous; the connect timeout is the check's.
     */
    private val updateHttpClient: OkHttpClient = OkHttpClient.Builder()
        .dns(app.hapi.data.net.Ipv4PreferredDns.INSTANCE)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    /** The release feed's own name for this client — GitHub wants a UA, and a bare one is anonymous. */
    private val updateUserAgent: String =
        "hapi-android/${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"

    /**
     * "Is a later build published?" — compared on the asset name's trailing
     * version code against this build's, which is exactly what the installer
     * would enforce (About → App updates).
     */
    val updateChecker: UpdateChecker = UpdateChecker(
        client = updateHttpClient,
        currentVersionCode = BuildConfig.VERSION_CODE,
        userAgent = updateUserAgent,
    )

    /** Streams a release APK into `cache/updates/` and refuses it unless the published checksum matches. */
    val updateDownloader: UpdateDownloader = UpdateDownloader(
        client = updateHttpClient,
        downloadsDir = File(appContext.cacheDir, "updates"),
        userAgent = updateUserAgent,
    )

    /** The system side of the last step: `content://` grant out, package installer in. */
    val updateInstaller: UpdateInstaller = SystemUpdateInstaller(appContext)

    // ------------------------------------------------------------ push (B-M4a) --

    /** Authed per-hub API access for background push work (no HubGraph needed). */
    val pushHubAccess: PushHubAccess = PushHubAccess(hubRegistry, credentialStore, authEvents)

    /** Executes notification actions with active-hub-first resolution. */
    val pushActionRunner: PushActionRunner = PushActionRunner(pushHubAccess)

    /**
     * FCM device registration fan-out: every paired hub gets this install's
     * token and persisted encryption identity (`POST /api/devices/register`).
     * All entry points no-op when Firebase isn't configured
     * ([PushBinding.currentToken] returns null) — and while the user has
     * push turned off in Settings, where the token source stays closed.
     */
    val pushIdentityManager = PushIdentityManager(EncryptedPrefsPushIdentityStore(appContext))
    val pushMessageDecoder = PushMessageDecoder(pushIdentityManager::existingKey)

    val deviceRegistrar: DeviceRegistrar = DeviceRegistrar(
        registry = hubRegistry,
        gateway = ApiPushDeviceGateway(pushHubAccess),
        tokenSource = {
            if (pushNotificationPrefs.isEnabled()) PushBinding.currentToken(appContext) else null
        },
        identities = { withContext(Dispatchers.IO) { pushIdentityManager.getOrCreate() } },
        retryScheduler = { hubUrl -> RegisterDeviceWorker.enqueueRetry(appContext, hubUrl) },
        scope = scope,
    )

    /** `onNewToken` hook: waits for the roster load, then re-registers everywhere (unless push is off in Settings). */
    fun onPushTokenRotated(token: String) {
        scope.launch {
            awaitReady()
            if (!pushNotificationPrefs.isEnabled()) return@launch
            deviceRegistrar.onNewToken(token)
        }
    }

    /** Suspends until the persisted hub roster is loaded (workers, FCM paths). */
    suspend fun awaitReady() {
        ready.first { it }
    }

    /**
     * Telemetry device identity (web `getOrCreateDeviceId`): a random
     * once-per-install UUID in plain SharedPreferences — not a credential.
     */
    private val telemetryDeviceIdentity = telemetryIdentity(appContext)

    /** The client's build label for telemetry batch envelopes. */
    private val telemetryVersion: String = telemetryAppVersion(appContext)

    // --------------------------------------------------------------------------

    private val mutableActiveHubGraph = MutableStateFlow<HubGraph?>(null)

    /** Per-active-hub graph; null while unpaired. Recreated on hub switch. */
    val activeHubGraph: StateFlow<HubGraph?> = mutableActiveHubGraph.asStateFlow()

    private val mutableReady = MutableStateFlow(false)

    /** False until the persisted hub roster is loaded (gate the first frame). */
    val ready: StateFlow<Boolean> = mutableReady.asStateFlow()

    /** Idempotent-enough for the single Application.onCreate call site. */
    fun start() {
        scope.launch {
            try {
                shareInbox.load()
            } catch (_: Exception) {
                shareIntakeFailed.value = true
            }
            hubRegistry.load()
            startAppBadgeObserver()
            mutableReady.value = true
            // Roster is loaded: the registrar's first emission re-registers
            // every persisted hub (cheap upsert), then fresh pairings as added.
            deviceRegistrar.start()
            var currentActiveUrl: String? = null
            hubRegistry.state.collect { registryState ->
                val nextActiveUrl = registryState.activeHubUrl
                val fallbacks = nextActiveUrl?.let { registryState.fallbackUrlsFor(it) }.orEmpty()
                if (nextActiveUrl != currentActiveUrl || (nextActiveUrl != null && mutableActiveHubGraph.value == null)) {
                    currentActiveUrl = nextActiveUrl
                    swapActiveHub(nextActiveUrl, fallbacks)
                } else {
                    mutableActiveHubGraph.value?.endpointRouter?.updateFallbacks(fallbacks)
                }
            }
        }
    }

    /** Rebuilds the active hub graph after a same-URL re-pair (new credentials). */
    fun invalidateActiveHub() {
        val state = hubRegistry.state.value
        val activeUrl = state.activeHubUrl ?: return
        val fallbacks = state.fallbackUrlsFor(activeUrl)
        scope.launch { swapActiveHub(activeUrl, fallbacks) }
    }

    /**
     * Removes [hubUrl]'s pairing: FCM registration deleted best-effort (must
     * happen first, while this hub's JWT still works — afterwards nothing
     * could ever authenticate the DELETE), then credentials wiped and the
     * roster entry dropped (the registry auto-activates the next hub, or
     * none). The active [HubGraph] swap follows via the registry observer.
     */
    suspend fun signOut(hubUrl: String) {
        withTimeoutOrNull(UNREGISTER_TIMEOUT_MS) { deviceRegistrar.unregisterHub(hubUrl) }
        withContext(Dispatchers.IO) { credentialStore.delete(hubUrl) }
        hubRegistry.removeHub(hubUrl)
    }

    /** Sequential by construction: only the [start] collector calls this. */
    private suspend fun swapActiveHub(activeHubUrl: String?, fallbackUrls: List<String> = emptyList()) {
        val previous = mutableActiveHubGraph.value
        // Every pending snapshot lands *before* the scope that owns the debounce is cancelled:
        // [HubGraph.close] cancels `HubGraph.scope`, and a write still inside its 500 ms window
        // would die with it — the same loss the background flush exists to prevent.
        if (previous != null) {
            try {
                previous.flushPersistence()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // A failed snapshot write only costs the next cold start.
            }
        }
        previous?.lastSeenStore?.flushPersistence()
        previous?.close()
        mutableActiveHubGraph.value = activeHubUrl?.let { hubUrl ->
            HubGraph(
                hubUrl = hubUrl,
                credentialStore = credentialStore,
                authEvents = authEvents,
                context = appContext,
                fallbackUrls = fallbackUrls,
                // Machine names are per install, not per hub (web reads one
                // localStorage map): the same store survives a hub switch.
                machineLabelStore = machineLabelStore,
                // The export dialog's format choice is one app-wide
                // preference (web localStorage twin), shared by every hub;
                // only the fetcher is per-hub.
                sessionExportFormatStore = sessionExportFormatStore,
                telemetryDevice = telemetryDeviceIdentity.device(),
                telemetryAppVersion = telemetryVersion,
                // The single production monotonic source, named here rather than
                // inherited from a default: a boot uptime that counts through deep
                // sleep (`MonotonicClock` — `SystemClock.elapsedRealtime()`). Every
                // clock under this graph (hub samples, SSE idle deadlines, quota cache
                // windows, background eviction) reads this one reading, and a test that
                // forgets to wire its own gets a compile error instead of a silent zero
                // (`ClockWiringTest`).
                nowMs = MonotonicClock::nowMs,
            ).also { graph ->
                // A hub activated while backgrounded must not burn retries.
                if (!isForeground) graph.setLifecycleForeground(false)
            }
        }
    }

    private val appBadgeNotifier = AppBadgeNotifier(appContext)
    private val badgeEnvironmentEpoch = MutableStateFlow(0L)

    /** Recheck OS permission/channel state when the user returns or answers the permission prompt. */
    internal fun refreshBadgeEnvironment() { badgeEnvironmentEpoch.update { it + 1 } }

    private data class BadgeSource(val enabled: Boolean, val url: String?, val hub: HubGraph?)

    @OptIn(ExperimentalCoroutinesApi::class)
    private fun startAppBadgeObserver() {
        scope.launch {
            val source = combine(
                displayPrefs.settings.map { it.appBadgeEnabled }.distinctUntilChanged(),
                hubRegistry.state.map { it.activeHubUrl }.distinctUntilChanged(),
                activeHubGraph,
            ) { enabled, url, hub -> BadgeSource(enabled, url, hub?.takeIf { it.hubUrl == url }) }.distinctUntilChanged()
            val updates = source.flatMapLatest { active ->
                val hub = active.hub
                when {
                    !active.enabled || active.url == null -> flowOf(active to SessionBadgeUpdate.Clear)
                    hub == null -> flowOf(active to SessionBadgeUpdate.Hold)
                    else -> combine(hub.sessionStore.sessions, hub.sessionStore.listRefreshState, hub.lastSeenStore.state) { sessions, refresh, lastSeen ->
                        active to SessionBadgeCounter.update(true, true, refresh, sessions, lastSeen)
                    }
                }
            }.distinctUntilChanged()
            var previous: BadgeSource? = null
            combine(updates, appLanguage, badgeEnvironmentEpoch) { decision, language, _ -> decision to language }
                .collect { (decision, language) ->
                    val (active, update) = decision
                    val currentUrl = hubRegistry.activeHubUrl
                    val currentHub = activeHubGraph.value?.takeIf { it.hubUrl == currentUrl }
                    // Drop an emission queued just before switching hubs, including a same-URL re-pair.
                    if (active.url != currentUrl || active.hub !== currentHub) return@collect
                    val changedHub = previous?.let { old -> old.url != active.url || (old.hub != null && old.hub !== active.hub) } == true
                    previous = active
                    // A new hub cannot inherit the count; for the same hub, pass Hold through so
                    // the notifier can still process OS blocks and retry after settings recover.
                    appBadgeNotifier.apply(if (changedHub && update == SessionBadgeUpdate.Hold) SessionBadgeUpdate.Clear else update, language)
                }
        }
    }

    @Volatile private var isForeground = true

    /** Current process foreground state (FCM suppress-when-open check). */
    val foreground: Boolean get() = isForeground

    /**
     * Process lifecycle input (`ProcessLifecycleOwner` via `HapiApp`):
     * forwarded to the active hub's SSE engine (retry deferral / stale-socket
     * rebuild) and visibility reporter (`POST /api/visibility`).
     *
     * Going to the background also writes the hub's pending snapshots
     * ([HubGraph.setLifecycleForeground] → `HubGraph.flushPersistence`): the session list's
     * `sessions.json` may be up to one debounce (500 ms) behind the last state change, and a
     * process swiped away inside that window restores the list as it was *before* it (2026-12-12
     * audit, A — iOS flushes from `enterBackground()`, Android had no caller at all).
     */
    fun setForeground(foreground: Boolean) {
        isForeground = foreground
        mutableActiveHubGraph.value?.setLifecycleForeground(foreground)
        if (foreground) refreshBadgeEnvironment()
    }

    /**
     * Writes the active hub's pending snapshots now — the low-memory half of the background flush,
     * called from `HapiApp.onTrimMemory` / `onLowMemory`, where the process may be reaped before
     * the next lifecycle event ever arrives.
     */
    fun flushPersistence() {
        val hub = mutableActiveHubGraph.value ?: return
        scope.launch {
            try {
                hub.flushPersistence()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // A failed snapshot write only costs the next cold start.
            }
        }
    }

    private companion object {
        /**
         * Sign-out unregister is best-effort: bounded so a dead hub cannot
         * hang the sign-out UX. A leaked registration self-heals hub-side
         * (FCM reports the token dead after uninstall / token rotation).
         */
        const val UNREGISTER_TIMEOUT_MS = 5_000L
    }
}
