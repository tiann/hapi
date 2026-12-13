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
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.transformLatest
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
    data class Sync(val event: SyncEvent, val eventId: String? = null) : EngineEvent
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
 * - exponential backoff 1 s → 30 s (60 s after 8 attempts) + jitter, first
 *   retry immediate, attempt counter reset on every successful handshake; a
 *   connect-timeout resets the ladder and waits at least 2 s;
 * - one silent token refresh per cycle on 401, costing no backoff attempt;
 * - connects with `hold=true` so the hub closes hidden connections after ~10 s
 *   instead of queuing frames behind a suspended mobile socket;
 * - [setLifecycleForeground]: backgrounding defers retries (including after
 *   the hub closes a held connection); foregrounding releases deferred retries
 *   immediately with a fresh banner grace and force-reconnects a surviving
 *   connection whose last activity is older than 45 s.
 *
 * All waiting uses `kotlinx.coroutines` [delay] on the provided [scope], so
 * `runTest` virtual time drives the whole state machine ([nowMs] must then be
 * the test scheduler's clock).
 *
 * The activity timestamps that outlive a `delay` (the 45 s "this connection is
 * stale" rule) are read from [nowMs], which the assembly point must pass: a boot
 * uptime in milliseconds that **counts through deep sleep** and restarts at zero
 * on a reboot. A phone that slept for an hour therefore wakes to a socket whose
 * last frame is an hour old — retried at once, which is what the socket needs —
 * rather than one that looks idle for a minute.
 *
 * That clock is the engine's own, and the instants it publishes live in it: `ConnectionState.outageStartedAtUptimeMs`
 * is an outage's **identity** on that clock and nobody's operand — [reconnecting] and [connectionOutageNotice] use
 * it only to tell "still this outage" from "a new one", and each times its own 2 s visible grace with a `delay`
 * instead of subtracting. That is why neither notice takes a clock at all (2026-12-12 audit, B): the previous
 * signature — "hand me your reading and I'll subtract my stamp" — was an invitation to subtract two origins, which
 * is how a page's 30 s grace came out decades old and its fallback asked the hub inside the blink it exists to wait
 * out (audit, C). A consumer that wants an *age* stamps the moment it learned the outage began, on its own clock.
 *
 * [nowMs] has no default **on purpose**. As a default it was a silent one: a JVM
 * test inherited `MonotonicClock`, the mockable `android.jar` answered `0` for every
 * reading instead of throwing (that is what `unitTests.isReturnDefaultValues` bought,
 * and neither module sets it any more), and a clock frozen at zero while the test
 * scheduler moved made every deadline and every "idle for N seconds" rule trivially
 * satisfied — green without measuring anything. A required parameter makes the
 * omission a compile error. Tests pass the reading they wait on
 * (`testScheduler.currentTime`); production names `MonotonicClock` (`HubGraph`,
 * asserted by `ClockWiringTest`).
 *
 * Usage: collect [events] **before** [subscribe] — emissions with no
 * collector are dropped (zero-replay [SharedFlow]).
 */
class SseEngine(
    private val baseUrlProvider: () -> String,
    private val transport: SseTransport,
    private val tokenProvider: SseTokenProvider,
    private val scope: CoroutineScope,
    /**
     * The monotonic reading this engine measures idle time on — a boot uptime in
     * milliseconds (`MonotonicClock`, or the test scheduler's virtual clock).
     * Required: there is no default to forget to override (class KDoc).
     */
    private val nowMs: () -> Long,
    private val random: Random = Random.Default,
    private val onConnectionClosed: (SseSubscriptionKey, String) -> Unit = { _, _ -> },
    private val onUnsubscribed: (SseSubscriptionKey) -> Unit = {},
    private val onTransportSuccess: (String) -> Unit = {},
    private val onTransportFailure: (String, Int?) -> Unit = { _, _ -> },
    /**
     * Every post-handshake `heartbeat` frame's `data.timestamp`, the hub's own epoch (web
     * `useSSE`: `options.hubClock?.observe(event.data.timestamp)`). The frame is still the
     * watchdog's food and nothing else; this only lets a [app.hapi.data.clock.HubClock] hear it.
     */
    private val onHeartbeatTimestamp: (Long) -> Unit = { },
) {
    constructor(
        baseUrl: String,
        transport: SseTransport,
        tokenProvider: SseTokenProvider,
        scope: CoroutineScope,
        nowMs: () -> Long,
        random: Random = Random.Default,
        onConnectionClosed: (SseSubscriptionKey, String) -> Unit = { _, _ -> },
        onUnsubscribed: (SseSubscriptionKey) -> Unit = {},
        onTransportSuccess: (String) -> Unit = {},
        onTransportFailure: (String, Int?) -> Unit = { _, _ -> },
        onHeartbeatTimestamp: (Long) -> Unit = { },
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
        onHeartbeatTimestamp = onHeartbeatTimestamp,
    )
    private val lock = Any()
    private val subscriptions = mutableMapOf<String, Subscription>()

    /**
     * The engine-wide sign-in-refresh failure (web `useAuth`'s `connectionError`):
     * the forced re-exchange a 401 recovery demanded came back empty.
     * [AuthRefreshOutage.sinceMs] is the visible-grace start on this engine's
     * clock, or null while backgrounded (the grace counts only while visible).
     */
    private data class AuthRefreshOutage(val failure: ConnectionFailure, val sinceMs: Long?)

    private val authRefreshOutage = MutableStateFlow<AuthRefreshOutage?>(null)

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

    /** The reconnecting banner's delayed visibility; it takes no clock (class KDoc, audit B). */
    fun reconnecting(key: SseSubscriptionKey) = connectionState(key).reconnectNotice()

    /**
     * The same grace with the reason attached, for a banner that labels the outage. No clock is
     * handed over: the notice times the grace itself, so nothing here can be subtracted from a
     * reading on another domain. An auth-side outage (token refresh keeps failing before any
     * transport attempt) surfaces as [OutageNotice] with a null failure: visible, reason unknown.
     */
    fun connectionOutageNotice(key: SseSubscriptionKey): Flow<OutageNotice?> =
        connectionState(key).reconnectOutageNotice()

    /**
     * True while [key]'s pipe has completed its handshake — the Android twin of
     * the web's `globalSubscriptionId !== null` (`streamConnected`). The
     * auth-refresh banner is shown only on top of a stream that is still up
     * (web `App.tsx`: `showAuthRefreshBanner = streamConnected && …`): when the
     * pipe that would carry the updates is itself down, the reconnecting banner
     * is the one that speaks.
     */
    fun streamConnected(key: SseSubscriptionKey): Flow<Boolean> =
        connectionState(key)
            .map { it.phase == ConnectionState.Phase.Connected }
            .distinctUntilChanged()

    /**
     * The sign-in-refresh failure as a banner fact (web `connectionError` after
     * a failed `handleSseClosed`, rendered by `reconnecting.authRefreshFailed`):
     * a stream's 401 recovery asked for a forced token re-exchange and got
     * nothing back, so its retries run without any attempt reaching the wire.
     *
     * Deliberately engine-wide, not per key: the token is the account's, one
     * re-exchange failing is the same failure whichever pipe noticed it (web
     * keeps one `connectionError` for the app), and the banner above the page
     * speaks for all of them. It is cleared by the recovery it promises — a
     * token that comes back — which is why it is not simply the per-key outage
     * ([connectionOutageNotice]).
     *
     * [OutageNotice]'s 2 s visible grace applies here too (web
     * `useDelayedFlag(showAuthRefreshBanner, CONNECTION_STATUS_DELAY_MS)`): a
     * re-exchange that comes back on the retry never flashes the banner. The
     * grace is counted only while foregrounded, and starts over on the return —
     * a failure that happened while hidden does not show the moment the app is
     * back, exactly like the reconnecting banner's rule.
     */
    fun authRefreshOutageNotice(): Flow<ConnectionFailure?> =
        authRefreshOutage
            .transformLatest { outage ->
                val since = outage?.sinceMs
                if (outage == null || since == null) {
                    emit(null)
                } else {
                    val remaining = since + ReconnectPolicy.RECONNECTING_BANNER_DELAY_MS - nowMs()
                    if (remaining > 0) {
                        emit(null)
                        delay(remaining)
                    }
                    emit(outage.failure)
                }
            }
            .distinctUntilChanged()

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
            if (previous == route) {
                // Same route re-announced: leave healthy streams alone, but if
                // a network is present wake any pipe sitting in backoff so it
                // retries right away instead of waiting out the ladder.
                if (route.networkId != null) {
                    subscriptions.values
                        .filter { it.job?.isActive == true && it.phase == ConnectionState.Phase.Backoff }
                        .forEach { sub ->
                            publishState(sub, ConnectionState.Phase.Backoff)
                            sub.reconnectRevision.value += 1
                        }
                }
                return
            }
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
        // The pipe that was waiting for its re-exchange is gone: nothing retries
        // on its behalf any more, so the banner's promise ("retrying
        // automatically") goes with it rather than lingering on the page.
        clearAuthRefreshFailure()
        onUnsubscribed(key)
    }

    /**
     * Lifecycle input. Background: in-flight retries and new failures wait
     * (no retry is scheduled at all — mirroring web's hidden-tab deferral),
     * including the end of a `hold` connection the hub closed while hidden;
     * a live non-hold connection stays open. Foreground: deferred retries run
     * immediately, and a live-but-stale connection (no activity for 45 s) is
     * torn down and rebuilt — an OS suspend can kill the socket without any
     * error surfacing. The banner grace restarts from the return, so a stream
     * the hub ended while hidden does not flash the banner on wake.
     */
    fun setLifecycleForeground(foreground: Boolean) {
        synchronized(lock) {
            val resuming = foreground && !this.foreground.value
            this.foreground.value = foreground
            subscriptions.values.forEach {
                if (resuming) {
                    // The outage clock restarts with the page: what accumulated
                    // while hidden must not show at once.
                    it.state.value = it.state.value.copy(outageStartedAtUptimeMs = null)
                }
                publishState(it, it.phase)
                if (resuming && it.phase == ConnectionState.Phase.Backoff && it.job?.isActive == true) {
                    it.reconnectRevision.value++
                }
            }
            // The auth-refresh grace is a visible-only clock as well: hidden, it
            // does not count; on the return it starts over, so a re-exchange that
            // failed while the app was away does not flash the banner on wake.
            authRefreshOutage.value = authRefreshOutage.value?.let { outage ->
                when {
                    !foreground -> outage.copy(sinceMs = null)
                    resuming && outage.sinceMs == null -> outage.copy(sinceMs = nowMs())
                    else -> outage
                }
            }
        }
    }

    private fun publishState(sub: Subscription, phase: ConnectionState.Phase) = synchronized(lock) {
        sub.phase = phase
        val visiblePhase = if (!foreground.value && phase != ConnectionState.Phase.Idle) ConnectionState.Phase.Suspended else phase
        // A suspended pipe keeps no outage start: the grace is counted only
        // while visible and starts over when the page is back.
        val start = when (visiblePhase) {
            ConnectionState.Phase.Backoff -> sub.state.value.outageStartedAtUptimeMs ?: nowMs()
            ConnectionState.Phase.Connecting -> sub.state.value.outageStartedAtUptimeMs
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
            val refreshing = forceTokenRefresh
            forceTokenRefresh = false
            val token = tokenProvider.freshToken(refreshing)
            if (token == null) {
                if (refreshing) {
                    // The 401 recovery's forced re-exchange failed: not a
                    // transport outcome, the sign-in itself. It gets its own
                    // failure (and its own banner) rather than reading as a
                    // nameless outage.
                    val authFailure = ConnectionFailure(
                        reason = DisconnectReason.AuthRefreshFailure,
                        httpCode = AUTH_REFRESH_FAILURE_HTTP_CODE,
                    )
                    sub.lastFailure = authFailure
                    noteAuthRefreshFailure(authFailure)
                }
                publishState(sub, ConnectionState.Phase.Backoff)
                attempt = backoffThenAwaitForeground(attempt)
                continue
            }
            // A token back from the re-exchange itself is the recovery the banner
            // announced: the sign-in works again. A plain fetch is not — the
            // provider may hand back the same rejected cache, and only the
            // handshake below proves that one good.
            if (refreshing) clearAuthRefreshFailure()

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
            if (outcome.endReason == DisconnectReason.ConnectTimeout) {
                // A connect-timeout is not put on the backoff ladder (a slow or
                // wedged pooled socket is not a down hub), and waits at least
                // 2 s so a blackholed line is not knocked on continuously.
                attempt = 0
                backoffThenAwaitForeground(attempt = 0, minDelayMs = ReconnectPolicy.CONNECT_TIMEOUT_RETRY_DELAY_MS)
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
    private suspend fun backoffThenAwaitForeground(attempt: Int, minDelayMs: Long = 0L): Int {
        if (!foreground.value) {
            awaitForeground()
            return attempt
        }
        val next = attempt + 1
        delay(ReconnectPolicy.delayForAttempt(attempt, random, minDelayMs = minDelayMs))
        awaitForeground()
        return next
    }

    private suspend fun awaitForeground() {
        combine(foreground, networkRoute) { visible, route -> visible && (route == null || route.networkId != null) }.first { it }
    }

    /**
     * Arms the engine-wide auth-refresh outage. A second failure keeps the
     * first one's grace start: the banner has been counting since the sign-in
     * first failed, and re-stamping it on every retry would push it out forever.
     */
    private fun noteAuthRefreshFailure(failure: ConnectionFailure) = synchronized(lock) {
        val current = authRefreshOutage.value
        if (current?.failure == failure && current.sinceMs != null) return@synchronized
        authRefreshOutage.value = AuthRefreshOutage(
            failure = failure,
            sinceMs = if (foreground.value) nowMs() else null,
        )
    }

    /** The re-exchange the banner announced has landed: nothing left to say. */
    private fun clearAuthRefreshFailure() {
        if (authRefreshOutage.value != null) authRefreshOutage.value = null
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
            // A pipe that got through has a token the hub accepts: whatever
            // re-exchange failed before is over (web clears `connectionError`
            // when the recovery it promised lands).
            clearAuthRefreshFailure()
            publishState(sub, ConnectionState.Phase.Connected)
            sub.events.emit(EngineEvent.Handshake(data.subscriptionId, resumeVerdict(data.resume)))
            return
        }

        when (parsed) {
            is SyncEvent.Heartbeat -> {
                // Watchdog food (activity recorded above) and the hub's clock sample; no emission.
                parsed.data?.timestamp?.let(onHeartbeatTimestamp)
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
            else -> sub.events.emit(EngineEvent.Sync(parsed, raw.id))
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

    private companion object {
        /**
         * The status whose recovery demanded the forced re-exchange (the one
         * silent re-auth per cycle), carried on the auth-refresh failure so the
         * banner can name it the way web names `connectionError.status`.
         */
        const val AUTH_REFRESH_FAILURE_HTTP_CODE = 401
    }
}
