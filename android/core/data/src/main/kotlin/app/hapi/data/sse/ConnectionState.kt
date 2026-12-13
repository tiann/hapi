package app.hapi.data.sse

import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/**
 * Why an SSE attempt ended — the Android twin of the web reference's
 * reconnect reasons (`web/src/hooks/useSSE.ts`): each maps to a localized
 * label on the reconnecting banner (`ReconnectingBanner.tsx`).
 */
enum class DisconnectReason {
    /** No frame of any kind for 90 s while foregrounded (staleness watchdog). */
    HeartbeatTimeout,

    /** A background→foreground resume found a stale connection (45 s rule). */
    VisibilityRecovery,

    /** The handshake did not arrive within the 10 s connect deadline. */
    ConnectTimeout,

    /** The transport reported a failure — HTTP status rides in [ConnectionFailure.httpCode]. */
    TransportError,

    /** The stream ended without a failure (clean server EOF / socket close). */
    Closed,

    /**
     * The hub rejected the token (401) and the forced re-exchange that the
     * recovery demanded came back empty — [SseTokenProvider.freshToken] with
     * `forceRefresh = true` returned null. No attempt reached the wire, so this
     * is not a transport outcome: it is the sign-in itself failing, and it is
     * surfaced on its own (web `useAuth`'s `connectionError` after
     * `handleSseClosed`, whose banner is `reconnecting.authRefreshFailed`).
     */
    AuthRefreshFailure,
}

/** The failure behind an outage: attributed reason + optional HTTP status. */
data class ConnectionFailure(
    val reason: DisconnectReason,
    val httpCode: Int? = null,
)

/** Transport state is separate from the ordered, cursor-bearing message stream. */
data class ConnectionState(
    val phase: Phase = Phase.Idle,
    /**
     * When the current outage started, on **the engine's own clock** — `SystemClock.elapsedRealtime()`
     * (boot uptime, which counts through deep sleep), the one [SseEngine] is built with.
     *
     * This is an **identity, not an instant**: it names *which* outage this is, and no code subtracts it.
     * The two notice flows ([reconnectNotice], [reconnectOutageNotice]) use it only to tell "still the
     * same outage" from "a new one" and they measure the visible grace with a [delay] of their own, so
     * there is no arithmetic left for a caller on another clock to get wrong. Anything else that wants
     * an age must take a reading on its own clock at the moment it learns an outage began
     * (`SessionListViewModel.outageStartedHereMs` does exactly that) — an epoch, a wall clock or a
     * second monotonic source subtracted from this one is not a duration at all: the grace comes out
     * decades old (so a fallback asks at once) or decades long (so a `delay` never returns) — the one
     * bug this field's name exists to prevent, and the reason no reader is handed a clock to subtract
     * with (2026-12-12 audit, B/C).
     */
    val outageStartedAtUptimeMs: Long? = null,
    /**
     * The failure behind the current/last outage, for banner labeling.
     * Cleared on the next successful handshake; retained (invisible) while
     * [phase] is [Phase.Suspended].
     */
    val lastFailure: ConnectionFailure? = null,
) {
    enum class Phase { Idle, Connecting, Connected, Backoff, Suspended }
}

/** Route identity excludes metering/validation: a LAN hub need not reach the internet. */
data class NetworkRoute(
    val networkId: Long?,
    val interfaceName: String? = null,
    val routes: Set<String> = emptySet(),
    val addresses: Set<String> = emptySet(),
)

/**
 * True once the current outage has outlived the [ReconnectPolicy.RECONNECTING_BANNER_DELAY_MS]
 * visible grace, false while the pipe is connected/idle or hidden ([ConnectionState.Phase.Suspended]).
 *
 * **No clock is accepted, on purpose** (2026-12-12 audit, B). The whole job of this flow used to be
 * "subtract your clock's reading from the stamp the engine wrote", which made the signature an
 * invitation: a caller on the hub epoch or a wall clock got two origins subtracted instead of a
 * duration — a grace decades past (banner at once) or decades long (a [delay] that never returns).
 * The grace is now a [delay] of its own, measured from the moment this flow records an outage it has
 * not seen before: no arithmetic, no domain to get wrong, nothing for a caller to pass. The
 * consequence is the one `SessionListViewModel.delayedConnectionStatus` already states for its own
 * twin — a collector that starts mid-outage begins the grace then, which can only show a banner
 * later than the outage did, never sooner, and a retry storm during the same outage never restarts
 * it ([ConnectionState.outageStartedAtUptimeMs] is used as that outage's identity and nothing else).
 */
fun Flow<ConnectionState>.reconnectNotice(): Flow<Boolean> = outageAfterGrace(hidden = false) { true }

/**
 * A reconnecting outage that has outlived the [reconnectNotice] grace.
 * Visibility is independent of the optional failure reason: [failure] is null
 * when no transport attempt attributed a reason yet — e.g. a stale JWT whose
 * refresh keeps failing publishes [ConnectionState.Phase.Backoff] cycles
 * without a transport attempt ever running — and the outage still shows.
 */
data class OutageNotice(val failure: ConnectionFailure?)

/**
 * The [reconnectNotice] grace applied to outage visibility: null until the
 * outage has spanned the 2 s visible grace (or once recovered), then an
 * [OutageNotice] wrapping the current [ConnectionState.lastFailure] so a
 * banner can label the reason when one is known. A suspended (backgrounded)
 * pipe is always hidden — its banner host is invisible, and returning to the
 * foreground starts the grace fresh from wake so a held stream ended by the
 * hub while hidden never flashes the banner on wake.
 *
 * Same rule as [reconnectNotice]: it takes **no clock**. The grace is a [delay] from the first state
 * that reports this outage; a reason attributed while the grace runs (a retry that comes back with a
 * 502) is the one the notice carries when it goes visible.
 */
fun Flow<ConnectionState>.reconnectOutageNotice(): Flow<OutageNotice?> =
    outageAfterGrace<OutageNotice?>(hidden = null) { OutageNotice(it.lastFailure) }

/**
 * The shared body of both notices: [hidden] while there is nothing to show, then — once the current
 * outage has lasted [ReconnectPolicy.RECONNECTING_BANNER_DELAY_MS] — the value [visible] derives from
 * whatever the pipe knows at that moment.
 *
 * The grace is timed by a [delay] started once per outage identity
 * ([ConnectionState.outageStartedAtUptimeMs]), *not* by subtracting that stamp from a reading: the
 * stamp lives on the engine's clock and is nobody's arithmetic operand, which is exactly why neither
 * public notice is handed a clock (audit, B). Timer state is atomic because the collector and the
 * timer coroutine are not the same coroutine on a multi-threaded dispatcher.
 */
@OptIn(ExperimentalCoroutinesApi::class)
private fun <T> Flow<ConnectionState>.outageAfterGrace(
    hidden: T,
    visible: (ConnectionState) -> T,
): Flow<T> = channelFlow {
    val latest = AtomicReference<ConnectionState?>(null)
    val revealed = AtomicBoolean(false)
    var watched: Long? = null
    var timer: Job? = null
    try {
        collect { state ->
            latest.set(state)
            val start = state.outageStartedAtUptimeMs
            if (start == null || state.phase == ConnectionState.Phase.Suspended) {
                timer?.cancel()
                timer = null
                watched = null
                revealed.set(false)
                send(hidden)
                return@collect
            }
            if (start == watched) {
                // The same outage: its grace keeps running (a Connecting → Backoff
                // cycle must not restart it), and once revealed, a new attribution
                // rides along.
                if (revealed.get()) send(visible(state))
                return@collect
            }
            watched = start
            revealed.set(false)
            timer?.cancel()
            send(hidden)
            timer = launch {
                delay(ReconnectPolicy.RECONNECTING_BANNER_DELAY_MS)
                revealed.set(true)
                send(visible(latest.get() ?: state))
            }
        }
    } finally {
        timer?.cancel()
    }
}.distinctUntilChanged()
