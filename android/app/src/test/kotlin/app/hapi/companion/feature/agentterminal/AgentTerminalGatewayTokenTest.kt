package app.hapi.companion.feature.agentterminal

import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.fail
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import app.hapi.companion.feature.terminal.SocketIoFrames

/**
 * The production token path of the agent-terminal gateway against a real
 * WebSocket (MockWebServer speaking engine.io v4 / socket.io v5): the token
 * provider is consulted on EVERY connection attempt, so a stale JWT that the
 * namespace middleware rejects is replaced on the next attempt, and a hub
 * that is unreachable from the start is reported instead of leaving the
 * panel on "connecting" (review: the provider used to return the cached JWT
 * unconditionally — see Navigation.freshTerminalToken / ensureFreshToken()).
 */
class AgentTerminalGatewayTokenTest {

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

    private class ServerSocket : okhttp3.WebSocketListener() {
        val received = ConcurrentLinkedQueue<String>()
        val sockets = ConcurrentLinkedQueue<WebSocket>()
        override fun onOpen(webSocket: WebSocket, response: Response) {
            sockets.add(webSocket)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            received.add(text)
        }
    }

    private class RecordingListener : AgentTerminalEventListener {
        val events = ConcurrentLinkedQueue<String>()
        override fun onEvent(event: AgentTerminalGatewayEvent) {
            events.add(
                when (event) {
                    AgentTerminalGatewayEvent.NamespaceConnected -> "connected"
                    is AgentTerminalGatewayEvent.Output -> "output"
                    is AgentTerminalGatewayEvent.ConnectError -> "connect-error:${event.message}"
                    is AgentTerminalGatewayEvent.ConnectFailed -> "connect-failed"
                    is AgentTerminalGatewayEvent.Disconnected -> "disconnected"
                },
            )
        }
    }

    private suspend fun awaitUntil(label: String, timeoutMs: Long = 15_000, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return
            delay(20)
        }
        fail("[$label] condition not met within ${timeoutMs}ms")
    }

    @Test
    fun staleTokenIsReplacedOnTheNextAttemptAndPreUpgradeFailuresAreReported() {
        // Attempt 1: plain HTTP failure (no WebSocket). Attempt 2: the hub's
        // middleware rejects the stale JWT. Attempt 3: the provider's fresh
        // JWT is accepted. The provider runs once per attempt, so attempt 1
        // burns its (never presented) token.
        server.enqueue(MockResponse().setResponseCode(502))
        val rejectSocket = ServerSocket()
        server.enqueue(MockResponse().withWebSocketUpgrade(rejectSocket))
        val okSocket = ServerSocket()
        server.enqueue(MockResponse().withWebSocketUpgrade(okSocket))
        val tokens = ArrayDeque(listOf("burned-on-502", "stale-jwt", "fresh-jwt"))
        var tokenFetches = 0
        val listener = RecordingListener()
        val gateway = SocketIoAgentTerminalGateway(
            baseUrl = server.url("/").toString().removeSuffix("/"),
            sessionId = "sess-1",
            tokenProvider = { tokenFetches++; tokens.removeFirstOrNull() ?: "fresh-jwt" },
            listener = listener,
            scope = scope,
        )
        runBlocking {
            withTimeout(30_000) {
                gateway.connect()
                awaitUntil("pre-upgrade failure reported") { listener.events.contains("connect-failed") }
                awaitUntil("rejectSocket sockets isNotEmpty") { rejectSocket.sockets.isNotEmpty() }
                rejectSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("rejectSocket received the stale token") {
                    rejectSocket.received.any { it.startsWith("40") && it.contains("stale-jwt") }
                }
                rejectSocket.sockets.first().send(SocketIoFrames.encodeConnectError("/terminal", "invalid token"))
                awaitUntil("listener reports connect-error") { listener.events.any { it.startsWith("connect-error") } }
                awaitUntil("okSocket sockets isNotEmpty") { okSocket.sockets.isNotEmpty() }
                okSocket.sockets.first().send(SocketIoFrames.encodeOpen())
                awaitUntil("okSocket received the fresh token") {
                    okSocket.received.any { it.startsWith("40") && it.contains("fresh-jwt") }
                }
                okSocket.sockets.first().send(SocketIoFrames.decodeConnectAck("/terminal"))
                awaitUntil("listener reports connected") { listener.events.contains("connected") }
                gateway.disconnect()
            }
        }
        assertTrue(tokenFetches >= 3, "expected one token fetch per attempt, got $tokenFetches")
        assertEquals(
            listOf("connect-failed", "connect-error:invalid token", "connected"),
            listener.events.toList(),
        )
    }
}
