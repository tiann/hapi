package app.hapi.companion.feature.terminal

import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.test.fail
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.WebSocket
import okhttp3.Response

/**
 * Frame-layer tests for the minimal socket.io v5 client: pure codec cases
 * plus real WebSocket round-trips against MockWebServer (same style as the
 * :core:data SSE transport tests — real IO inside runBlocking/withTimeout).
 */
class SocketIoClientTest {

    private lateinit var server: MockWebServer
    private lateinit var scope: CoroutineScope

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    }

    @AfterTest
    fun tearDown() {
        scope.cancel()
        runCatching { server.shutdown() }
    }

    // --------------------------------------------------------------- codec --

    @Test
    fun `websocket url builds engine io v4 websocket-only request`() {
        assertEquals(
            "wss://hub.example.com/socket.io/?EIO=4&transport=websocket",
            SocketIoFrames.websocketUrl("https://hub.example.com"),
        )
        assertEquals(
            "ws://127.0.0.1:3000/socket.io/?EIO=4&transport=websocket",
            SocketIoFrames.websocketUrl("http://127.0.0.1:3000/"),
        )
        assertEquals(
            "wss://hub.example.com/socket.io/?EIO=4&transport=websocket",
            SocketIoFrames.websocketUrl("hub.example.com"),
        )
        // A path in the base is preserved, like the JS client would join it.
        assertEquals(
            "wss://hub.example.com/legacy/prefix/socket.io/?EIO=4&transport=websocket",
            SocketIoFrames.websocketUrl("https://hub.example.com/legacy/prefix"),
        )
    }

    @Test
    fun `connect frame carries namespace and token auth`() {
        assertEquals(
            "40/terminal,{\"token\":\"jwt\"}",
            SocketIoFrames.encodeConnect("/terminal", "jwt"),
        )
        assertEquals("40/terminal", SocketIoFrames.encodeConnect("/terminal", null))
        assertEquals("40", SocketIoFrames.encodeConnect("", null))
    }

    @Test
    fun `event frames encode with and without payload`() {
        val payload = buildJsonObject { put("terminalId", "t-1") }
        assertEquals(
            "42/terminal,[\"terminal:write\",{\"terminalId\":\"t-1\"}]",
            SocketIoFrames.encodeEvent("/terminal", "terminal:write", payload),
        )
        assertEquals(
            "42/terminal,[\"terminal:close\"]",
            SocketIoFrames.encodeEvent("/terminal", "terminal:close", null),
        )
    }

    @Test
    fun `open frame parses as engine packet`() {
        assertTrue(SocketIoFrames.encodeOpen().startsWith("0{"))
    }

    // ---------------------------------------------------------- round-trip --

    /** Server-side socket recording everything the client sends. */
    private class ServerSocket : okhttp3.WebSocketListener() {
        val sentToClient = ConcurrentLinkedQueue<String>()
        val received = ConcurrentLinkedQueue<String>()
        val sockets = ConcurrentLinkedQueue<WebSocket>()
        /** Sockets on which the client started the close handshake. */
        val closing = ConcurrentLinkedQueue<WebSocket>()

        override fun onOpen(webSocket: WebSocket, response: Response) {
            sockets.add(webSocket)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            received.add(text)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            closing.add(webSocket)
        }
    }

    /** Listener recording callbacks in arrival order. */
    private class RecordingListener : SocketIoListener {
        val events = ConcurrentLinkedQueue<String>()
        override fun onEngineOpen() {
            events.add("engine-open")
        }

        override fun onNamespaceConnected(namespace: String) {
            events.add("connected:$namespace")
        }

        override fun onNamespaceConnectError(namespace: String, message: String) {
            events.add("connect-error:$message")
        }

        override fun onEvent(namespace: String, event: String, args: kotlinx.serialization.json.JsonObject?) {
            events.add("event:$event:${args?.get("terminalId")}")
        }

        override fun onConnectAttemptFailed(reason: String) {
            events.add("connect-failed")
        }

        override fun onDisconnected(reason: String) {
            events.add("disconnected")
        }
    }

    private suspend fun awaitUntil(label: String = "", timeoutMs: Long = 5_000, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return
            delay(20)
        }
        fail("[$label] condition not met within ${timeoutMs}ms")
    }

    private fun upgrade(socket: ServerSocket): MockResponse =
        MockResponse().withWebSocketUpgrade(socket)

    @Test
    fun `handshake connects namespace and echoes events both ways`() {
        val serverSocket = ServerSocket()
        server.enqueue(upgrade(serverSocket))
        server.enqueue(upgrade(ServerSocket())) // (unused; keeps queue non-empty on shutdown)

        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { "jwt-1" },
            listener = listener,
            scope = scope,
        )

        runBlocking {
            withTimeout(10_000) {
                val job = launch { client.connect() }
                awaitUntil("serverSocket sockets isNotEmpty") { serverSocket.sockets.isNotEmpty() }
                // Server: engine OPEN, then the namespace CONNECT ack.
                serverSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("serverSocket received any it startsWith ") { serverSocket.received.any { it.startsWith("40") } }
                serverSocket.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("listener events contains connected termi") { listener.events.contains("connected:/terminal") }

                // Server → client event.
                serverSocket.sockets.first().send(
                    SocketIoFrames.encodeServerEvent(
                        "/terminal",
                        "terminal:output",
                        buildJsonObject { put("terminalId", "term-1") },
                    ),
                )
                awaitUntil("listener events contains event terminal ") { listener.events.contains("event:terminal:output:\"term-1\"") }

                // Client → server event.
                client.emit("terminal:write", buildJsonObject { put("terminalId", "term-1"); put("data", "ls\n") })
                awaitUntil("serverSocket received any it startsWith ") { serverSocket.received.any { it.startsWith("42/terminal") && it.contains("terminal:write") } }
                client.disconnect()
                job.cancel()
            }
        }

        // The handshake request carried the engine.io v4 websocket transport.
        val request = server.takeRequest()
        assertTrue(request.path!!.contains("EIO=4"))
        assertTrue(request.path!!.contains("transport=websocket"))
        assertTrue(request.path!!.startsWith("/socket.io/"))
    }

    @Test
    fun `server pings are answered with pongs`() {
        val serverSocket = ServerSocket()
        server.enqueue(upgrade(serverSocket))
        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { "jwt" },
            listener = listener,
            scope = scope,
        )
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("serverSocket sockets isNotEmpty") { serverSocket.sockets.isNotEmpty() }
                serverSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("serverSocket received any it startsWith ") { serverSocket.received.any { it.startsWith("40") } }
                serverSocket.sockets.first().send("2")
                awaitUntil("serverSocket received contains 3") { serverSocket.received.contains("3") }
                client.disconnect()
            }
        }
    }

    @Test
    fun `connect error with no retries gives up and reports the reason`() {
        val serverSocket = ServerSocket()
        server.enqueue(upgrade(serverSocket))
        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { "expired-token" },
            listener = listener,
            scope = scope,
            maxAuthRetries = 0,
        )
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("serverSocket sockets isNotEmpty") { serverSocket.sockets.isNotEmpty() }
                serverSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("serverSocket received any it startsWith ") { serverSocket.received.any { it.startsWith("40") } }
                serverSocket.sockets.first().send(
                    SocketIoFrames.encodeConnectError("/terminal", "Invalid token"),
                )
                awaitUntil("listener events contains connect error I") { listener.events.contains("connect-error:Invalid token") }
                awaitUntil("listener events contains disconnected") { listener.events.contains("disconnected") }
                client.disconnect()
            }
        }
        // Gave up: exactly one handshake request, no reconnect.
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `transport close triggers reconnect with a fresh token`() {
        val firstSocket = ServerSocket()
        val secondSocket = ServerSocket()
        server.enqueue(upgrade(firstSocket))
        server.enqueue(upgrade(secondSocket))
        var tokenFetches = 0
        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { tokenFetches++; "jwt-$tokenFetches" },
            listener = listener,
            scope = scope,
            backoffFirstMs = 50,
            backoffMaxMs = 50,
        )
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("firstSocket sockets isNotEmpty") { firstSocket.sockets.isNotEmpty() }
                firstSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("firstSocket received any it startsWith 4") { firstSocket.received.any { it.startsWith("40") } }
                firstSocket.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("listener events contains connected termi") { listener.events.contains("connected:/terminal") }

                // Server drops the transport.
                firstSocket.sockets.first().close(1001, "server going away")
                awaitUntil("listener events contains disconnected") { listener.events.contains("disconnected") }

                // Client reconnects on its own with a re-fetched token.
                awaitUntil("secondSocket sockets isNotEmpty") { secondSocket.sockets.isNotEmpty() }
                secondSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("secondSocket received any it contains jw") { secondSocket.received.any { it.contains("jwt-2") } }
                client.disconnect()
            }
        }
        assertTrue(tokenFetches >= 2, "expected token re-fetch per attempt, got $tokenFetches")
    }

    @Test
    fun `expired token rejection recovers on the next attempt with a fresh token`() {
        val expiredSocket = ServerSocket()
        val freshSocket = ServerSocket()
        server.enqueue(upgrade(expiredSocket))
        server.enqueue(upgrade(freshSocket))
        val listener = RecordingListener()
        // TokenAuthenticator semantics: the provider keeps serving the cached
        // (expired) JWT until a refresh swaps it; the reconnect attempt must
        // carry the fresh one.
        val tokens = ArrayDeque(listOf("expired-jwt", "fresh-jwt"))
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { tokens.removeFirstOrNull() ?: "fresh-jwt" },
            listener = listener,
            scope = scope,
            backoffFirstMs = 50,
            backoffMaxMs = 50,
        )
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                // Attempt 1: the hub rejects the expired JWT.
                awaitUntil("expiredSocket sockets isNotEmpty") { expiredSocket.sockets.isNotEmpty() }
                val expired = expiredSocket.sockets.first()
                expired.send(SocketIoFrames.encodeOpen())
                awaitUntil("expiredSocket received expired jwt connect") {
                    expiredSocket.received.any { it.startsWith("40") && it.contains("expired-jwt") }
                }
                expired.send(SocketIoFrames.encodeConnectError("/terminal", "invalid token"))
                awaitUntil("listener events contains connect error invalid") {
                    listener.events.contains("connect-error:invalid token")
                }

                // Attempt 2 (auto-retry, token re-fetched): fresh JWT accepted.
                awaitUntil("freshSocket sockets isNotEmpty") { freshSocket.sockets.isNotEmpty() }
                val fresh = freshSocket.sockets.first()
                fresh.send(SocketIoFrames.encodeOpen())
                awaitUntil("freshSocket received fresh jwt connect") {
                    freshSocket.received.any { it.startsWith("40") && it.contains("fresh-jwt") }
                }
                fresh.send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("listener events contains connected termi") { listener.events.contains("connected:/terminal") }
                client.disconnect()
            }
        }
    }

    @Test
    fun `failures before the first upgrade are reported while retries continue`() {
        // Regression: failure callbacks were suppressed until a socket had
        // opened, so an unreachable hub left the UI in Connecting with no
        // error and no Retry (web `connect_error` sets the error state).
        server.enqueue(MockResponse().setResponseCode(502))
        val serverSocket = ServerSocket()
        server.enqueue(upgrade(serverSocket))
        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { "jwt" },
            listener = listener,
            scope = scope,
            backoffFirstMs = 50,
            backoffMaxMs = 50,
        )
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("listener reports the failed attempt") { listener.events.contains("connect-failed") }
                assertEquals(listOf("connect-failed"), listener.events.toList())
                // The retry still happens and connects.
                awaitUntil("serverSocket sockets isNotEmpty") { serverSocket.sockets.isNotEmpty() }
                serverSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("serverSocket received any it startsWith ") { serverSocket.received.any { it.startsWith("40") } }
                serverSocket.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("listener events contains connected termi") { listener.events.contains("connected:/terminal") }
                client.disconnect()
            }
        }
    }

    @Test
    fun `transport loss after connecting is reported as a disconnect not an attempt failure`() {
        val firstSocket = ServerSocket()
        server.enqueue(upgrade(firstSocket))
        server.enqueue(upgrade(ServerSocket())) // the automatic retry's upgrade
        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { "jwt" },
            listener = listener,
            scope = scope,
            backoffFirstMs = 50,
            backoffMaxMs = 50,
        )
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("firstSocket sockets isNotEmpty") { firstSocket.sockets.isNotEmpty() }
                firstSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("firstSocket received any it startsWith 4") { firstSocket.received.any { it.startsWith("40") } }
                firstSocket.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("listener events contains connected termi") { listener.events.contains("connected:/terminal") }
                firstSocket.sockets.first().close(1001, "server going away")
                awaitUntil("listener events contains disconnected") { listener.events.contains("disconnected") }
                assertFalse(listener.events.contains("connect-failed"))
                client.disconnect()
            }
        }
    }

    @Test
    fun `consecutive connect phase failures keep retrying until a socket upgrades`() {
        // Two plain HTTP failures (no WebSocket upgrade → engine OPEN never
        // fires), then a healthy socket: the retry loop must not stall after
        // the first failed attempt.
        server.enqueue(MockResponse().setResponseCode(502))
        server.enqueue(MockResponse().setResponseCode(503))
        val serverSocket = ServerSocket()
        server.enqueue(upgrade(serverSocket))
        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { "jwt" },
            listener = listener,
            scope = scope,
            backoffFirstMs = 50,
            backoffMaxMs = 50,
        )
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("serverSocket sockets isNotEmpty") { serverSocket.sockets.isNotEmpty() }
                serverSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("serverSocket received any it startsWith ") { serverSocket.received.any { it.startsWith("40") } }
                serverSocket.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("listener events contains connected termi") { listener.events.contains("connected:/terminal") }
                client.disconnect()
            }
        }
        assertTrue(server.requestCount >= 3, "expected retries past both failures, got ${server.requestCount}")
    }

    @Test
    fun `emit while disconnected is dropped silently`() {
        val serverSocket = ServerSocket()
        server.enqueue(upgrade(serverSocket))
        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { "jwt" },
            listener = listener,
            scope = scope,
        )
        runBlocking {
            withTimeout(10_000) {
                // Not connected yet: the emit must be a no-op (no throw).
                client.emit("terminal:write", buildJsonObject { put("data", "x") })
                client.connect()
                awaitUntil("serverSocket sockets isNotEmpty") { serverSocket.sockets.isNotEmpty() }
                serverSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("serverSocket received any it startsWith ") { serverSocket.received.any { it.startsWith("40") } }
                serverSocket.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("listener events contains connected termi") { listener.events.contains("connected:/terminal") }
                assertTrue(serverSocket.received.none { it.contains("terminal:write") })
                client.disconnect()
            }
        }
    }

    // ------------------------------------------------------ attempt hygiene --

    private fun newClient(listener: RecordingListener, maxAuthRetries: Int = 3) = SocketIoClient(
        baseUrl = server.url("/").toString().removeSuffix("/"),
        namespace = "/terminal",
        tokenProvider = { "jwt" },
        listener = listener,
        scope = scope,
        backoffFirstMs = 50,
        backoffMaxMs = 50,
        maxAuthRetries = maxAuthRetries,
    )

    @Test
    fun `connect during an in-flight handshake does not open a second transport`() {
        // Regression: connect() was idempotent only while the attempt coroutine
        // was still running, and that ends as soon as the socket is created —
        // the engine handshake is asynchronous. A Retry tap while the client's
        // own attempt was still mid-upgrade (the banner shows an earlier
        // failure) opened a second WebSocket, never closed the first, sent
        // CONNECT twice on the new one and reported the namespace twice.
        val first = ServerSocket()
        val second = ServerSocket()
        server.enqueue(upgrade(first).setHeadersDelay(400, TimeUnit.MILLISECONDS))
        server.enqueue(upgrade(second)) // what a second attempt would get
        val listener = RecordingListener()
        val client = newClient(listener)
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("first attempt reached the server") { server.requestCount >= 1 }
                // Retry while the first upgrade is still pending: a no-op. By
                // the time that upgrade completes a second attempt would have
                // reached the server as well.
                client.connect()
                awaitUntil("first socket open") { first.sockets.isNotEmpty() }
                assertEquals(1, server.requestCount, "connect() during a handshake opened a second transport")
                assertTrue(second.sockets.isEmpty(), "a second transport was opened")
                // The one transport completes its handshake — once.
                first.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("connected") { listener.events.contains("connected:/terminal") }
                awaitUntil("CONNECT on the first socket") { first.received.any { it.startsWith("40") } }
                assertEquals(1, listener.events.count { it == "engine-open" }, "a replaced socket's OPEN was reported too")
                assertEquals(1, first.received.count { it.startsWith("40") }, "CONNECT was not sent on the first socket")
                assertEquals(1, listener.events.count { it == "connected:/terminal" })
                client.disconnect()
            }
        }
    }

    @Test
    fun `frames still in flight on a replaced socket are dropped`() {
        // Regression: Opened/Text events carried no socket, so a frame already
        // in flight on a socket the client had replaced (leave → disconnect,
        // return → connect; or the auth-retry supersede) was handled as if it
        // came from the current one: a late CONNECT ack on the old socket
        // reported the namespace connected and its output reached the listener.
        val stale = ServerSocket()
        val fresh = ServerSocket()
        server.enqueue(upgrade(stale))
        server.enqueue(upgrade(fresh))
        val listener = RecordingListener()
        val client = newClient(listener)
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("stale open") { stale.sockets.isNotEmpty() }
                awaitUntil("CONNECT on stale") { stale.received.any { it.startsWith("40") } }
                // Leave and come back on the same client.
                client.disconnect()
                client.connect()
                awaitUntil("fresh open") { fresh.sockets.isNotEmpty() }
                awaitUntil("CONNECT on fresh") { fresh.received.any { it.startsWith("40") } }
                // Late frames on the replaced socket.
                stale.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                stale.sockets.first().send(
                    SocketIoFrames.encodeServerEvent(
                        "/terminal",
                        "terminal:output",
                        buildJsonObject { put("terminalId", "t-stale") },
                    ),
                )
                delay(300)
                assertFalse(listener.events.contains("connected:/terminal"), "a stale CONNECT ack must not connect the namespace")
                assertTrue(listener.events.none { it.startsWith("event:") }, "stale output must not reach the listener")
                // One engine-open per real socket — the stale one's own (before
                // the replacement) and the fresh one's — and nothing third.
                assertEquals(2, listener.events.count { it == "engine-open" })
                // The current socket still completes its handshake normally.
                fresh.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("connected on fresh") { listener.events.contains("connected:/terminal") }
                assertEquals(1, listener.events.count { it == "connected:/terminal" })
                client.disconnect()
            }
        }
    }

    @Test
    fun `a late engine open from a replaced socket is ignored`() {
        // The same replacement while the old socket is still mid-upgrade: OkHttp
        // keeps a close() requested before the upgrade pending and writes it
        // once connected — the client's onOpen still fires for the replaced
        // socket. That OPEN used to send CONNECT on the NEW socket (a second
        // namespace socket on the hub) and to report engine-open twice.
        val stale = ServerSocket()
        val fresh = ServerSocket()
        server.enqueue(upgrade(stale).setHeadersDelay(400, TimeUnit.MILLISECONDS))
        server.enqueue(upgrade(fresh))
        val listener = RecordingListener()
        val client = newClient(listener)
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("first attempt reached the server") { server.requestCount >= 1 }
                client.disconnect() // leave mid-handshake
                client.connect() // and come back
                awaitUntil("fresh open") { fresh.sockets.isNotEmpty() }
                awaitUntil("CONNECT on fresh") { fresh.received.any { it.startsWith("40") } }
                // The slow first upgrade completes on the replaced socket,
                // which then writes the close the client queued for it.
                awaitUntil("stale upgrade completed") { stale.sockets.isNotEmpty() }
                awaitUntil("client closed the stale socket") { stale.closing.isNotEmpty() }
                delay(200)
                assertEquals(1, listener.events.count { it == "engine-open" }, "a replaced socket's OPEN was reported")
                assertEquals(1, fresh.received.count { it.startsWith("40") }, "CONNECT was sent again on the new socket's behalf")
                fresh.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("connected once") { listener.events.contains("connected:/terminal") }
                assertEquals(1, listener.events.count { it == "connected:/terminal" })
                client.disconnect()
            }
        }
    }

    @Test
    fun `connect after an auth give-up starts a fresh handshake`() {
        // Guards the "a socket is live" gate of connect(): a socket the client
        // gave up on is not in flight, so Retry must connect again.
        val rejected = ServerSocket()
        val revived = ServerSocket()
        server.enqueue(upgrade(rejected))
        server.enqueue(upgrade(revived))
        val listener = RecordingListener()
        val client = newClient(listener, maxAuthRetries = 0)
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("rejected open") { rejected.sockets.isNotEmpty() }
                rejected.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("CONNECT on rejected") { rejected.received.any { it.startsWith("40") } }
                rejected.sockets.first().send(SocketIoFrames.encodeConnectError("/terminal", "Invalid token"))
                awaitUntil("gave up") { listener.events.contains("disconnected") }
                client.connect()
                awaitUntil("revived open") { revived.sockets.isNotEmpty() }
                revived.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("CONNECT on revived") { revived.received.any { it.startsWith("40") } }
                revived.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("connected after revive") { listener.events.contains("connected:/terminal") }
                assertEquals(2, server.requestCount)
                client.disconnect()
            }
        }
    }

    @Test
    fun `packets for other namespaces and root namespace are ignored`() {
        val serverSocket = ServerSocket()
        server.enqueue(upgrade(serverSocket))
        val listener = RecordingListener()
        val client = newClient(listener)
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("socket open") { serverSocket.sockets.isNotEmpty() }
                val ws = serverSocket.sockets.first()
                ws.send(SocketIoFrames.encodeOpen())
                awaitUntil("CONNECT sent") { serverSocket.received.any { it.startsWith("40/terminal") } }

                // Root namespace, unrelated namespace, and prefix-colliding namespace must all be dropped.
                ws.send("40")
                ws.send("40,{\"sid\":\"root\"}")
                ws.send("40/other")
                ws.send("40/terminal-extra")
                ws.send("44/other,{\"message\":\"wrong ns\"}")
                ws.send("44/terminal-extra,{\"message\":\"prefix collision\"}")
                ws.send(
                    SocketIoFrames.encodeServerEvent(
                        "/terminal-extra",
                        "terminal:output",
                        buildJsonObject { put("terminalId", "leak") },
                    ),
                )
                delay(200)
                assertFalse(client.isNamespaceConnected, "foreign CONNECT ack must not connect /terminal")
                assertTrue(listener.events.none { it.startsWith("connected:") })
                assertTrue(listener.events.none { it.startsWith("connect-error:") })
                assertTrue(listener.events.none { it.startsWith("event:") })

                // Real /terminal ack and event still succeed.
                ws.send(SocketIoFrames.decodeConnectAck("/terminal"))
                ws.send(
                    SocketIoFrames.encodeServerEvent(
                        "/terminal",
                        "terminal:output",
                        buildJsonObject { put("terminalId", "real") },
                    ),
                )
                awaitUntil("real connected") { listener.events.contains("connected:/terminal") }
                awaitUntil("real event") { listener.events.contains("event:terminal:output:\"real\"") }
                client.disconnect()
            }
        }
    }

    @Test
    fun `successful namespace connect resets auth failure budget across token rotations`() {
        val s1 = ServerSocket()
        val s2 = ServerSocket()
        val s3 = ServerSocket()
        val s4 = ServerSocket()
        val s5 = ServerSocket()
        listOf(s1, s2, s3, s4, s5).forEach { server.enqueue(upgrade(it)) }
        val tokens = ArrayDeque(listOf("jwt-1", "expired-1", "jwt-2", "expired-2", "jwt-3"))
        val listener = RecordingListener()
        // Budget = 1 retry per outage. Two separate token rotations over a long-lived
        // session must BOTH recover (proving authFailures resets on CONNECT ack).
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { tokens.removeFirstOrNull() ?: "jwt-3" },
            listener = listener,
            scope = scope,
            backoffFirstMs = 30,
            backoffMaxMs = 30,
            maxAuthRetries = 1,
        )
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                // Initial connect succeeds.
                awaitUntil("s1 open") { s1.sockets.isNotEmpty() }
                s1.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("s1 CONNECT") { s1.received.any { it.contains("jwt-1") } }
                s1.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("connected #1") { listener.events.count { it == "connected:/terminal" } == 1 }

                // Outage #1: drop → 1st CONNECT_ERROR → retry succeeds.
                s1.sockets.first().close(1001, "drop-1")
                awaitUntil("s2 open") { s2.sockets.isNotEmpty() }
                s2.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("s2 CONNECT") { s2.received.any { it.contains("expired-1") } }
                s2.sockets.first().send(SocketIoFrames.encodeConnectError("/terminal", "expired"))

                awaitUntil("s3 open") { s3.sockets.isNotEmpty() }
                s3.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("s3 CONNECT") { s3.received.any { it.contains("jwt-2") } }
                s3.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("connected #2") { listener.events.count { it == "connected:/terminal" } == 2 }

                // Outage #2: drop → 1st CONNECT_ERROR must NOT immediately give up!
                s3.sockets.first().close(1001, "drop-2")
                awaitUntil("s4 open") { s4.sockets.isNotEmpty() }
                s4.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("s4 CONNECT") { s4.received.any { it.contains("expired-2") } }
                s4.sockets.first().send(SocketIoFrames.encodeConnectError("/terminal", "expired"))

                awaitUntil("s5 open") { s5.sockets.isNotEmpty() }
                s5.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("s5 CONNECT") { s5.received.any { it.contains("jwt-3") } }
                s5.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("connected #3") { listener.events.count { it == "connected:/terminal" } == 3 }
                client.disconnect()
            }
        }
    }

    @Test
    fun `cancelling scope during token fetch never opens a websocket`() {
        server.enqueue(upgrade(ServerSocket()))
        val tokenGate = CompletableDeferred<String?>()
        val isolatedScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { tokenGate.await() },
            listener = listener,
            scope = isolatedScope,
        )
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                delay(50)
                // Scope cancelled without disconnect(): CancellationException must
                // propagate out of openSocket() instead of opening a leaked socket.
                isolatedScope.cancel()
                delay(150)
                assertEquals(0, server.requestCount, "cancelled scope must not open a WebSocket")
            }
        }
    }

    @Test
    fun `ping watchdog aborts silent socket and triggers reconnect`() {
        val silent = ServerSocket()
        val recovered = ServerSocket()
        server.enqueue(upgrade(silent))
        server.enqueue(upgrade(recovered))
        var clockMs = 1_000L
        val listener = RecordingListener()
        val client = SocketIoClient(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            namespace = "/terminal",
            tokenProvider = { "jwt" },
            listener = listener,
            scope = scope,
            backoffFirstMs = 30,
            backoffMaxMs = 30,
        ).also { it.nowMs = { clockMs } }
        runBlocking {
            withTimeout(10_000) {
                client.connect()
                awaitUntil("silent open") { silent.sockets.isNotEmpty() }
                // Engine OPEN sets pingWindowMs = 1_000ms (min clamped).
                silent.sockets.first().send(SocketIoFrames.encodeOpen(pingIntervalMs = 500, pingTimeoutMs = 500))
                awaitUntil("silent CONNECT") { silent.received.any { it.startsWith("40") } }
                silent.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("connected #1") { listener.events.contains("connected:/terminal") }

                // Advance fake wall clock past pingWindowMs with no server pings.
                clockMs += 5_000L
                awaitUntil("watchdog triggered disconnect") { listener.events.contains("disconnected") }
                awaitUntil("reconnect opened second socket") { recovered.sockets.isNotEmpty() }
                client.disconnect()
            }
        }
    }
}
