package app.hapi.data.sse

import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.SyncEvents
import kotlin.coroutines.cancellation.CancellationException
import kotlin.coroutines.coroutineContext
import kotlin.random.Random
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Supplies the JWT for the SSE URL. Deliberately minimal so `sse/` stays
 * decoupled from the auth layer — `:app` adapts the real auth manager to it.
 */
fun interface SseTokenProvider {
    /**
     * Returns a token expected to be valid now, or null when none is
     * obtainable (not paired / hub unreachable for the auth exchange).
     *
     * @param forceRefresh true when the hub just rejected the previous token
     *   with 401 — the implementation must re-exchange instead of returning
     *   its cache.
     */
    suspend fun freshToken(forceRefresh: Boolean): String?
}

/** What [SseEngine] emits downstream, per subscription key. */
sealed interface EngineEvent {
    /** The hub's resume verdict (`sse.md#handshake-and-resume`). */
    enum class Resume {
        /** The replay that follows contains every missed event — skip the REST resync. */
        Ok,

        /** Continuity unproven (or field absent — older hubs): full REST resync. */
        Gap,
    }

    /**
     * The `connection-changed {status:connected}` handshake was received.
     * [subscriptionId] feeds `POST /api/visibility` reporting (it changes on
     * every reconnect).
     */
    data class Handshake(
        val subscriptionId: String?,
        val resume: Resume,
    ) : EngineEvent

    /**
     * A post-handshake protocol event. Never `heartbeat`/`connection-changed`
     * (consumed by the engine) and never `Unknown` (dropped, mirroring web).
     */
    data class Sync(val event: SyncEvent) : EngineEvent
}

/**
 * The SSE connection manager: at most one connection per subscription key
 * (`global` / `session:<id>`), each driven by its own retry loop implementing
 * the normative reconnect policy (`docs/api/client-contract/sse.md`,
 * reference `web/src/hooks/useSSE.ts`):
 *
 * - token fetch → connect → handshake gate (`connection-changed
 *   {status:connected}`) with a 10 s connect deadline → live streaming;
 * - resume cursor = last non-null frame id, kept **per key** (a cursor
 *   replayed under a different filter set would verify against the wrong
 *   filter), advanced only **after** the downstream emit returns — i.e. after
 *   every collector has accepted the event into its collect loop. A busy
 *   collector therefore holds back acknowledgement of every later event
 *   (at-least-once; per the contract, handlers must be idempotent);
 * - 90 s staleness watchdog ticking every 10 s (any frame counts, heartbeats
 *   included; checks skipped while backgrounded);
 * - exponential backoff 1 s → 30 s (300 s after 8 attempts) + jitter, first
 *   retry immediate, attempt counter reset on every successful handshake;
 * - one silent token refresh per cycle on 401, costing no backoff attempt;
 * - [setLifecycleForeground]: backgrounding defers retries but keeps a live
 *   connection open (OS-imposed teardown grace is the caller's concern);
 *   foregrounding releases deferred retries immediately and force-reconnects
 *   a connection whose last activity is older than 45 s.
 *
 * All waiting uses `kotlinx.coroutines` [delay] on the provided [scope], so
 * `runTest` virtual time drives the whole state machine ([nowMs] must then be
 * the test scheduler's clock).
 *
 * Usage: collect [events] **before** [subscribe] — emissions with no
 * collector are dropped (zero-replay [SharedFlow]).
 */
class SseEngine(
    private val baseUrlProvider: () -> String,
    private val transport: SseTransport,
    private val tokenProvider: SseTokenProvider,
    private val scope: CoroutineScope,
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val random: Random = Random.Default,
    private val onConnectionClosed: (SseSubscriptionKey, String) -> Unit = { _, _ -> },
    private val onUnsubscribed: (SseSubscriptionKey) -> Unit = {},
    private val onTransportSuccess: (String) -> Unit = {},
    private val onTransportFailure: (String, Int?) -> Unit = { _, _ -> },
) {
    constructor(
        baseUrl: String,
        transport: SseTransport,
        tokenProvider: SseTokenProvider,
        scope: CoroutineScope,
        nowMs: () -> Long = { System.nanoTime() / 1_000_000 },
        random: Random = Random.Default,
        onConnectionClosed: (SseSubscriptionKey, String) -> Unit = { _, _ -> },
        onUnsubscribed: (SseSubscriptionKey) -> Unit = {},
        onTransportSuccess: (String) -> Unit = {},
        onTransportFailure: (String, Int?) -> Unit = { _, _ -> },
    ) : this(
        baseUrlProvider = { baseUrl },
        transport = transport,
        tokenProvider = tokenProvider,
        scope = scope,
        nowMs = nowMs,
        random = random,
        onConnectionClosed = onConnectionClosed,
        onUnsubscribed = onUnsubscribed,
        onTransportSuccess = onTransportSuccess,
        onTransportFailure = onTransportFailure,
    )
    private val lock = Any()
    private val subscriptions = mutableMapOf<String, Subscription>()

    /**
     * Resume cursors, keyed by subscription key. Deliberately retained across
     * [unsubscribe]/[subscribe] cycles: a cursor stays valid for its own
     * filter set and turns the next handshake into `resume: ok`.
     */
    private val cursors = mutableMapOf<String, String>()
    private val foreground = MutableStateFlow(true)
    private val networkRoute = MutableStateFlow<NetworkRoute?>(null)

    private class Subscription {
        /**
         * Zero replay, zero buffer: `emit` resumes only once every collector
         * has taken the value into its collect loop (no buffering), which is
         * what lets the engine order the cursor update after the downstream
         * hand-off — an event still queued behind a busy collector is never
         * acknowledged.
         */
        val events = MutableSharedFlow<EngineEvent>()
        val state = MutableStateFlow(ConnectionState())
        val reconnectRevision = MutableStateFlow(0L)
        var phase = ConnectionState.Phase.Idle
        var lastFailure: ConnectionFailure? = null
        var job: Job? = null
    }

    /** The per-key event stream. Stable across subscribe/unsubscribe cycles. */
    fun events(key: SseSubscriptionKey): SharedFlow<EngineEvent> = subscription(key).events

    fun connectionState(key: SseSubscriptionKey): StateFlow<ConnectionState> = subscription(key).state.asStateFlow()

    fun reconnecting(key: SseSubscriptionKey) = connectionState(key).reconnectNotice(nowMs)

    /**
     * [reconnectOutageNotice] on this engine's own clock (the grace compares
     * against `outageStartedAtMs`, which this engine stamped) — banner
     * visibility/reason labeling must not mix clocks. An auth-side outage
     * (token refresh keeps failing before any transport attempt) surfaces as
     * [OutageNotice] with a null failure: visible, reason unknown.
     */
    fun connectionOutageNotice(key: SseSubscriptionKey): Flow<OutageNotice?> =
        connectionState(key).reconnectOutageNotice(nowMs)

    /** Cancellation joins the previous attempt before opening another socket. */
    fun requestReconnect(key: SseSubscriptionKey) {
        synchronized(lock) {
            val sub = subscriptions[key.key] ?: return
            if (sub.job?.isActive != true) return
            publishState(sub, ConnectionState.Phase.Backoff)
            sub.reconnectRevision.value += 1
        }
    }

    /** Reconnects every active subscription immediately (e.g. after endpoint failover). */
    fun reconnectAll() {
        synchronized(lock) {
            subscriptions.values
                .filter { it.job?.isActive == true }
                .forEach { sub ->
                    publishState(sub, ConnectionState.Phase.Backoff)
                    sub.reconnectRevision.value += 1
                }
        }
    }

    fun networkChanged(route: NetworkRoute) {
        synchronized(lock) {
            val previous = networkRoute.value
            if (previous == route) return
            networkRoute.value = route
            // The first callback establishes the baseline, not a route change.
            if (previous == null) return
            subscriptions.values.filter { it.job?.isActive == true }.forEach { sub ->
                publishState(sub, ConnectionState.Phase.Backoff)
                sub.reconnectRevision.value += 1
            }
        }
    }

    /** Starts the connection loop for [key]. No-op when already running. */
    @OptIn(ExperimentalCoroutinesApi::class)
    fun subscribe(key: SseSubscriptionKey) {
        val sub = subscription(key)
        synchronized(lock) {
            if (sub.job?.isActive == true) {
                return
            }
            val previous = sub.job
            sub.job = scope.launch {
                previous?.join()
                sub.reconnectRevision.collectLatest {
                    awaitForeground()
                    runSubscriptionLoop(key, sub)
                }
            }
        }
    }

    /** Tears down [key]'s connection (the cursor is retained for resumes). */
    fun unsubscribe(key: SseSubscriptionKey) {
        val job = synchronized(lock) {
            val sub = subscriptions[key.key]
            sub?.job.also {
                it?.cancel()
                if (sub != null) {
                    publishState(sub, ConnectionState.Phase.Idle)
                }
            }
        }
        job?.cancel()
        onUnsubscribed(key)
    }

    /**
     * Lifecycle input. Background: in-flight retries and new failures wait
     * (no retry is scheduled at all — mirroring web's hidden-tab deferral),
     * but an already-live connection stays open. Foreground: deferred retries
     * run immediately, and a live-but-stale connection (no activity for 45 s)
     * is torn down and rebuilt — an OS suspend can kill the socket without
     * any error surfacing.
     */
    fun setLifecycleForeground(foreground: Boolean) {
        synchronized(lock) {
            val resuming = foreground && !this.foreground.value
            this.foreground.value = foreground
            subscriptions.values.forEach {
                publishState(it, it.phase)
                if (resuming && it.phase == ConnectionState.Phase.Backoff && it.job?.isActive == true) {
                    it.reconnectRevision.value++
                }
            }
        }
    }

    private fun publishState(sub: Subscription, phase: ConnectionState.Phase) = synchronized(lock) {
        sub.phase = phase
        val visiblePhase = if (!foreground.value && phase != ConnectionState.Phase.Idle) ConnectionState.Phase.Suspended else phase
        val start = when (visiblePhase) {
            ConnectionState.Phase.Backoff -> sub.state.value.outageStartedAtMs ?: nowMs()
            ConnectionState.Phase.Connecting -> sub.state.value.outageStartedAtMs
            else -> null
        }
        if (visiblePhase == ConnectionState.Phase.Connected) sub.lastFailure = null
        val failure = if (visiblePhase == ConnectionState.Phase.Connected) null else sub.lastFailure
        sub.state.value = ConnectionState(visiblePhase, start, failure)
    }

    private fun subscription(key: SseSubscriptionKey): Subscription = synchronized(lock) {
        subscriptions.getOrPut(key.key) { Subscription() }
    }

    private fun cursorFor(key: SseSubscriptionKey): String? = synchronized(lock) { cursors[key.key] }

    private fun setCursor(key: SseSubscriptionKey, id: String) {
        synchronized(lock) { cursors[key.key] = id }
    }

    private suspend fun runSubscriptionLoop(key: SseSubscriptionKey, sub: Subscription) {
        var attempt = 0
        var authRetriedThisCycle = false
        var forceTokenRefresh = false
        while (coroutineContext.isActive) {
            publishState(sub, ConnectionState.Phase.Connecting)
            val token = tokenProvider.freshToken(forceTokenRefresh)
            forceTokenRefresh = false
            if (token == null) {
                publishState(sub, ConnectionState.Phase.Backoff)
                attempt = backoffThenAwaitForeground(attempt)
                continue
            }
            // If the app backgrounded while token refresh was in flight, defer
            // opening a new socket until foreground returns so we never connect
            // with stale hidden visibility or burn background connects.
            if (!foreground.value) {
                publishState(sub, ConnectionState.Phase.Backoff)
                awaitForeground()
                continue
            }

            val outcome = runAttempt(key, sub, token)
            sub.lastFailure = ConnectionFailure(
                reason = outcome.endReason ?: DisconnectReason.Closed,
                httpCode = outcome.failureCode.takeIf { outcome.endReason == DisconnectReason.TransportError },
            )
            publishState(sub, ConnectionState.Phase.Backoff)

            if (outcome.handshakeReached) {
                // "Reset the attempt counter to 0 on every successful open."
                attempt = 0
                authRetriedThisCycle = false
            } else if (
                outcome.endReason == DisconnectReason.TransportError
                || outcome.endReason == DisconnectReason.ConnectTimeout
            ) {
                onTransportFailure(outcome.attemptBaseUrl, outcome.failureCode)
            }
            if (outcome.failureCode == 401 && !authRetriedThisCycle) {
                // One silent re-auth per cycle: reconnect immediately with a
                // forced token refresh, consuming no backoff attempt. A second
                // 401 in the same cycle falls through to normal backoff.
                authRetriedThisCycle = true
                forceTokenRefresh = true
                awaitForeground()
                continue
            }
            attempt = backoffThenAwaitForeground(attempt)
        }
    }

    /**
     * The post-failure wait. Visible: consume one backoff attempt and delay.
     * Backgrounded (at failure time or mid-delay): park until foreground and
     * retry immediately then — a retry that fell due while backgrounded costs
     * no attempt, exactly like the web reference's hidden-tab deferral.
     */
    private suspend fun backoffThenAwaitForeground(attempt: Int): Int {
        if (!foreground.value) {
            awaitForeground()
            return attempt
        }
        val next = attempt + 1
        delay(ReconnectPolicy.delayForAttempt(attempt, random))
        awaitForeground()
        return next
    }

    private suspend fun awaitForeground() {
        combine(foreground, networkRoute) { visible, route -> visible && (route == null || route.networkId != null) }.first { it }
    }

    private class AttemptState(val attemptBaseUrl: String) {
        @Volatile var handshakeReached = false
        @Volatile var subscriptionId: String? = null
        @Volatile var lastActivityAtMs = 0L
        @Volatile var failureCode: Int? = null

        /**
         * Any transport failure was seen this attempt — with or without an
         * HTTP code. Codeless failures (DNS/TLS/socket errors, the dominant
         * mobile outage shape) must still attribute as a transport error like
         * the web's unconditional onerror → transport-error, not as Closed.
         */
        @Volatile var sawFailure = false

        /**
         * Set by whoever ends the attempt (watchdog / resume check before
         * cancelling, transport failure, clean EOF) — the last writer wins,
         * resolved at the end of [runAttempt] when null.
         */
        @Volatile var endReason: DisconnectReason? = null
    }

    private suspend fun runAttempt(
        key: SseSubscriptionKey,
        sub: Subscription,
        token: String,
    ): AttemptState = coroutineScope {
        val attemptBaseUrl = baseUrlProvider()
        val state = AttemptState(attemptBaseUrl)
        state.lastActivityAtMs = nowMs()
        val cursor = cursorFor(key)
        val url = buildEventsUrl(
            baseUrl = attemptBaseUrl,
            token = token,
            subscription = key,
            visibility = if (foreground.value) "visible" else "hidden",
            lastEventId = cursor,
        )

        val collector = launch {
            try {
                transport.open(url, cursor).collect { transportEvent ->
                    when (transportEvent) {
                        TransportEvent.Connected -> state.lastActivityAtMs = nowMs()
                        is TransportEvent.Event -> {
                            val wasHandshaken = state.handshakeReached
                            handleRawEvent(key, sub, transportEvent.event, state)
                            if (!wasHandshaken && state.handshakeReached) {
                                onTransportSuccess(attemptBaseUrl)
                            }
                        }
                        is TransportEvent.Failure -> {
                            state.sawFailure = true
                            state.failureCode = transportEvent.code
                        }
                    }
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
                // SseTransport's contract is to materialize errors as Failure
                // events; a throwing transport degrades to a codeless failure.
            }
        }
        val watchdog = launch { runWatchdog(state, collector) }
        val resumeCheck = launch { runForegroundResumeCheck(state, collector) }

        try {
            collector.join()
        } finally {
            watchdog.cancel()
            resumeCheck.cancel()
            state.subscriptionId?.let { id ->
                onConnectionClosed(key, id)
            }
        }
        if (state.endReason == null) {
            state.endReason = when {
                // Any transport failure — coded or codeless — is a transport
                // error; only a clean EOF with no failure attributes Closed.
                state.sawFailure -> DisconnectReason.TransportError
                else -> DisconnectReason.Closed
            }
        }
        state
    }

    /**
     * Phase 1: the handshake must arrive within [ReconnectPolicy.CONNECT_TIMEOUT_MS]
     * of the attempt starting (an attempt hung on a dead pooled socket never
     * errors on its own). Phase 2: staleness — no frame of any kind for
     * [ReconnectPolicy.STALE_MS] kills the connection; checked every
     * [ReconnectPolicy.WATCHDOG_TICK_MS], skipped while backgrounded.
     */
    private suspend fun runWatchdog(state: AttemptState, collector: Job) {
        val connectDeadline = nowMs() + ReconnectPolicy.CONNECT_TIMEOUT_MS
        while (!state.handshakeReached) {
            val remaining = connectDeadline - nowMs()
            if (remaining <= 0) {
                state.endReason = DisconnectReason.ConnectTimeout
                collector.cancel()
                return
            }
            delay(remaining)
        }
        while (true) {
            delay(ReconnectPolicy.WATCHDOG_TICK_MS)
            if (!foreground.value) {
                continue
            }
            if (nowMs() - state.lastActivityAtMs >= ReconnectPolicy.STALE_MS) {
                state.endReason = DisconnectReason.HeartbeatTimeout
                collector.cancel()
                return
            }
        }
    }

    /**
     * On background→foreground, distrust a connection whose last frame is
     * older than [ReconnectPolicy.RESUME_STALE_MS] and rebuild it right away
     * (the watchdog skipped its checks while backgrounded).
     */
    private suspend fun runForegroundResumeCheck(state: AttemptState, collector: Job) {
        foreground.drop(1).collect { isForeground ->
            if (isForeground && nowMs() - state.lastActivityAtMs >= ReconnectPolicy.RESUME_STALE_MS) {
                state.endReason = DisconnectReason.VisibilityRecovery
                collector.cancel()
            }
        }
    }

    private suspend fun handleRawEvent(
        key: SseSubscriptionKey,
        sub: Subscription,
        raw: SseRawEvent,
        state: AttemptState,
    ) {
        state.lastActivityAtMs = nowMs()
        val parsed = SyncEvents.parse(raw.data)

        if (!state.handshakeReached) {
            // The hub guarantees connection-changed{status:connected} first.
            // Nothing is processed before the handshake (the web reference
            // never observes pre-handshake frames); dropped frames do NOT
            // advance the cursor, so a misbehaving hub would redeliver them.
            val handshake = parsed as? SyncEvent.ConnectionChanged ?: return
            val data = handshake.data
            if (data?.status != "connected") {
                return
            }
            state.handshakeReached = true
            state.subscriptionId = data.subscriptionId
            publishState(sub, ConnectionState.Phase.Connected)
            sub.events.emit(EngineEvent.Handshake(data.subscriptionId, resumeVerdict(data.resume)))
            return
        }

        when (parsed) {
            is SyncEvent.Heartbeat -> {
                // Watchdog food only (activity recorded above); no emission.
            }
            is SyncEvent.ConnectionChanged -> {
                // One handshake per connection normally; surface a repeat the
                // way web re-fires onConnect on every connection-changed.
                val data = parsed.data
                if (data?.status == "connected") {
                    val previousId = state.subscriptionId
                    if (previousId != null && previousId != data.subscriptionId) {
                        onConnectionClosed(key, previousId)
                    }
                    state.subscriptionId = data.subscriptionId
                    sub.events.emit(EngineEvent.Handshake(data.subscriptionId, resumeVerdict(data.resume)))
                }
            }
            is SyncEvent.Unknown -> {
                if (parsed.raw == null) {
                    // Undecodable frame: web bails out before its cursor
                    // update — don't advance past it.
                    return
                }
                // Unknown-but-well-formed type: skipped without emission
                // (redelivery cannot help), cursor advances below.
            }
            else -> sub.events.emit(EngineEvent.Sync(parsed))
        }

        // At-least-once: the cursor moves past an event only after the
        // downstream emit returned (every collector accepted it; with the
        // zero-buffer flow a busy collector suspends the emit, keeping later
        // events unacknowledged). Frames without an id (heartbeat,
        // connection-changed) leave it untouched — SSE cursors are sticky.
        if (raw.id != null) {
            setCursor(key, raw.id)
        }
    }

    private fun resumeVerdict(resume: String?): EngineEvent.Resume =
        if (resume == "ok") EngineEvent.Resume.Ok else EngineEvent.Resume.Gap
}
