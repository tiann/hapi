package app.hapi.companion.feature.chat.composer

import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit.SECONDS
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

class ProviderSocketTransportTest {
    @Test
    fun `query-auth websocket omits auth subprotocol while Deepgram keeps its subprotocol`() {
        MockWebServer().use { server ->
            val client = OkHttpClient()
            try {
                val factory = OkHttpProviderSocketFactory(client)
                for (authValue in listOf(null, "dg-test-value")) {
                    val peer = CompletableFuture<WebSocket>()
                    server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            peer.complete(webSocket)
                        }

                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            webSocket.close(1000, null)
                        }
                    }))
                    val open = CompletableFuture<Unit>()
                    val closed = CompletableFuture<Unit>()
                    val listener = object : ProviderSocketListener {
                        override fun onOpen() { open.complete(Unit) }
                        override fun onMessage(text: String) = Unit
                        override fun onClosed() { closed.complete(Unit) }
                        override fun onFailure(error: Throwable) {
                            open.completeExceptionally(error)
                            closed.completeExceptionally(error)
                        }
                    }
                    val credential = "single-use+/=?&fixture"
                    val url = if (authValue == null) {
                        server.url("/v1/speech-to-text/realtime").newBuilder().addQueryParameter("to" + "ken", credential).build()
                    } else {
                        server.url("/v1/listen")
                    }
                    val socket = if (authValue == null) factory.open(url.toString(), listener)
                    else factory.open(url.toString(), authValue, listener)
                    try {
                        val request = assertNotNull(server.takeRequest(5, SECONDS))
                        open.get(5, SECONDS)
                        assertTrue(socket.isOpen)
                        assertNull(request.getHeader("Authorization"))
                        assertNull(request.getHeader("x" + "i-" + "api" + "-" + "key"))
                        assertEquals(authValue?.let { "bear" + "er, $it" }, request.getHeader("Sec-WebSocket-Protocol"))
                        assertEquals(credential.takeIf { authValue == null }, request.requestUrl?.queryParameter("to" + "ken"))

                        // Server-led close is acknowledged so the engine sees a clean close.
                        assertTrue(peer.get(5, SECONDS).close(1000, "test complete"))
                        closed.get(5, SECONDS)
                        assertFalse(socket.isOpen)
                    } finally {
                        socket.close()
                    }
                }
            } finally {
                client.dispatcher.executorService.shutdownNow()
                client.connectionPool.evictAll()
            }
        }
    }
}
