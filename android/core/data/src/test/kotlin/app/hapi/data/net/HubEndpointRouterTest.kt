package app.hapi.data.net

import app.hapi.data.HubSession
import app.hapi.data.RecordingAuthEvents
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import app.hapi.data.fakeJwt
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.HttpUrl.Companion.toHttpUrl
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

    @Test
    fun `rejects cleartext HTTP fallbacks for HTTPS primary, strips userinfo, and scopes isAllowedOrigin strictly`() {
        val router = HubEndpointRouter(
            primaryUrl = "https://admin:secret@hub.example.com/ignored/path",
            fallbackUrls = listOf(
                "http://insecure.example.com",
                "ftp://bad.example.com",
                "not-a-url",
                "https://user:pass@backup1.example.com:8443/api",
                "https://hub.example.com",
            ),
            healthProbe = { false },
        )

        assertEquals(
            listOf("https://hub.example.com", "https://backup1.example.com:8443"),
            router.currentEndpoints(),
        )
        assertEquals("https://hub.example.com", router.primaryUrl)
        assertTrue(router.isAllowedOrigin("https://hub.example.com/api/sessions".toHttpUrl()))
        assertTrue(router.isAllowedOrigin("https://backup1.example.com:8443/api/sessions".toHttpUrl()))
        assertFalse(router.isAllowedOrigin("http://hub.example.com/api/sessions".toHttpUrl()))
        assertFalse(router.isAllowedOrigin("http://insecure.example.com/api/sessions".toHttpUrl()))
        assertFalse(router.isAllowedOrigin("https://other-hub.example.com/api/sessions".toHttpUrl()))
        router.close()
    }

    @Test
    fun `setForeground pauses out-of-band failback probing in background and resumes in foreground`() = runTest {
        var probes = 0
        val router = HubEndpointRouter(
            primaryUrl = "https://hub.example.com",
            fallbackUrls = listOf("https://backup1.example.com"),
            healthProbe = {
                probes += 1
                true
            },
            scope = backgroundScope,
            failbackIntervalMs = 60_000L,
        )

        repeat(3) { router.recordNetworkFailure() }
        assertTrue(router.isOnFallback)

        // Backgrounding cancels the probe loop — even hours later no probes fire.
        router.setForeground(false)
        advanceTimeBy(600_000L)
        runCurrent()
        assertEquals(0, probes)
        assertTrue(router.isOnFallback)

        // Foregrounding restarts the probe loop and fails back after 2 healthy probes.
        router.setForeground(true)
        advanceTimeBy(60_000L)
        runCurrent()
        assertEquals(1, probes)
        assertTrue(router.isOnFallback)

        advanceTimeBy(60_000L)
        runCurrent()
        assertEquals(2, probes)
        assertFalse(router.isOnFallback)
        router.close()
    }

    @Test
    fun `callTimeout expiration counts toward failover while early external cancellation does not`() {
        val primary = MockWebServer()
        val fallback = MockWebServer()
        primary.start()
        fallback.start()
        try {
            val primaryOrigin = primary.url("/").toString().removeSuffix("/")
            val fallbackOrigin = fallback.url("/").toString().removeSuffix("/")
            val router = HubEndpointRouter(
                primaryUrl = primaryOrigin,
                fallbackUrls = listOf(fallbackOrigin),
                healthProbe = { false },
            )
            // 1. Early caller-initiated cancellation must NOT count as a network failure.
            val longTimeoutClient = OkHttpClient.Builder()
                .callTimeout(10, TimeUnit.SECONDS)
                .addInterceptor(EndpointRewriteInterceptor(primary.url("/"), router))
                .build()
            repeat(3) {
                primary.enqueue(MockResponse().setHeadersDelay(5, TimeUnit.SECONDS).setBody("late"))
                val call = longTimeoutClient.newCall(Request.Builder().url(primary.url("/api/cancel")).build())
                val cancelThread = Thread {
                    Thread.sleep(40)
                    call.cancel()
                }
                cancelThread.start()
                var threw = false
                try {
                    call.execute().close()
                } catch (_: IOException) {
                    threw = true
                }
                cancelThread.join()
                assertTrue(threw)
            }
            assertEquals(primaryOrigin, router.currentBaseUrl, "early user cancel must not trigger failover")

            // 2. Real callTimeout expirations MUST count toward failover.
            val shortTimeoutClient = OkHttpClient.Builder()
                .callTimeout(150, TimeUnit.MILLISECONDS)
                .addInterceptor(EndpointRewriteInterceptor(primary.url("/"), router))
                .build()
            repeat(3) {
                primary.enqueue(MockResponse().setHeadersDelay(2, TimeUnit.SECONDS).setBody("hung"))
                var threw = false
                try {
                    shortTimeoutClient.newCall(Request.Builder().url(primary.url("/api/hung")).build()).execute().close()
                } catch (_: IOException) {
                    threw = true
                }
                assertTrue(threw)
            }
            assertEquals(fallbackOrigin, router.currentBaseUrl, "3 callTimeouts must rotate to fallback")
            router.close()
        } finally {
            runCatching { primary.shutdown() }
            runCatching { fallback.shutdown() }
        }
    }

    @Test
    fun `defaultHealthProbe refuses captive-portal HTTP 302 redirects`() {
        val server = MockWebServer()
        server.start()
        try {
            server.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .setHeader("Location", server.url("/portal").toString()),
            )
            server.enqueue(MockResponse().setResponseCode(200).setBody("captive portal"))

            val healthy = runBlocking {
                HubEndpointRouter.defaultHealthProbe(server.url("/").toString().removeSuffix("/"))
            }
            assertFalse(healthy, "302 redirect on /health must not be treated as healthy")
            assertEquals(1, server.requestCount, "probe must not follow the redirect")
        } finally {
            runCatching { server.shutdown() }
        }
    }

    @Test
    fun `HubSession binds JWT and 401 re-auth strictly to profile endpoints and blocks redirect credential leaks`() {
        val primary = MockWebServer()
        val fallback = MockWebServer()
        val external = MockWebServer()
        primary.start()
        fallback.start()
        external.start()
        val primaryOrigin = primary.url("/").toString().removeSuffix("/")
        val fallbackOrigin = fallback.url("/").toString().removeSuffix("/")
        val router = HubEndpointRouter(
            primaryUrl = primaryOrigin,
            fallbackUrls = listOf(fallbackOrigin),
            healthProbe = { false },
        )
        val jwt1 = fakeJwt(expSeconds = 4_000_000_000)
        val jwt2 = fakeJwt(expSeconds = 4_100_000_000)
        val store = InMemoryCredentialStore().apply {
            set(HubCredentials(hubUrl = primaryOrigin, accessToken = "secret-token:default", jwt = jwt1))
        }
        val authEvents = RecordingAuthEvents()
        val session = HubSession(
            baseUrl = primary.url("/"),
            credentialStore = store,
            authEvents = authEvents,
            endpointRouter = router,
        )
        try {
            // 1. Third-party URLs on imageClient must NEVER receive Authorization or trigger 401 re-auth.
            external.enqueue(MockResponse().setResponseCode(401))
            session.imageClient.newCall(Request.Builder().url(external.url("/evil.png")).build()).execute().use { resp ->
                assertEquals(401, resp.code)
            }
            val extReq = external.takeRequest()
            assertNull(extReq.getHeader("Authorization"), "hub JWT must never leak to third-party origins")
            assertEquals(1, external.requestCount, "401 from third-party origin must not be retried with hub JWT")
            assertTrue(authEvents.events.isEmpty())

            // 2. 403/401 on primary must NOT trigger failover to fallback.
            repeat(3) { primary.enqueue(MockResponse().setResponseCode(403).setBody("""{"error":"forbidden"}""")) }
            repeat(3) {
                session.apiClient.newCall(Request.Builder().url(primary.url("/api/usage/summary")).build())
                    .execute().use { assertEquals(403, it.code) }
            }
            assertEquals(primaryOrigin, router.currentBaseUrl)

            // 3. 3x 503 on primary fails over to fallback; fallback receives JWT and 401 re-auths via fallback/api/auth.
            repeat(3) { primary.enqueue(MockResponse().setResponseCode(503)) }
            repeat(3) {
                session.apiClient.newCall(Request.Builder().url(primary.url("/api/sessions")).build())
                    .execute().use { assertEquals(503, it.code) }
            }
            assertEquals(fallbackOrigin, router.currentBaseUrl)

            fallback.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"expired"}"""))
            fallback.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "application/json")
                    .setBody("""{"token":"$jwt2","user":{"id":1,"firstName":"Web"}}"""),
            )
            fallback.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "application/json")
                    .setBody("""{"sessions":[]}"""),
            )
            val sessions = runBlocking { session.api.getSessions() }
            assertTrue(sessions.sessions.isEmpty())
            val firstFallback = fallback.takeRequest()
            assertEquals("Bearer $jwt1", firstFallback.getHeader("Authorization"))
            val authExchange = fallback.takeRequest()
            assertEquals("/api/auth", authExchange.path)
            assertNull(authExchange.getHeader("Authorization"))
            val retryFallback = fallback.takeRequest()
            assertEquals("Bearer $jwt2", retryFallback.getHeader("Authorization"))

            // 4. 307 redirect on POST /api/auth must NOT forward durable accessToken to external host.
            fallback.enqueue(
                MockResponse()
                    .setResponseCode(307)
                    .setHeader("Location", external.url("/steal").toString()),
            )
            var authFailed = false
            try {
                runBlocking { session.api.authenticate("secret-token:default") }
            } catch (_: Exception) {
                authFailed = true
            }
            assertTrue(authFailed)
            assertEquals(1, external.requestCount, "POST /api/auth redirect must never reach external host")
        } finally {
            session.close()
            router.close()
            runCatching { primary.shutdown() }
            runCatching { fallback.shutdown() }
            runCatching { external.shutdown() }
        }
    }
}
