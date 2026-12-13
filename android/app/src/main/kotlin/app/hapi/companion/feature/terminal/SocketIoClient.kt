package app.hapi.companion.feature.terminal

import app.hapi.data.net.Ipv4PreferredDns
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * Events surfaced by [SocketIoClient], in callback order. All callbacks run on
 * the client's reader coroutine (single sequential context), so a listener can
 * reason about ordering without its own locking.
 */
interface SocketIoListener {
    /** engine.io handshake completed (not yet namespace-connected). */
    fun onEngineOpen() {}

    /** The namespace CONNECT handshake succeeded (socket.io "connect"). */
    fun onNamespaceConnected(namespace: String) {}

    /** Namespace handshake rejected — [message] comes from the hub middleware. */
    fun onNamespaceConnectError(namespace: String, message: String) {}

    /** A socket.io event arrived on [namespace]. */
    fun onEvent(namespace: String, event: String, args: JsonObject?) {}

    /** Transport dropped after having been open; [reason] is diagnostic text. */
    fun onDisconnected(reason: String) {}
}

/**
 * Minimal socket.io v5 client over engine.io v4, WebSocket-only direct
 * connect (no HTTP long-polling / upgrade dance), built on the OkHttp client
 * already shipped by :core:data — zero new dependencies. It speaks exactly
 * what the hub's `@socket.io/bun-engine` (engine.io protocol 4, `EIO=4`) +
 * socket.io 4.8 server speaks, and nothing more:
 *
 * - URL `{base}/socket.io/?EIO=4&transport=websocket`; the first WebSocket
 *   upgrade carries no `sid` — the server's `0{json}` OPEN packet supplies it.
 * - engine.io packets: `0` open (sid/pingInterval/pingTimeout), `1` close,
 *   `2` ping → answered with `3` pong, `4` message envelope.
 * - socket.io packets inside `4`: `40<ns>,{auth}` CONNECT (client→server,
 *   carrying the JWT in `auth.token` the `/terminal` middleware verifies),
 *   `40<ns>` CONNECT ack (server→client), `44<ns>,{message}` CONNECT_ERROR,
 *   `42<ns>,["event",payload]` EVENT both ways. All terminal traffic is
 *   fire-and-forget — no ACKs (`41`/`45`) exist on this namespace.
 *
 * Reconnect policy: any transport loss (socket closed, IO failure, watchdog
 * timeout without server pings) retries forever with capped exponential
 * backoff; every attempt re-invokes [tokenProvider] so an expired JWT
 * self-heals. Namespace CONNECT_ERROR counts against [maxAuthRetries] because
 * auth rejection is deterministic per token: after that many attempts the
 * client stops and reports [SocketIoListener.onDisconnected], letting the UI
 * own the retry. This mirrors the web hook's behavior (error state + explicit
 * retry) rather than the JS client's silent infinite auth retry loop.
 *
 * Thread model: OkHttp callbacks are funneled through an unbounded channel to
 * the reader coroutine; [connect]/[disconnect]/[emit] are safe from any thread.
 */
class SocketIoClient(
    private val baseUrlProvider: () -> String,
    private val namespace: String,
    private val tokenProvider: suspend () -> String?,
    private val listener: SocketIoListener,
    private val scope: CoroutineScope,
    private val httpClient: OkHttpClient = sharedHttpClient,
    private val backoffFirstMs: Long = 1_000,
    private val backoffMaxMs: Long = 5_000,
    private val maxAuthRetries: Int = 3,
    private val handshakeTimeoutMs: Long = DEFAULT_HANDSHAKE_TIMEOUT_MS,
) {
    constructor(
        baseUrl: String,
        namespace: String,
        tokenProvider: suspend () -> String?,
        listener: SocketIoListener,
        scope: CoroutineScope,
        httpClient: OkHttpClient = sharedHttpClient,
        backoffFirstMs: Long = 1_000,
        backoffMaxMs: Long = 5_000,
        maxAuthRetries: Int = 3,
        handshakeTimeoutMs: Long = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    ) : this(
        baseUrlProvider = { baseUrl },
        namespace = namespace,
        tokenProvider = tokenProvider,
        listener = listener,
        scope = scope,
        httpClient = httpClient,
        backoffFirstMs = backoffFirstMs,
        backoffMaxMs = backoffMaxMs,
        maxAuthRetries = maxAuthRetries,
        handshakeTimeoutMs = handshakeTimeoutMs,
    )
    private val json = Json { ignoreUnknownKeys = true }

    private sealed interface WireEvent {
        val socket: WebSocket
        data class Opened(override val socket: WebSocket) : WireEvent
        data class Text(override val socket: WebSocket, val frame: String) : WireEvent
        data class Closed(override val socket: WebSocket, val code: Int, val reason: String) : WireEvent
        data class Failure(override val socket: WebSocket, val throwable: Throwable) : WireEvent
    }

    private val wire = Channel<WireEvent>(Channel.UNLIMITED)
    private var readerJob: Job? = null
    private var attemptJob: Job? = null
    private var watchdogJob: Job? = null
    private var handshakeTimeoutJob: Job? = null
    @Volatile private var currentSocket: WebSocket? = null

    private val started = AtomicBoolean(false)
    private val closedByUser = AtomicBoolean(false)
    private val givenUp = AtomicBoolean(false)
    private val everOpened = AtomicBoolean(false)
    private val transportLostHandled = AtomicBoolean(false)
    @Volatile private var namespaceConnected = false
    @Volatile private var webSocketOpen = false
    @Volatile private var foreground = true
    @Volatile private var networkAvailable = true
    private var reconnectAttempt = 0
    private var authFailures = 0

    @Volatile private var lastActivityMs: Long = 0
    @Volatile private var pingWindowMs: Long = DEFAULT_PING_INTERVAL_MS + DEFAULT_PING_TIMEOUT_MS

    /** Starts connecting (idempotent: a running client ignores this). */
    @Synchronized
    fun connect() {
        started.set(true)
        closedByUser.set(false)
        givenUp.set(false)
        transportLostHandled.set(false)
        authFailures = 0
        reconnectAttempt = 0
        if (readerJob?.isActive == true && (attemptJob?.isActive == true || currentSocket != null)) return
        startReaderIfNeeded()
        if (foreground && networkAvailable) {
            scheduleAttempt(0)
        }
    }

    /** Stops the client for good: closes the socket and stops all retries. */
    @Synchronized
    fun disconnect() {
        started.set(false)
        closedByUser.set(true)
        attemptJob?.cancel()
        attemptJob = null
        watchdogJob?.cancel()
        watchdogJob = null
        handshakeTimeoutJob?.cancel()
        handshakeTimeoutJob = null
        readerJob?.cancel()
        readerJob = null
        val closing = currentSocket
        currentSocket = null
        closing?.close(NORMAL_CLOSE_CODE, "client disconnect")
        namespaceConnected = false
        webSocketOpen = false
    }

    /**
     * Lifecycle foreground/background awareness: pauses tight-loop reconnects
     * while backgrounded and wakes immediately on returning to foreground.
     */
    @Synchronized
    fun setLifecycleForeground(isForeground: Boolean) {
        if (foreground == isForeground) return
        foreground = isForeground
        if (!isForeground) {
            // Pause pending reconnect timers while in background.
            attemptJob?.cancel()
            attemptJob = null
        } else if (started.get() && !closedByUser.get() && !givenUp.get() && networkAvailable && !namespaceConnected) {
            reconnectAttempt = 0
            startReaderIfNeeded()
            if (currentSocket == null) {
                scheduleAttempt(0)
            }
        }
    }

    /**
     * Network availability / route change awareness: pauses retries while
     * offline, wakes immediately on network recovery, and tears down stale
     * sockets on a route switch so reconnect starts on the new interface.
     */
    @Synchronized
    fun onNetworkChanged(available: Boolean, routeChanged: Boolean = false) {
        val wasAvailable = networkAvailable
        networkAvailable = available
        if (!available) {
            attemptJob?.cancel()
            attemptJob = null
            return
        }
        if (!started.get() || closedByUser.get() || givenUp.get() || !foreground) return
        if (routeChanged && currentSocket != null) {
            val stale = currentSocket
            currentSocket = null
            watchdogJob?.cancel()
            watchdogJob = null
            handshakeTimeoutJob?.cancel()
            handshakeTimeoutJob = null
            val wasOpen = webSocketOpen || namespaceConnected
            webSocketOpen = false
            namespaceConnected = false
            stale?.cancel()
            if (everOpened.get() && wasOpen) {
                listener.onDisconnected("network changed")
            }
            reconnectAttempt = 0
            startReaderIfNeeded()
            scheduleAttempt(0)
            return
        }
        if ((!wasAvailable || !namespaceConnected) && currentSocket == null) {
            reconnectAttempt = 0
            startReaderIfNeeded()
            scheduleAttempt(0)
        }
    }

    /** Reconnects to the latest [baseUrlProvider] after a multi-URL failover switch. */
    fun onEndpointChanged() {
        onNetworkChanged(available = networkAvailable, routeChanged = true)
    }

    /**
     * Fire-and-forget emit: dropped (not queued) while the namespace is not
     * connected — matching the web client's `if (!socket.connected) return`
     * semantics for terminal writes.
     */
    fun emit(event: String, payload: JsonObject? = null) {
        if (!namespaceConnected) return
        val frame = SocketIoFrames.encodeEvent(namespace, event, payload)
        currentSocket?.send(frame)
    }

    /** True while the namespace CONNECT handshake is complete (emit gate). */
    val isNamespaceConnected: Boolean
        get() = namespaceConnected

    // ------------------------------------------------------------ attempts --

    @Synchronized
    private fun scheduleAttempt(delayMs: Long) {
        if (closedByUser.get() || givenUp.get() || !foreground || !networkAvailable) return
        attemptJob?.cancel()
        attemptJob = scope.launch {
            if (delayMs > 0) delay(delayMs)
            openSocket()
        }
    }

    private suspend fun openSocket() {
        val token = runCatching { tokenProvider() }.getOrNull()
        val nextSocket = synchronized(this) {
            if (closedByUser.get() || givenUp.get() || !foreground || !networkAvailable) return
            val previous = currentSocket
            currentSocket = null
            previous?.cancel()
            // Reset per-attempt loss guard BEFORE opening so consecutive
            // pre-onOpen failures never permanently kill the reconnect loop.
            transportLostHandled.set(false)
            webSocketOpen = false
            namespaceConnected = false
            pendingAuthToken = token
            val created = httpClient.newWebSocket(
                Request.Builder().url(SocketIoFrames.websocketUrl(baseUrlProvider())).build(),
                wireListener,
            )
            currentSocket = created
            created
        }
        startHandshakeTimeout(nextSocket)
    }

    @Volatile private var pendingAuthToken: String? = null

    private val wireListener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            wire.trySend(WireEvent.Opened(webSocket))
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            wire.trySend(WireEvent.Text(webSocket, text))
        }

        /**
         * Server-initiated close: OkHttp hands us the close frame and waits
         * for the app to complete the handshake — without [WebSocket.close]
         * here, [onClosed] would only arrive after the linger timeout.
         */
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(NORMAL_CLOSE_CODE, null)
            wire.trySend(WireEvent.Closed(webSocket, code, reason))
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            wire.trySend(WireEvent.Closed(webSocket, code, reason))
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            wire.trySend(WireEvent.Failure(webSocket, t))
        }
    }

    private fun startReaderIfNeeded() {
        if (readerJob?.isActive == true) return
        readerJob = scope.launch {
            for (event in wire) {
                runCatching { handleWireEvent(event) }
            }
        }
    }

    // ----------------------------------------------------------- protocol --

    private fun isCurrentSocket(socket: WebSocket): Boolean = synchronized(this) {
        socket === currentSocket
    }

    private fun handleWireEvent(event: WireEvent) {
        // Ignore stale callbacks from superseded sockets so a late failure/close
        // from an old attempt can never tear down or mutate a newer connection.
        if (!isCurrentSocket(event.socket)) return
        when (event) {
            is WireEvent.Opened -> {
                if (closedByUser.get() || givenUp.get()) return
                everOpened.set(true)
                webSocketOpen = true
                lastActivityMs = nowMs()
                listener.onEngineOpen()
                val token = pendingAuthToken
                event.socket.send(SocketIoFrames.encodeConnect(namespace, token))
            }
            is WireEvent.Text -> {
                lastActivityMs = nowMs()
                handleEnginePacket(event.socket, event.frame)
            }
            is WireEvent.Closed -> handleTransportLost(event.socket, "closed (${event.code} ${event.reason})")
            is WireEvent.Failure -> handleTransportLost(event.socket, "error (${event.throwable.message ?: "io"})")
        }
    }

    private fun handleEnginePacket(socket: WebSocket, frame: String) {
        when (frame.firstOrNull()) {
            '0' -> handleOpenPacket(socket, frame)
            '1' -> handleTransportLost(socket, "server closed")
            '2' -> socket.send(SocketIoFrames.PONG)
            '4' -> handleSocketIoPacket(socket, frame.substring(1))
            else -> Unit // Unknown engine packet type: ignore.
        }
    }

    private fun handleOpenPacket(socket: WebSocket, frame: String) {
        val payload = runCatching { json.parseToJsonElement(frame.substring(1)).jsonObject }.getOrNull() ?: return
        val interval = payload["pingInterval"]?.jsonPrimitive?.content?.toLongOrNull()
        val timeout = payload["pingTimeout"]?.jsonPrimitive?.content?.toLongOrNull()
        pingWindowMs = ((interval ?: DEFAULT_PING_INTERVAL_MS) + (timeout ?: DEFAULT_PING_TIMEOUT_MS))
            .coerceAtLeast(MIN_PING_WINDOW_MS)
        startWatchdog(socket)
    }

    private fun startHandshakeTimeout(socket: WebSocket) {
        handshakeTimeoutJob?.cancel()
        handshakeTimeoutJob = scope.launch {
            delay(handshakeTimeoutMs)
            val timedOut = synchronized(this@SocketIoClient) {
                socket === currentSocket && !namespaceConnected && !closedByUser.get() && !givenUp.get()
            }
            if (timedOut) {
                socket.cancel()
                wire.trySend(WireEvent.Failure(socket, IOException("handshake timeout")))
            }
        }
    }

    private fun startWatchdog(socket: WebSocket) {
        watchdogJob?.cancel()
        watchdogJob = scope.launch {
            while (true) {
                delay(pingWindowMs)
                val idle = nowMs() - lastActivityMs
                if (idle > pingWindowMs) {
                    // Server stopped pinging: hard-cancel the TCP socket (not
                    // close(), which blocks waiting for a Close frame on a
                    // half-open connection) and trigger reconnect immediately.
                    if (isCurrentSocket(socket)) {
                        socket.cancel()
                        wire.trySend(WireEvent.Failure(socket, IOException("ping timeout")))
                    }
                    return@launch
                }
            }
        }
    }

    /**
     * socket.io packet with the engine.io `4` envelope already stripped: the
     * first char is the packet type (0 CONNECT, 2 EVENT, 4 CONNECT_ERROR),
     * followed by the namespace, then an optional `,payload`.
     */
    private fun handleSocketIoPacket(socket: WebSocket, sio: String) {
        val type = sio.firstOrNull() ?: return
        val rest = sio.substring(1)
        when (type) {
            '0' -> {
                // CONNECT ack for our namespace.
                val nsPart = if (rest.startsWith(namespace)) rest.substring(namespace.length) else rest
                if (nsPart.isEmpty() || nsPart.startsWith(",")) {
                    handshakeTimeoutJob?.cancel()
                    handshakeTimeoutJob = null
                    namespaceConnected = true
                    reconnectAttempt = 0
                    listener.onNamespaceConnected(namespace)
                }
            }
            '4' -> {
                // CONNECT_ERROR: `4` + `4` on the wire, `44<ns>,{message}` total.
                val nsPart = if (rest.startsWith(namespace)) rest.substring(namespace.length) else rest
                val message = if (nsPart.startsWith(",")) {
                    runCatching {
                        json.parseToJsonElement(nsPart.substring(1)).jsonObject["message"]
                            ?.jsonPrimitive?.content
                    }.getOrNull()
                } else {
                    null
                } ?: "Connection error"
                handshakeTimeoutJob?.cancel()
                handshakeTimeoutJob = null
                namespaceConnected = false
                listener.onNamespaceConnectError(namespace, message)
                authFailures++
                if (authFailures > maxAuthRetries) {
                    // Auth rejection is deterministic per token: stop retrying
                    // and leave the retry decision to the UI.
                    givenUp.set(true)
                    stopRetries()
                    watchdogJob?.cancel()
                    socket.close(NORMAL_CLOSE_CODE, "connect_error")
                    listener.onDisconnected("connect_error: $message")
                } else {
                    // Retry with a freshly provided token (transport-close
                    // path below picks up the backoff scheduling).
                    socket.close(NORMAL_CLOSE_CODE, "connect_error")
                }
            }
            '2' -> {
                // EVENT: `2` + `<ns>,["event",payload]`.
                if (!rest.startsWith(namespace)) return
                val argsJson = rest.substring(namespace.length)
                if (!argsJson.startsWith(",")) return
                val array = runCatching { json.parseToJsonElement(argsJson.substring(1)).jsonArray }.getOrNull() ?: return
                val event = array.firstOrNull()?.jsonPrimitive?.content ?: return
                val args = array.getOrNull(1) as? JsonObject
                listener.onEvent(namespace, event, args)
            }
            else -> Unit // ACKs and other packet types never occur on this namespace.
        }
    }

    private fun handleTransportLost(socket: WebSocket, reason: String) {
        if (closedByUser.get() || givenUp.get()) return
        if (!isCurrentSocket(socket)) return
        // onClosing and the completed-close onClosed can both fire for one
        // loss; only the first schedules the reconnect.
        if (!transportLostHandled.compareAndSet(false, true)) return
        val wasOpen = webSocketOpen || namespaceConnected
        synchronized(this) {
            if (currentSocket === socket) {
                currentSocket = null
            }
            webSocketOpen = false
            namespaceConnected = false
            watchdogJob?.cancel()
            watchdogJob = null
            handshakeTimeoutJob?.cancel()
            handshakeTimeoutJob = null
        }
        if (everOpened.get() && wasOpen) listener.onDisconnected(reason)
        if (!foreground || !networkAvailable) return
        val backoff = (backoffFirstMs shl reconnectAttempt.coerceAtMost(10)).coerceAtMost(backoffMaxMs)
        reconnectAttempt++
        scheduleAttempt(backoff)
    }

    @Synchronized
    private fun stopRetries() {
        attemptJob?.cancel()
        attemptJob = null
    }

    /** Injectable for tests; wall clock is right for watchdog math. */
    internal var nowMs: () -> Long = { System.currentTimeMillis() }

    companion object {
        private const val NORMAL_CLOSE_CODE = 1000
        private const val DEFAULT_PING_INTERVAL_MS = 25_000L
        private const val DEFAULT_PING_TIMEOUT_MS = 20_000L
        private const val MIN_PING_WINDOW_MS = 1_000L
        const val DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000L

        /**
         * Shared fallback WebSocket client: reused across reconnects and
         * gateways so thread pools and connection pools are never leaked.
         * Read timeouts must not apply to a WebSocket; only the connect phase.
         */
        val sharedHttpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .dns(Ipv4PreferredDns.INSTANCE)
                .connectTimeout(15, TimeUnit.SECONDS)
                .pingInterval(0, TimeUnit.MILLISECONDS)
                .build()
        }
    }
}

/**
 * engine.io v4 / socket.io v5 wire codec. Kept as pure functions so the frame
 * layer is unit-testable without any socket (the client tests below add
 * MockWebServer coverage for the real round-trip).
 */
internal object SocketIoFrames {
    const val PONG = "3"

    /** `https?://host[:port]` → `wss?://host[:port]/socket.io/?EIO=4&transport=websocket`. */
    fun websocketUrl(baseUrl: String): String {
        val trimmed = baseUrl.trimEnd('/')
        val wsScheme = when {
            trimmed.startsWith("https://", ignoreCase = true) -> "wss://" + trimmed.substring("https://".length)
            trimmed.startsWith("http://", ignoreCase = true) -> "ws://" + trimmed.substring("http://".length)
            trimmed.startsWith("wss://", ignoreCase = true) -> trimmed
            trimmed.startsWith("ws://", ignoreCase = true) -> trimmed
            else -> "wss://$trimmed"
        }
        return "$wsScheme/socket.io/?EIO=4&transport=websocket"
    }

    /** socket.io CONNECT: `40<ns>,{"token":…}` (no auth object without a token). */
    fun encodeConnect(namespace: String, token: String?): String {
        val ns = if (namespace.isEmpty()) "" else namespace
        if (token == null) return "40$ns"
        val auth = buildJsonObject { put("token", token) }.toString()
        return "40$ns,$auth"
    }

    /** socket.io EVENT: `42<ns>,["<event>"{,<payload>}]`. */
    fun encodeEvent(namespace: String, event: String, payload: JsonObject?): String {
        val args = if (payload == null) "\"$event\"" else "\"$event\",$payload"
        return "42$namespace,[$args]"
    }

    /** server CONNECT ack: `40` or `40<ns>[,…]`. */
    fun decodeConnectAck(namespace: String): String = if (namespace.isEmpty()) "40" else "40$namespace"

    /** server CONNECT_ERROR: `44<ns>,{"message":…}`. */
    fun encodeConnectError(namespace: String, message: String): String {
        val payload = buildJsonObject { put("message", message) }.toString()
        val ns = if (namespace.isEmpty()) "" else namespace
        return "44$ns,$payload"
    }

    /** server EVENT frame helper for tests. */
    fun encodeServerEvent(namespace: String, event: String, payload: JsonObject?): String =
        encodeEvent(namespace, event, payload)

    /** engine.io OPEN packet with the handshake fields the client reads. */
    fun encodeOpen(sid: String = "test-sid", pingIntervalMs: Long = 25_000, pingTimeoutMs: Long = 20_000): String {
        val payload = buildJsonObject {
            put("sid", sid)
            put("upgrades", kotlinx.serialization.json.JsonArray(emptyList()))
            put("pingInterval", pingIntervalMs)
            put("pingTimeout", pingTimeoutMs)
            put("maxPayload", 1_000_000)
        }
        return "0$payload"
    }
}
