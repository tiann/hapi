package app.hapi.companion.di

import android.content.Context
import app.hapi.companion.feature.chat.composer.ChatDrafts
import app.hapi.companion.feature.chat.composer.DataStoreRecentSkills
import app.hapi.companion.feature.chat.composer.RecentSkills
import app.hapi.companion.feature.home.ConnectionChrome
import app.hapi.companion.feature.home.RunnerSkewChrome
import app.hapi.companion.feature.terminal.TerminalIdRegistry
import app.hapi.data.HubSession
import app.hapi.data.auth.AuthEvents
import app.hapi.data.auth.CredentialStore
import app.hapi.data.auth.HubUrls
import app.hapi.data.auth.JwtPeek
import app.hapi.data.net.EndpointRewriteInterceptor
import app.hapi.data.net.HubEndpointRouter
import app.hapi.data.net.Ipv4PreferredDns
import app.hapi.data.sse.AndroidNetworkMonitor
import app.hapi.data.sse.GlobalSsePipe
import app.hapi.data.sse.NetworkRoute
import app.hapi.data.sse.OkHttpSseTransport
import app.hapi.data.sse.SseEngine
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.sse.SseTokenProvider
import app.hapi.data.sse.SyncEventRouter
import app.hapi.data.sse.SyncTargets
import app.hapi.data.sse.VisibilityReporter
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.ScratchlistStore
import app.hapi.data.store.SessionStore
import app.hapi.data.store.StoreSyncTargets
import app.hapi.data.store.WindowSnapshots
import app.hapi.protocol.wire.SyncEvent
import app.hapi.companion.ui.components.BoundedSvgDecoder
import app.hapi.companion.ui.markdown.SessionImageFetcher
import app.hapi.companion.ui.markdown.SessionImageKeyer
import coil.ImageLoader
import java.io.Closeable
import java.io.File
import java.util.Base64
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Dispatcher
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient

/**
 * Everything scoped to the **active** hub. [AppGraph] creates one per
 * active-hub change (observing `HubRegistry.state`) and [close]s the previous
 * one — nothing here survives a hub switch.
 *
 * Wiring: [HubSession] (REST + silent re-auth, from `:core:data`) → its
 * `ensureFreshToken` adapts to the [SseEngine]'s token provider (SSE
 * authenticates only at connect time) → [SyncEventRouter] fans engine events
 * out to [StoreSyncTargets], which feeds the per-hub stores below. Screens
 * own the actual SSE subscriptions (session list = global pipe, open chat =
 * its session pipe), all against this one engine.
 */
class HubGraph(
    hubUrl: String,
    credentialStore: CredentialStore,
    authEvents: AuthEvents,
    /** Application context: Coil loader + cache/files roots derive from it. */
    context: Context,
    fallbackUrls: List<String> = emptyList(),
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000 },
) : Closeable {

    /** Child of nothing on purpose: cancelled explicitly in [close]. */
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    private val normalizedPrimaryUrl: String = HubUrls.normalize(hubUrl) ?: hubUrl.trimEnd('/')

    /**
     * Multi-URL failover router: transparently rotates between
     * [normalizedPrimaryUrl] and [fallbackUrls] without recreating [HubGraph]
     * or changing the logical persistence key (`hubUrl`).
     */
    val endpointRouter: HubEndpointRouter = HubEndpointRouter(
        primaryUrl = normalizedPrimaryUrl,
        fallbackUrls = fallbackUrls,
        scope = scope,
        onEndpointChanged = { onEndpointSwitched() },
    )

    val session: HubSession = HubSession(
        hubUrl = normalizedPrimaryUrl,
        credentialStore = credentialStore,
        authEvents = authEvents,
        imageCacheDir = File(File(context.cacheDir, "hub-images"), dirNameFor(normalizedPrimaryUrl)),
        endpointRouter = endpointRouter,
    )

    /** Normalized primary origin (logical hub identity / persistence key). */
    val hubUrl: String get() = session.hubUrl

    /**
     * `POST /api/visibility` reporting, fed subscription ids by the handshake
     * hook and cleared immediately on SSE close/unsubscribe so historical
     * sessions never accumulate.
     */
    val visibilityReporter: VisibilityReporter =
        VisibilityReporter(session.api::setVisibility, scope)

    private val sseTransport: OkHttpSseTransport = OkHttpSseTransport()

    /**
     * Shared WebSocket-tuned HTTP client for `/terminal` connections on this
     * hub: dedicated [Dispatcher] so long-lived PTY sockets never starve REST
     * requests, no read/write timeouts (streaming), shares multi-URL failover
     * + IPv4-preferred DNS, and torn down cleanly on hub switch via [close]
     * instead of leaking one OkHttpClient per screen. Initialized before
     * [networkMonitor] so early route-change pool evictions always see it.
     */
    val terminalHttpClient: OkHttpClient = OkHttpClient.Builder()
        .dns(Ipv4PreferredDns.INSTANCE)
        .followSslRedirects(false)
        .addInterceptor(EndpointRewriteInterceptor(session.hubUrl.toHttpUrl(), endpointRouter))
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(0, TimeUnit.MILLISECONDS)
        .dispatcher(Dispatcher())
        .build()

    val sseEngine: SseEngine = SseEngine(
        baseUrlProvider = { endpointRouter.currentBaseUrl },
        transport = sseTransport,
        tokenProvider = SessionTokenProvider(session, credentialStore),
        scope = scope,
        onConnectionClosed = { _, subscriptionId -> visibilityReporter.onClose(subscriptionId) },
        onUnsubscribed = visibilityReporter::onUnsubscribe,
        onTransportSuccess = { endpoint -> endpointRouter.recordSuccess(endpoint) },
        onTransportFailure = { endpoint, code ->
            if (code == null || code in 502..504) {
                endpointRouter.recordNetworkFailure(endpoint)
            } else {
                endpointRouter.recordHttpResponse(code, endpoint)
            }
        },
    )

    private val mutableLifecycleForeground = MutableStateFlow(true)
    val lifecycleForeground: StateFlow<Boolean> = mutableLifecycleForeground.asStateFlow()

    private val mutableNetworkRoute = MutableStateFlow<NetworkRoute?>(null)
    val networkRoute: StateFlow<NetworkRoute?> = mutableNetworkRoute.asStateFlow()

    private val connectionLock = Any()
    private var lastNetworkRoute: NetworkRoute? = null
    private var backgroundedAtMs: Long? = null

    internal fun onNetworkRouteChanged(route: NetworkRoute) {
        val shouldEvict = synchronized(connectionLock) {
            val previous = lastNetworkRoute
            lastNetworkRoute = route
            // Evict pooled zombie sockets on any real route switch or network
            // loss (skip the initial baseline publication at construction).
            previous != null && (previous != route || route.networkId == null)
        }
        mutableNetworkRoute.value = route
        if (shouldEvict) {
            endpointRouter.onNetworkRouteChanged()
            evictAllConnectionPools()
        }
        sseEngine.networkChanged(route)
    }

    private fun onEndpointSwitched() {
        evictAllConnectionPools()
        sseEngine.reconnectAll()
    }

    private fun evictAllConnectionPools() {
        session.evictConnections()
        sseTransport.evictConnections()
        terminalHttpClient.connectionPool.evictAll()
    }

    private val networkMonitor = AndroidNetworkMonitor(context, ::onNetworkRouteChanged)

    /** Per-hub snapshot root (filesDir — survives cache pressure). */
    private val snapshotDir: File = File(File(context.filesDir, "hubs"), dirNameFor(session.hubUrl))

    val sessionStore: SessionStore = SessionStore(session.api, scope, snapshotDir)

    /**
     * Per-session scratchlist cache (B-M4d), refetched when a session patch
     * carries the `scratchlistUpdatedAt` trigger.
     */
    val scratchlistStore: ScratchlistStore = ScratchlistStore(
        api = session.api,
        scope = scope,
        invalidations = sessionStore.scratchlistInvalidations,
    )

    val machineStore: MachineStore = MachineStore(session.api, scope, snapshotDir)

    private val readNamespace = credentialStore.get(session.hubUrl)?.jwt?.let { JwtPeek.peek(it)?.ns }
    val lastSeenStore: LastSeenStore = LastSeenStore(scope, snapshotDir, namespace = readNamespace)

    private fun configureReadState() {
        scope.launch {
            val namespace = readNamespace ?: runCatching { session.ensureFreshToken()?.let { JwtPeek.peek(it)?.ns } }.getOrNull()
                ?: return@launch
            lastSeenStore.configure(namespace) { id, state ->
                check(session.ensureFreshToken()?.let { JwtPeek.peek(it)?.ns } == namespace) { "Read state identity changed" }
                session.api.updateSessionReadState(id, state).readState
            }
        }
    }

    init { configureReadState() }

    val messageWindows: MessageWindowStores = MessageWindowStores(
        api = session.api,
        scope = scope,
        snapshots = WindowSnapshots(File(snapshotDir, "windows"), scope = scope),
        historyRetentionLimit = app.hapi.protocol.window.OLDER_LOAD_WINDOW_SIZE,
    )

    private val mutableToasts = MutableSharedFlow<SyncEvent.Toast>(extraBufferCapacity = 16)

    /** Hub-pushed in-app banners (never replayed); UI consumption lands in M4/M5. */
    val toasts: SharedFlow<SyncEvent.Toast> = mutableToasts.asSharedFlow()

    /**
     * Global connection banner state (slice C-①): reconnecting/syncing notice
     * from the global pipe + the resync lifecycle. Lives before
     * [syncTargets] so its synchronous `onResyncEvent` hook can feed it.
     */
    val connectionChrome: ConnectionChrome =
        ConnectionChrome(
            globalOutageNotice = sseEngine.connectionOutageNotice(SseSubscriptionKey.Global),
            scope = scope,
            networkRoute = networkRoute,
        )

    /**
     * Runner version-skew banner state (slice C-②): machines missing required
     * capabilities + the manual restart exit.
     */
    val runnerSkewChrome: RunnerSkewChrome =
        RunnerSkewChrome(
            machines = machineStore.machines,
            restartRunner = { machineId -> session.api.restartMachineRunner(machineId) },
            scope = scope,
        )

    val syncTargets: SyncTargets = StoreSyncTargets(
        sessions = sessionStore,
        machines = machineStore,
        scope = scope,
        messageWindows = messageWindows,
        onToastEvent = { mutableToasts.tryEmit(it) },
        onHandshakeEvent = visibilityReporter::onHandshake,
        onResyncEvent = connectionChrome::onResyncEvent,
    )

    val syncEventRouter: SyncEventRouter = SyncEventRouter(syncTargets)

    /**
     * Hub-lifetime owner of the global SSE subscription (dual-subscription
     * model): queued/consumed bookkeeping and list badges stay fresh no
     * matter which screen is open. Torn down with [scope] on [close].
     */
    val globalPipe: GlobalSsePipe = GlobalSsePipe(sseEngine, syncTargets, scope).also { it.start() }

    /**
     * Process foreground/background: defer/release SSE retries and report
     * visibility to the hub (push suppression). Driven by `AppGraph` from
     * `ProcessLifecycleOwner`.
     */
    fun setLifecycleForeground(foreground: Boolean) {
        val shouldEvict = synchronized(connectionLock) {
            if (!foreground) {
                if (backgroundedAtMs == null) backgroundedAtMs = nowMs()
                false
            } else {
                val wentBackgroundAt = backgroundedAtMs
                backgroundedAtMs = null
                wentBackgroundAt != null && nowMs() - wentBackgroundAt > BACKGROUND_EVICT_THRESHOLD_MS
            }
        }
        mutableLifecycleForeground.value = foreground
        if (shouldEvict) {
            // After >30s in background/Doze, mobile NATs may have silently
            // dropped idle TCP mappings; evict before waking SSE/REST.
            evictAllConnectionPools()
        }
        endpointRouter.setForeground(foreground)
        sseEngine.setLifecycleForeground(foreground)
        visibilityReporter.setForeground(foreground)
        lastSeenStore.setForeground(foreground)
        if (!foreground) {
            scope.launch { messageWindows.flush() }
        }
        if (foreground) configureReadState()
    }

    /**
     * Loads `/api/sessions/:id/generated-images/:imageId` (and any other hub
     * URL) through the authed image client: JWT interceptor + silent 401
     * re-auth + the per-hub 256 MB disk cache (images are immutable + ETagged).
     * [BoundedSvgDecoder] rides along so SVG documents (generated images,
     * image-mime scratchlist attachments) render like the web's `<img>`
     * treatment with bounded size and entity-expansion protection.
     */
    val imageLoader: ImageLoader = ImageLoader.Builder(context)
        .components { add(BoundedSvgDecoder.Factory()) }
        .okHttpClient(session.imageClient)
        .build()

    /** Absolute URL of a generated image, for [imageLoader]. */
    fun generatedImageUrl(sessionId: String, imageId: String): String =
        "${session.hubUrl}/api/sessions/$sessionId/generated-images/$imageId"

    /** Absolute URL of a scratchlist attachment's raw bytes, for [imageLoader]. */
    fun scratchlistAttachmentUrl(sessionId: String, attachmentId: String): String =
        "${session.hubUrl}/api/sessions/$sessionId/scratchlist/attachments/$attachmentId"

    /**
     * Coil loader for markdown inline images that point at workspace files
     * (`![](chart.png)`): the default component set plus a fetcher for
     * `SessionImageRequest`, which reads the file through the authed session
     * file API (`GET /api/sessions/:id/file?path=&maxBytes=`, base64 body
     * decoded) capped at 10 MiB like the web. Requests carry their own
     * session id, so one loader serves every chat of this hub.
     */
    val sessionFileImageLoader: ImageLoader = ImageLoader.Builder(context)
        .components {
            add(BoundedSvgDecoder.Factory())
            add(SessionImageKeyer())
            add(SessionImageFetcher.Factory { sessionId, path, maxBytes ->
                val response = session.api.readSessionFile(sessionId, path, maxBytes)
                if (!response.success) null
                else response.content?.let { Base64.getDecoder().decode(it) }
            })
        }
        .build()

    /** Per-session composer drafts, keyed under this hub (process-wide DataStore). */
    val chatDrafts: ChatDrafts = DataStoreChatDrafts(context.chatDraftsDataStore, hubKey = session.hubUrl)

    private val skillPreferences = context.hapiDataStore

    /** Use the namespace from this chat's existing server-provided session detail. */
    internal fun recentSkills(sessionId: String): RecentSkills = DataStoreRecentSkills(
        skillPreferences,
        hubUrl,
        sessionStore.sessionDetail(sessionId).map { detail -> detail?.takeIf { it.id == sessionId }?.namespace },
    )

    /** Hub-scoped parked terminal ids (reattached when returning to a session on this hub). */
    val terminalIds: TerminalIdRegistry = TerminalIdRegistry()

    override fun close() {
        networkMonitor.close()
        endpointRouter.close()
        lastSeenStore.shutdown()
        scope.cancel()
        sseTransport.close()
        terminalHttpClient.dispatcher.cancelAll()
        terminalHttpClient.dispatcher.executorService.shutdown()
        terminalHttpClient.connectionPool.evictAll()
        imageLoader.shutdown()
        sessionFileImageLoader.shutdown()
        session.close()
    }

    private companion object {
        const val BACKGROUND_EVICT_THRESHOLD_MS: Long = 30_000L

        /**
         * Filesystem-safe per-hub directory name. Distinct hubs must map to
         * distinct directories (OkHttp caches require exclusive dirs);
         * origins differing only in `[^A-Za-z0-9._-]` characters cannot
         * collide because those are exactly `://` and `:`.
         */
        fun dirNameFor(hubUrl: String): String =
            hubUrl.replace(Regex("[^A-Za-z0-9._-]"), "_")
    }
}

/**
 * Adapts [HubSession.ensureFreshToken] to the engine's [SseTokenProvider].
 *
 * `forceRefresh` (the hub just 401'd the previous token) drops both JWT
 * caches — the persisted copy and the authenticator's in-memory one — so
 * `ensureFreshToken` has to do a genuine `POST /api/auth` exchange instead of
 * returning a token the hub already rejected (rotated jwt-secret, clock skew).
 */
class SessionTokenProvider(
    private val session: HubSession,
    private val credentialStore: CredentialStore,
) : SseTokenProvider {

    override suspend fun freshToken(forceRefresh: Boolean): String? {
        if (forceRefresh) {
            withContext(Dispatchers.IO) {
                credentialStore.get(session.hubUrl)?.let { credentials ->
                    credentialStore.set(credentials.copy(jwt = null, jwtObtainedAtMs = null))
                }
            }
            session.authenticator.clearCachedJwt()
        }
        return session.ensureFreshToken()
    }
}
