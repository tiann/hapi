package app.hapi.data.sse

import kotlin.test.Test
import kotlin.test.assertEquals

class SseConnectionTest {

    @Test
    fun `builds the global subscription url`() {
        val url = buildEventsUrl(
            baseUrl = "https://hub.test/",
            token = "tok en+x",
            subscription = SseSubscriptionKey.Global,
            visibility = "visible",
            lastEventId = null,
        )
        assertEquals("https://hub.test/api/events?token=tok+en%2Bx&visibility=visible&all=true&hold=true", url)
    }

    @Test
    fun `builds the session subscription url with streamDelta=1 and an encoded cursor`() {
        val url = buildEventsUrl(
            baseUrl = "https://hub.test",
            token = "t",
            subscription = SseSubscriptionKey.Session("s-1"),
            visibility = "hidden",
            lastEventId = "018f3c2a:412:9b1f00aa",
        )
        assertEquals(
            "https://hub.test/api/events?token=t&visibility=hidden&sessionId=s-1&streamDelta=1&lastEventId=018f3c2a%3A412%3A9b1f00aa&hold=true",
            url,
        )
    }

    @Test
    fun `allows disabling streamDelta explicitly on a session subscription`() {
        val url = buildEventsUrl(
            baseUrl = "https://hub.test",
            token = "t",
            subscription = SseSubscriptionKey.Session("s-1"),
            visibility = "visible",
            lastEventId = null,
            streamDelta = false,
        )
        assertEquals(
            "https://hub.test/api/events?token=t&visibility=visible&sessionId=s-1&hold=true",
            url,
        )
    }

    @Test
    fun `omits hold query parameter when hold is explicitly disabled`() {
        val url = buildEventsUrl(
            baseUrl = "https://hub.test",
            token = "t",
            subscription = SseSubscriptionKey.Global,
            visibility = "visible",
            lastEventId = null,
            hold = false,
        )
        assertEquals("https://hub.test/api/events?token=t&visibility=visible&all=true", url)
    }

    @Test
    fun `subscription keys match the plan's contract strings`() {
        assertEquals("global", SseSubscriptionKey.Global.key)
        assertEquals("session:s-1", SseSubscriptionKey.Session("s-1").key)
    }

    @Test
    fun `OkHttpSseTransport configures 20s pingInterval, evictConnections, and closes cleanly`() {
        val transport = OkHttpSseTransport()
        kotlin.test.assertTrue(transport is java.io.Closeable)
        assertEquals(20_000, transport.client.pingIntervalMillis)
        assertEquals(0, transport.client.readTimeoutMillis)
        transport.evictConnections()
        transport.close()
        kotlin.test.assertTrue(transport.client.dispatcher.executorService.isShutdown)
    }
}
