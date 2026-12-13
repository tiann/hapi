package app.hapi.companion.di

import android.content.Context
import android.os.Build
import androidx.annotation.RequiresApi
import app.hapi.companion.feature.chat.composer.AttachmentDrafts
import app.hapi.companion.feature.chat.composer.ChatDrafts
import app.hapi.companion.feature.chat.composer.RecentSkills
import app.hapi.companion.feature.chat.composer.ComposerDraftSnapshots
import app.hapi.companion.feature.home.ConnectionChrome
import app.hapi.companion.feature.home.RunnerSkewChrome
import app.hapi.companion.feature.sessions.ApiSessionExportFetcher
import app.hapi.companion.feature.sessions.SessionExportFormatStore
import app.hapi.companion.feature.sessions.SessionExportSupport
import app.hapi.companion.feature.settings.isOwnerNamespace
import app.hapi.companion.feature.telemetry.TelemetryService
import app.hapi.data.HubSession
import app.hapi.data.clock.HubClock
import app.hapi.data.auth.AuthEvents
import app.hapi.data.auth.CredentialStore
import app.hapi.data.auth.HubUrls
import app.hapi.data.auth.JwtPeek
import app.hapi.data.net.HubEndpointRouter
import app.hapi.data.net.Ipv4PreferredDns
import app.hapi.data.sse.GlobalSsePipe
import app.hapi.data.sse.AndroidNetworkMonitor
import app.hapi.data.sse.NetworkRoute
import app.hapi.data.sse.OkHttpSseTransport
import app.hapi.data.telemetry.OkHttpTelemetryUplink
import app.hapi.data.telemetry.TelemetryOutboxStore
import app.hapi.data.network.NetworkProfileMonitor
import app.hapi.data.sse.SseEngine
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.sse.SseTokenProvider
import app.hapi.data.sse.SyncEventRouter
import app.hapi.data.sse.SyncTargets
import app.hapi.data.sse.VisibilityReporter
import app.hapi.data.store.AgyCatalogAnnouncements
import app.hapi.data.store.BotStore
import app.hapi.data.store.JsonSnapshotStore
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineLabelStore
import app.hapi.data.store.MachineStore
import app.hapi.data.send.AbortedSendStore
import app.hapi.data.send.AbortedSends
import app.hapi.data.send.SendOutbox
import app.hapi.data.send.SendOutboxStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.ScratchlistStore
import app.hapi.data.store.SessionStore
import app.hapi.data.store.SessionTaskStore
import app.hapi.data.store.StoreSyncTargets
import app.hapi.data.store.UsageQuotaStore
import app.hapi.data.store.WindowSnapshots
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.TelemetryDeviceWire
import app.hapi.protocol.wire.TelemetryLevel
import app.hapi.protocol.wire.UpdateFeaturesRequest
import coil.ImageLoader
import coil.decode.Decoder
import coil.decode.GifDecoder
import coil.decode.ImageDecoderDecoder
import coil.decode.SvgDecoder
import java.io.Closeable
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.withContext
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
    /**
     * Machine id → name cache (web `useMachineLabels`' localStorage twin); the
     * app-wide store, so a name survives hub switches. Null in tests that do
     * not read labels.
     */
    machineLabelStore: MachineLabelStore? = null,
    /** Export-dialog format choice; the app-wide [AppGraph] store, shared by every hub (web localStorage twin). */
    sessionExportFormatStore: SessionExportFormatStore? = null,
    /** Telemetry device identity (once-per-install UUID); defaults to a fixed non-persisted id (tests). */
    telemetryDevice: TelemetryDeviceWire = TelemetryDeviceWire(id = "test-device", kind = "berry", origin = "direct"),
    /** Client build label for telemetry batches; defaults to a placeholder (tests). */
    telemetryAppVersion: String = "unknown",
    /**
     * **The one monotonic reading this graph measures elapsed time on.** Everything
     * under this hub derives from it: [hubClock]'s samples (web `ApiClient.hubClock`),
     * [sseEngine]'s idle deadlines, [usageQuotaStore]'s two stale windows and the
     * background-eviction threshold below. One source, so a sample stamped with one
     * reading and aged with another cannot happen (see `MonotonicClock` property 2).
     *
     * It is a boot uptime in milliseconds that counts through deep sleep
     * ([app.hapi.data.clock.MonotonicClock] — `SystemClock.elapsedRealtime()`, not
     * `System.nanoTime()`, which stops while the CPU sleeps and would make a night in
     * Doze look like a few minutes of background time).
     *
     * **Required, with no default.** It used to default to
     * `System.nanoTime() / 1_000_000`: a *second* monotonic domain at the assembly
     * point, so [hubClock] (whose own default read `elapsedRealtime`) aged samples in
     * one domain while this class measured background time in the other. And the
     * mockable `android.jar` answers `0` for an inherited Android reading in a JVM test
     * (which is what `unitTests.isReturnDefaultValues` used to allow — it is gone from
     * both modules now): monotonic and standing still, so a forgotten wiring site would
     * be green in tests and frozen on device. `AppGraph` names
     * `MonotonicClock::nowMs`; `ClockWiringTest` fails if the wiring drifts.
     */
    private val nowMs: () -> Long,
    /**
     * How long [SessionStore]'s summary snapshot may hold a state change before it writes it
     * (default: the 500 ms debounce). Only tests set it — held open, so the only write they can
     * observe is [flushPersistence], the flush the background transition is asserted to perform.
     */
    private val sessionSnapshotDebounceMs: Long = JsonSnapshotStore.DEFAULT_DEBOUNCE_MS,
) : Closeable {

    /** Child of nothing on purpose: cancelled explicitly in [close]. */
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    private val normalizedPrimaryUrl: String = HubUrls.normalize(hubUrl) ?: hubUrl.trimEnd('/')

    /**
     * Multi-URL failover router (OPT-20): transparently rotates between
     * [normalizedPrimaryUrl] and [fallbackUrls] without recreating [HubGraph]
     * or changing the logical persistence key (`hubUrl`).
     */
    val endpointRouter: HubEndpointRouter = HubEndpointRouter(
        primaryUrl = normalizedPrimaryUrl,
        fallbackUrls = fallbackUrls,
        scope = scope,
        onEndpointChanged = { onEndpointSwitched() },
    )

    /**
     * The hub's clock (web `ApiClient.hubClock`): every REST list read's `serverTime` and every
     * SSE `heartbeat` timestamp is a sample, and the list's "minutes ago", its in-progress
     * buckets and its stale-job judgement all read [HubClock.now] rather than the phone's wall
     * clock, which a time zone or an NTP step can put hours away from the hub's.
     */
    val hubClock: HubClock = HubClock(
        wallMs = System::currentTimeMillis,
        monotonicMs = nowMs,
    )

    val session: HubSession = HubSession(
        hubUrl = normalizedPrimaryUrl,
        credentialStore = credentialStore,
        authEvents = authEvents,
        imageCacheDir = File(File(context.cacheDir, "hub-images"), dirNameFor(normalizedPrimaryUrl)),
        endpointRouter = endpointRouter,
        hubClock = hubClock,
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

    val networkProfileMonitor: NetworkProfileMonitor = NetworkProfileMonitor()

    private val sseTransport: OkHttpSseTransport = OkHttpSseTransport()

    /**
     * Shared WebSocket client for `/terminal` & agent-terminal Socket.IO
     * connections, the dictation providers and the voice assistant: avoids
     * creating (and leaking) a fresh OkHttpClient + thread pool per terminal or
     * reconnect, and is evicted/shut down with this hub.
     */
    val terminalHttpClient: OkHttpClient = buildTerminalHttpClient()

    val sseEngine: SseEngine = SseEngine(
        baseUrlProvider = { endpointRouter.currentBaseUrl },
        transport = sseTransport,
        tokenProvider = SessionTokenProvider(session, credentialStore),
        scope = scope,
        // The same reading as [hubClock]: a connection's idle age and a hub sample's
        // age are measured on one timeline, so "stale" means the same thing in both.
        nowMs = nowMs,
        onConnectionClosed = { _, subscriptionId -> visibilityReporter.onClose(subscriptionId) },
        onUnsubscribed = visibilityReporter::onUnsubscribe,
        onTransportSuccess = { endpoint ->
            endpointRouter.recordSuccess(endpoint)
            networkProfileMonitor.setSlowTransport(false)
        },
        onTransportFailure = { endpoint, code ->
            if (code == null || code in 502..504) {
                endpointRouter.recordNetworkFailure(endpoint)
                networkProfileMonitor.setSlowTransport(true)
            } else {
                endpointRouter.recordHttpResponse(code, endpoint)
            }
        },
        // The pipe's heartbeats are the clock's samples while no REST read is in flight.
        onHeartbeatTimestamp = { timestamp -> hubClock.observe(timestamp) },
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

    val sessionStore: SessionStore = SessionStore(
        api = session.api,
        scope = scope,
        snapshotDir = snapshotDir,
        snapshotDebounceMs = sessionSnapshotDebounceMs,
    )

    /** Usage quota cache + hub setting (agentQuotaAutoRefresh), per Web stale times. */
    val usageQuotaStore: UsageQuotaStore = UsageQuotaStore(session.api, scope, nowMs)

    /**
     * Per-session scratchlist cache (B-M4d), refetched when a session patch
     * carries the `scratchlistUpdatedAt` trigger.
     */
    val scratchlistStore: ScratchlistStore = ScratchlistStore(
        api = session.api,
        scope = scope,
        invalidations = sessionStore.scratchlistInvalidations,
    )

    val machineStore: MachineStore = MachineStore(session.api, scope, snapshotDir, machineLabelStore)

    /** Web Machines badge source. Use the refreshed session token, not global settings or the pairing value. */
    suspend fun machineModelConfigStates(): Map<String, String> {
        if (!isOwnerNamespace(session.ensureFreshToken())) return emptyMap()
        return session.api.getAgentModelConfig().machines.associate { it.machineId to it.state }
    }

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

    init {
        // The hub-settings cadence follows the process lifecycle (web's
        // refetchInterval pauses in a hidden tab).
        scope.launch {
            lifecycleForeground.collect { foreground ->
                if (foreground) startHubSettingsLoop() else hubSettingsJob?.cancel()
            }
        }
    }

    val messageWindows: MessageWindowStores = MessageWindowStores(
        api = session.api,
        scope = scope,
        snapshots = WindowSnapshots(File(snapshotDir, "windows"), scope = scope),
        historyRetentionLimit = app.hapi.protocol.window.OLDER_LOAD_WINDOW_SIZE,
        previewMode = true,
    )

    /**
     * Tap-time concurrent prefetch: hydrates any persisted snapshot for
     * [sessionId], marks activation so cached re-entry prefers latest, and
     * starts `syncTail()`. `MessageWindowStore.syncTail()` single-flights with
     * `ChatViewModel` when Compose navigation lands — zero duplicate requests.
     */
    fun prefetchSessionTail(sessionId: String) {
        if (sessionId.isBlank()) return
        scope.launch {
            runCatching { prefetchSessionTailNow(sessionId) }
        }
    }

    suspend fun prefetchSessionTailNow(sessionId: String) {
        if (sessionId.isBlank()) return
        val store = messageWindows.open(sessionId)
        store.activate()
        store.syncTail()
    }

    /**
     * Sends the user stopped while their request was on the wire, and what
     * settles them (web `lib/abortedSends` + `AbortedSendReconciler`): one
     * for every chat of this hub, living as long as the app, and kept on
     * disk — a cancel followed by closing the app still takes effect.
     */
    val abortedSends: AbortedSends = AbortedSends(
        api = session.api,
        store = AbortedSendStore.OnDisk(File(snapshotDir, "aborted-sends.json")),
        scope = scope,
    ).also { it.start() }

    /**
     * Sends that left the composer and are not the hub's yet (web `lib/sendOutbox`): one for
     * every chat of this hub, written through to disk on every change, so a process death —
     * anywhere, without a goodbye — leaves no unsent message lost. What is carried comes back
     * as rows when the chat is opened again.
     */
    val sendOutbox: SendOutbox = SendOutbox(
        store = SendOutboxStore.OnDisk(File(snapshotDir, "send-outbox.json")),
        scope = scope,
    )

    private val mutableToasts = MutableSharedFlow<SyncEvent.Toast>(extraBufferCapacity = 16)

    /**
     * Hub-pushed in-app toasts (never replayed, no id); collected by
     * `AppToasts` into the app's strip of toasts, and touched they open the
     * session they are about (web `handleToast` + `ToastContainer`).
     */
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
            // The auth-refresh strip speaks only while the global stream is up
            // (web `showAuthRefreshBanner` needs `streamConnected`), and only
            // about a re-exchange that failed — its own signal, not the pipe's
            // outage.
            globalStreamConnected = sseEngine.streamConnected(SseSubscriptionKey.Global),
            authRefreshNotice = sseEngine.authRefreshOutageNotice(),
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

    /**
     * The sessions' repeat and queue tasks (web `useSessionTasks`), one state per
     * session for every chat of this hub: read again when the hub says they
     * changed and after a gap ([syncTargets]).
     */
    val sessionTasks: SessionTaskStore = SessionTaskStore(api = session.api, scope = scope)

    /** Hub-lifetime bot summary & ledger-tick store (`GET /api/bots`, SSE `bots-changed`). */
    val botStore: BotStore = BotStore(api = session.api, scope = scope)

    /**
     * The sessions' export dialog support (web `api` + `localStorage`
     * format twin): the fetcher is this hub's own REST client — a session of
     * another hub is never asked of this one — while the format choice is
     * the one app-wide preference every hub shares, like the web's single
     * localStorage key. Null format store (tests / previews) keeps the
     * dialog entry hidden rather than half-working.
     */
    val sessionExportSupport: SessionExportSupport? = sessionExportFormatStore?.let { formatStore ->
        SessionExportSupport(
            fetcher = ApiSessionExportFetcher(session.api),
            formatStore = formatStore,
        )
    }

    private val mutableFeatures = MutableStateFlow<FeaturesResponse?>(null)
    /** Cached `GET /api/features` (`githubPrAwareness`, `prChipDisplay`, `inputTranslation`). */
    val features: StateFlow<FeaturesResponse?> = mutableFeatures.asStateFlow()

    /**
     * Shared `GET /api/hub-settings` state (web `HappyThread`'s
     * `useQuery(hubSettings, staleTime 30s, refetchInterval 30s, retry false)`):
     * one foreground-aware 30s poll per hub, shared by every chat — a refresh
     * failure keeps the last success (react-query retains data on error), and
     * `sessionSummaryInChat` flips hot across open chats like the web's.
     */
    private val mutableHubSettings = MutableStateFlow<HubSettings?>(null)
    val hubSettings: StateFlow<HubSettings?> = mutableHubSettings.asStateFlow()

    private var hubSettingsJob: Job? = null

    private fun startHubSettingsLoop() {
        if (hubSettingsJob?.isActive == true) return
        hubSettingsJob = scope.launch {
            while (isActive) {
                runCatching { refreshHubSettings() }
                delay(HUB_SETTINGS_REFRESH_MS)
                // Background pauses the cadence; the next foreground edge
                // restarts the loop (already-active no-ops).
                lifecycleForeground.first { it }
            }
        }
    }

    /** One-shot refresh; a failure keeps the last success. Returns the current value. */
    suspend fun refreshHubSettings(): HubSettings? = try {
        session.api.getHubSettings().also { mutableHubSettings.value = it }
    } catch (cancellation: CancellationException) {
        throw cancellation
    } catch (_: Exception) {
        mutableHubSettings.value
    }

    /** Refreshes `/api/features` into [features] (used on list refresh and Settings open). */
    suspend fun refreshFeatures(): FeaturesResponse =
        session.api.getFeatures().also { mutableFeatures.value = it }

    /** Patches `/api/features` and publishes the answer to [features] across list & chat. */
    suspend fun patchFeatures(request: UpdateFeaturesRequest): FeaturesResponse =
        session.api.patchFeatures(request).also { mutableFeatures.value = it }

    /** Triggers a background `/api/features` refresh if not yet loaded or stale. */
    fun refreshFeaturesAsync() {
        scope.launch { runCatching { refreshFeatures() } }
    }

    // ------------------------------------------------------------ telemetry --

    /**
     * Negotiated telemetry level from the hub's `/api/features` payload (the
     * `telemetry: true` capability bit + `telemetryLevel`): an old hub
     * without the bit reports OFF and the SDK self-disables, like the web.
     */
    val telemetryLevel: StateFlow<TelemetryLevel> = features
        .map { response ->
            if (response != null && response.telemetry == true) {
                TelemetryLevel.fromValue(response.telemetryLevel)
            } else {
                TelemetryLevel.OFF
            }
        }
        .stateIn(scope, SharingStarted.Eagerly, TelemetryLevel.OFF)

    /**
     * Stable account identity for the telemetry outbox: same hub URL with a
     * different account must never replay the previous account's session
     * events. Derived from the JWT's `uid`/`ns` (stable across token refresh);
     * `anonymous` only before the first sign-in, when there is nothing to
     * isolate yet.
     */
    private val telemetryAccountScope: String = runCatching {
        credentialStore.get(normalizedPrimaryUrl)?.jwt?.let { token ->
            JwtPeek.peek(token)?.let { claims -> "${claims.uid ?: 0}-${claims.ns ?: "default"}" }
        }
    }.getOrNull() ?: "anonymous"

    /**
     * The Android telemetry SDK (web `lib/telemetry` port): level-gated
     * capture, threshold/age flushes, disk outbox, exponential backoff, and
     * the self-header uplink. Fail-silent by contract; nothing here can
     * surface as an app bug.
     */
    val telemetry: TelemetryService = TelemetryService(
        scope = scope,
        uplink = OkHttpTelemetryUplink(
            baseUrl = session.hubUrl,
            tokenProvider = { session.ensureFreshToken() },
            client = terminalHttpClient,
        ),
        outbox = TelemetryOutboxStore(File(snapshotDir, "telemetry-outbox-$telemetryAccountScope.json")),
        device = telemetryDevice,
        appVersion = telemetryAppVersion,
        level = telemetryLevel,
        foreground = lifecycleForeground,
    )

    /**
     * `machine-agy-models-updated` fan-out to the pickers showing a catalog
     * (web: one React-Query entry per machine, invalidated for every consumer).
     * Hub-scoped like the stores: a hub switch drops the pickers with it.
     */
    val agyCatalogs: AgyCatalogAnnouncements = AgyCatalogAnnouncements(scope)

    val syncTargets: SyncTargets = StoreSyncTargets(
        sessions = sessionStore,
        machines = machineStore,
        scope = scope,
        messageWindows = messageWindows,
        onToastEvent = { mutableToasts.tryEmit(it) },
        onHandshakeEvent = visibilityReporter::onHandshake,
        onResyncEvent = connectionChrome::onResyncEvent,
        tasks = sessionTasks,
        bots = botStore,
        agyCatalogs = agyCatalogs,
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
        sseEngine.setLifecycleForeground(foreground)
        visibilityReporter.setForeground(foreground)
        lastSeenStore.setForeground(foreground)
        if (!foreground) {
            // The summary list's snapshot is on a debounce, and this is the moment the process may be
            // swiped away inside that window (iOS has flushed from `enterBackground()` all along).
            scope.launch {
                try {
                    flushPersistence()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    // A failed snapshot write only costs the next cold start.
                }
            }
        }
        if (foreground) configureReadState()
    }

    /**
     * Writes every per-hub snapshot a debounce still holds: the session list (the one that matters
     * here — a process killed inside the 500 ms window restores the list as it was *before* the last
     * change), machine names, and the open chat's message windows.
     *
     * Called from three production moments, all of them "the process may not get another turn":
     * [setLifecycleForeground]`(false)` (the app went behind something), [AppGraph.flushPersistence]
     * from `HapiApp.onTrimMemory`/`onLowMemory`, and [AppGraph.swapActiveHub] before this graph is
     * closed and its scope cancelled. Suspend, so a caller that can wait (a hub switch) waits.
     */
    suspend fun flushPersistence() {
        sessionStore.flushPersistence()
        machineStore.flushPersistence()
        messageWindows.flush()
    }

    /**
     * Loads `/api/sessions/:id/generated-images/:imageId` (and any other hub
     * URL) through the authed image client: JWT interceptor + silent 401
     * re-auth + the per-hub 256 MB disk cache (images are immutable + ETagged).
     * `SvgDecoder` rides along so SVG documents (generated images, image-mime
     * scratchlist attachments) render like the web's `<img>` treatment, and
     * [AnimatedImages] adds the animated-image decoder (GIF, animated WebP,
     * P6w) so a `<img>`-matching animation animates here too.
     */
    val imageLoader: ImageLoader = ImageLoader.Builder(context)
        .components {
            add(SvgDecoder.Factory())
            add(AnimatedImages.decoderFactory())
        }
        .okHttpClient(session.imageClient)
        .build()

    /** Absolute URL of a generated image, for [imageLoader]. */
    fun generatedImageUrl(sessionId: String, imageId: String): String =
        "${session.hubUrl}/api/sessions/$sessionId/generated-images/$imageId"

    /** Absolute URL of a scratchlist attachment's raw bytes, for [imageLoader]. */
    fun scratchlistAttachmentUrl(sessionId: String, attachmentId: String): String =
        "${session.hubUrl}/api/sessions/$sessionId/scratchlist/attachments/$attachmentId"

    /** Absolute URL of a hub-relative media path (markdown `![](path)` src), for [imageLoader]. */
    fun hubMediaUrl(path: String): String = "${session.hubUrl}/${path.trimStart('/')}"

    /** Per-session composer drafts, keyed under this hub (process-wide DataStore). */
    val chatDrafts: ChatDrafts = DataStoreChatDrafts(context.chatDraftsDataStore, hubKey = session.hubUrl)

    /** `$`-menu recency ranking (process-wide DataStore, shared across hubs). */
    val recentSkills: RecentSkills = DataStoreRecentSkills(context.recentSkillsDataStore)
    /**
     * Per-session composer attachment drafts (references, not blobs), keyed
     * under this hub — same process-wide DataStore, own max-50 ring (drafts v2).
     */
    val attachmentDrafts: AttachmentDrafts =
        DataStoreAttachmentDrafts(context.chatDraftsDataStore, hubKey = session.hubUrl)

    /**
     * In-memory live composer snapshots (text + attachment references),
     * max-50 ring, shared across screens within this process (drafts v2,
     * web `liveSnapshots` twin).
     */
    val composerDraftSnapshots: ComposerDraftSnapshots = ComposerDraftSnapshots()

    override fun close() {
        networkMonitor.close()
        endpointRouter.close()
        lastSeenStore.shutdown()
        abortedSends.stop()
        scope.cancel()
        sseTransport.close()
        terminalHttpClient.dispatcher.cancelAll()
        terminalHttpClient.dispatcher.executorService.shutdown()
        terminalHttpClient.connectionPool.evictAll()
        imageLoader.shutdown()
        session.close()
    }

    private companion object {
        const val BACKGROUND_EVICT_THRESHOLD_MS: Long = 30_000L

        /** Web `HappyThread` hub-settings cadence (`refetchInterval: 30_000`). */
        const val HUB_SETTINGS_REFRESH_MS: Long = 30_000L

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
 * Keep-alive for the shared WebSocket client (P6d). A cellular NAT mapping is
 * dropped after ~30–60 s of silence, and a socket the radio has forgotten still
 * reads as open — the voice call then goes quiet instead of failing, and an
 * idle terminal never learns it died. SSE is unaffected: it does not use this
 * client at all ([OkHttpSseTransport] builds its own, with its own 20 s
 * keep-alive), so the event streams behave exactly as before.
 */
internal fun buildTerminalHttpClient(): OkHttpClient = OkHttpClient.Builder()
    .dns(Ipv4PreferredDns.INSTANCE)
    .connectTimeout(15, TimeUnit.SECONDS)
    .pingInterval(HUB_WEBSOCKET_PING_SECONDS, TimeUnit.SECONDS)
    .build()

/** 15 s: well under a carrier NAT's idle timeout, well over the ping's own round trip. */
internal const val HUB_WEBSOCKET_PING_SECONDS = 15L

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

/**
 * Animated images on the app's two Coil loaders (P6w): the hub's
 * [HubGraph.imageLoader] and the files viewer's local one
 * (`FileMarkdownPreview`), so a GIF or an animated WebP animates wherever the
 * web's `<img>` would animate it — a markdown image in a thread, a generated
 * image, a scratchlist attachment, a picture the files viewer opens.
 *
 * Which decoder: `ImageDecoderDecoder` (Coil 2's `AnimatedImageDecoder`) from
 * API 28, where `ImageDecoder` animates GIF, animated WebP and — from API 30 —
 * animated HEIF too; `GifDecoder` (the deprecated `Movie`) under it, which is
 * the only animation API a 26/27 phone has. Animated WebP cannot animate there:
 * it decodes as its first frame, which is what those phones did before.
 *
 * Nothing here decodes anything by itself, and no format is forced: Coil asks
 * the decoders it has and falls back to BitmapFactory for the rest, so a still
 * image loads exactly as it did.
 */
internal object AnimatedImages {

    /** `P`: the release `android.graphics.ImageDecoder` arrived in. */
    const val IMAGE_DECODER_API: Int = Build.VERSION_CODES.P

    /** Whether [sdkInt] can animate through `ImageDecoder` (28 and up). */
    fun usesImageDecoder(sdkInt: Int): Boolean = sdkInt >= IMAGE_DECODER_API

    /**
     * The decoder both loaders register for [sdkInt] (the running one by
     * default): one factory, the platform's animated decoder where it exists
     * and the `Movie`-based GIF decoder below it.
     */
    fun decoderFactory(sdkInt: Int = Build.VERSION.SDK_INT): Decoder.Factory {
        if (!usesImageDecoder(sdkInt)) return GifDecoder.Factory()
        // The predicate above takes `sdkInt` so tests can ask about another level; the checker can only read a test of
        // the platform constant, and the factory it guards is API 28. Both are true here: on a real device the
        // parameter *is* that constant, and the second test is what makes the call legal (2026-12-12, first android
        // gate run: `NewApi` on `Factory`).
        return if (Build.VERSION.SDK_INT >= IMAGE_DECODER_API) imageDecoderFactory() else GifDecoder.Factory()
    }

    @RequiresApi(Build.VERSION_CODES.P)
    private fun imageDecoderFactory(): Decoder.Factory = ImageDecoderDecoder.Factory()
}
