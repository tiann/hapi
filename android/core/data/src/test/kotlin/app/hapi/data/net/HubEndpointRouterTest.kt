package app.hapi.data.net

import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

@OptIn(ExperimentalCoroutinesApi::class)
class HubEndpointRouterTest {

    @Test
    fun `switches to fallback after 3 consecutive network failures and ignores 4xx business errors`() = runTest {
        val switches = mutableListOf<String>()
        val router = HubEndpointRouter(
            primaryUrl = "https://hub.example.com",
            fallbackUrls = listOf("https://backup1.example.com:8443", "https://backup2.example.com"),
            healthProbe = { false },
            scope = backgroundScope,
            onEndpointChanged = { switches += it },
        )

        // Two failures are below threshold (3).
        assertFalse(router.recordNetworkFailure("https://hub.example.com"))
        assertFalse(router.recordNetworkFailure("https://hub.example.com"))
        assertEquals("https://hub.example.com", router.currentBaseUrl)

        // A 4xx business error proves reachability and resets the failure streak.
        assertFalse(router.recordHttpResponse(404, "https://hub.example.com"))
        assertFalse(router.recordNetworkFailure("https://hub.example.com"))
        assertFalse(router.recordNetworkFailure("https://hub.example.com"))
        assertEquals("https://hub.example.com", router.currentBaseUrl)
        assertTrue(switches.isEmpty())

        // The 3rd consecutive network failure rotates to fallback #1.
        assertTrue(router.recordNetworkFailure("https://hub.example.com"))
        assertEquals("https://backup1.example.com:8443", router.currentBaseUrl)
        assertTrue(router.isOnFallback)
        assertEquals(listOf("https://backup1.example.com:8443"), switches)

        // Gateway 502/503/504 errors also count toward rotating to fallback #2.
        assertFalse(router.recordHttpResponse(502, "https://backup1.example.com:8443"))
        assertFalse(router.recordHttpResponse(504, "https://backup1.example.com:8443"))
        assertTrue(router.recordHttpResponse(503, "https://backup1.example.com:8443"))
        assertEquals("https://backup2.example.com", router.currentBaseUrl)
        assertEquals(
            listOf("https://backup1.example.com:8443", "https://backup2.example.com"),
            switches,
        )

        router.close()
    }

    @Test
    fun `fails back to primary after 2 consecutive healthy out-of-band probes`() = runTest {
        val probeResults = ArrayDeque(listOf(true, false, true, true))
        val probedUrls = mutableListOf<String>()
        val switches = mutableListOf<String>()
        val router = HubEndpointRouter(
            primaryUrl = "https://hub.example.com",
            fallbackUrls = listOf("https://backup1.example.com:8443"),
            healthProbe = { url ->
                probedUrls += url
                probeResults.removeFirstOrNull() ?: false
            },
            scope = backgroundScope,
            failbackIntervalMs = 180_000L,
            onEndpointChanged = { switches += it },
        )

        repeat(3) { router.recordNetworkFailure() }
        assertEquals("https://backup1.example.com:8443", router.currentBaseUrl)

        // Probe #1 healthy (streak = 1) -> stays on fallback.
        advanceTimeBy(180_000L)
        runCurrent()
        assertEquals("https://backup1.example.com:8443", router.currentBaseUrl)

        // Probe #2 unhealthy -> streak resets to 0.
        advanceTimeBy(180_000L)
        runCurrent()
        assertEquals("https://backup1.example.com:8443", router.currentBaseUrl)

        // Probe #3 healthy (streak = 1) -> stays on fallback.
        advanceTimeBy(180_000L)
        runCurrent()
        assertEquals("https://backup1.example.com:8443", router.currentBaseUrl)

        // Probe #4 healthy (streak = 2) -> smoothly fails back to primary.
        advanceTimeBy(180_000L)
        runCurrent()
        assertEquals("https://hub.example.com", router.currentBaseUrl)
        assertFalse(router.isOnFallback)
        assertEquals(List(4) { "https://hub.example.com" }, probedUrls)
        assertEquals(listOf("https://backup1.example.com:8443", "https://hub.example.com"), switches)

        // No further probes once back on primary.
        advanceTimeBy(600_000L)
        runCurrent()
        assertEquals(4, probedUrls.size)

        router.close()
    }

    @Test
    fun `EndpointRewriteInterceptor rewrites primary host and port to active fallback and leaves other hosts alone`() {
        val primary = MockWebServer()
        val fallback = MockWebServer()
        val external = MockWebServer()
        primary.start()
        fallback.start()
        external.start()
        try {
            val primaryOrigin = primary.url("/").toString().removeSuffix("/")
            val fallbackOrigin = fallback.url("/").toString().removeSuffix("/")
            val router = HubEndpointRouter(
                primaryUrl = primaryOrigin,
                fallbackUrls = listOf(fallbackOrigin),
                healthProbe = { false },
            )
            val client = OkHttpClient.Builder()
                .addInterceptor(EndpointRewriteInterceptor(primary.url("/"), router))
                .build()

            // Primary hits 3x 502 -> router fails over to fallback.
            repeat(3) { primary.enqueue(MockResponse().setResponseCode(502)) }
            repeat(3) {
                client.newCall(Request.Builder().url(primary.url("/api/sessions")).build())
                    .execute().use { assertEquals(502, it.code) }
            }
            assertEquals(fallbackOrigin, router.currentBaseUrl)

            // Next request addressed to primary is transparently rewritten to fallback.
            fallback.enqueue(MockResponse().setResponseCode(200).setBody("from-fallback"))
            client.newCall(Request.Builder().url(primary.url("/api/sessions?limit=20")).build())
                .execute().use { response ->
                    assertEquals(200, response.code)
                    assertEquals("from-fallback", response.body?.string())
                }
            assertEquals("/api/sessions?limit=20", fallback.takeRequest().path)

            // Requests to unrelated external origins are never rewritten.
            external.enqueue(MockResponse().setResponseCode(200).setBody("from-external"))
            client.newCall(Request.Builder().url(external.url("/other")).build())
                .execute().use { response ->
                    assertEquals(200, response.code)
                    assertEquals("from-external", response.body?.string())
                }
            assertEquals("/other", external.takeRequest().path)

            // Shutting down fallback causes IOException -> 3 failures rotate back to primary.
            fallback.shutdown()
            repeat(3) {
                var threw = false
                try {
                    client.newCall(Request.Builder().url(primary.url("/api/ping")).build()).execute().close()
                } catch (_: IOException) {
                    threw = true
                }
                assertTrue(threw)
            }
            assertEquals(primaryOrigin, router.currentBaseUrl)
            router.close()
        } finally {
            runCatching { primary.shutdown() }
            runCatching { fallback.shutdown() }
            runCatching { external.shutdown() }
        }
    }
}
