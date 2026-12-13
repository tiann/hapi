package app.hapi.companion.di

import app.hapi.data.net.Ipv4PreferredDns
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * WebSocket keep-alive on the hub's shared client (P6d): a cellular NAT drops an
 * idle mapping after ~30–60 s, and a socket the radio has forgotten still reads
 * as open — the voice call goes quiet instead of failing, and an idle terminal
 * never learns it died. The ping interval is the fix; everything else about the
 * client stays as it was.
 *
 * SSE is untouched by construction: it does not use this client at all
 * (`HubGraph.sseTransport` builds its own, with its own keep-alive), and OkHttp's
 * ping applies to WebSocket connections only.
 */
class HubGraphPingTest {
    @Test
    fun `the shared websocket client pings well under a carrier NAT timeout`() {
        val client = buildTerminalHttpClient()
        assertEquals(15_000, client.pingIntervalMillis)
        assertTrue(client.pingIntervalMillis in 1..30_000, "ping=${client.pingIntervalMillis}ms")
    }

    @Test
    fun `the ping interval is 15 seconds`() {
        assertEquals(15L, HUB_WEBSOCKET_PING_SECONDS)
        assertEquals((HUB_WEBSOCKET_PING_SECONDS * 1_000L).toInt(), buildTerminalHttpClient().pingIntervalMillis)
    }

    @Test
    fun `the rest of the client is unchanged`() {
        val client = buildTerminalHttpClient()
        assertEquals(15_000, client.connectTimeoutMillis)
        assertSame(Ipv4PreferredDns.INSTANCE, client.dns)
    }
}
