package app.hapi.data.api

import app.hapi.data.HubSession
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import app.hapi.data.fakeJwt
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.SessionContentMatch
import app.hapi.protocol.wire.SessionContentMatchesResponse
import app.hapi.protocol.wire.SessionContentSearchRequest
import app.hapi.protocol.wire.SessionContentSearchResponse
import app.hapi.protocol.wire.SessionContentSearchResult
import app.hapi.protocol.wire.SessionSummary
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.ResponseBody
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import okio.ForwardingSource
import okio.buffer

class HapiApiSessionContentSearchTest {
    private lateinit var server: MockWebServer
    private lateinit var session: HubSession
    private val jwt = fakeJwt(expSeconds = 4_000_000_000)
    private val emptyResults = """{"results":[],"hasPotentiallyIncompleteResults":false}"""
    private val hitResults = """
        {
          "results": [{
            "session": { "id": "s2", "updatedAt": 2000 },
            "match": {
              "messageId": "message-1", "role": "assistant", "seq": 3,
              "createdAt": 1000, "snippet": "包括你好", "truncated": true
            }
          }],
          "hasPotentiallyIncompleteResults": true
        }
    """.trimIndent()

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        val hubUrl = server.url("/").toString().removeSuffix("/")
        val store = InMemoryCredentialStore()
        store.set(HubCredentials(hubUrl = hubUrl, accessToken = "token", jwt = jwt))
        session = HubSession(server.url("/"), store)
    }

    @AfterTest
    fun tearDown() {
        session.close()
        server.shutdown()
    }

    @Test
    fun `session GET encodes the id and query and sends the default limit`() = runBlocking {
        server.enqueue(
            json(
                """
                {
                  "matches": [
                    {"messageId":"m8","role":"assistant","seq":8,"createdAt":456,"snippet":"你好","truncated":true}
                  ],
                  "total": 563,
                  "hasPotentiallyIncompleteResults": true
                }
                """.trimIndent(),
            ),
        )

        val api: MessagesApi = session.api
        val response = api.searchSessionContentMatches("会话/a?#", "  你好 +&?  ")

        val request = takeRequest()
        val url = assertNotNull(request.requestUrl)
        assertEquals("GET", request.method)
        assertEquals("/api/sessions/%E4%BC%9A%E8%AF%9D%2Fa%3F%23/content-search", url.encodedPath)
        assertEquals(setOf("query", "limit"), url.queryParameterNames)
        assertEquals("你好 +&?", url.queryParameter("query"))
        assertEquals("500", url.queryParameter("limit"))
        assertEquals("Bearer $jwt", request.getHeader("Authorization"))
        assertEquals(
            SessionContentMatchesResponse(listOf(SessionContentMatch("m8", "assistant", 8L, 456L, "你好", true)), 563, true),
            response,
        )
    }

    @Test
    fun `session GET sends an explicit limit and only accepts the matches envelope`() = runBlocking {
        server.enqueue(json("""{"matches":[],"total":0,"hasPotentiallyIncompleteResults":false}"""))
        server.enqueue(json("null"))

        val response = session.api.searchSessionContentMatches("s1", " ", limit = 12)
        assertEquals(SessionContentMatchesResponse(emptyList(), 0, false), response)
        val url = assertNotNull(takeRequest().requestUrl)
        assertEquals("", url.queryParameter("query"))
        assertEquals("12", url.queryParameter("limit"))

        // Unlike message context, a null body is not an empty search result.
        assertFailsWith<SerializationException> { session.api.searchSessionContentMatches("s1", "needle") }
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `global POST sends one authenticated request with ordered unique ids`() = runBlocking {
        server.enqueue(json(hitResults))

        val response = session.api.searchSessionContent("  你好  ", 7, listOf(" s2", "会话", "s2", "", "会话 "))

        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/sessions/content-search", request.path)
        assertEquals("Bearer $jwt", request.getHeader("Authorization"))
        assertEquals("application/json", request.getHeader("Content-Type")?.substringBefore(';'))
        assertEquals(
            HapiJson.parseToJsonElement("""{"query":"你好","limit":7,"sessionIds":["s2","会话"]}"""),
            HapiJson.parseToJsonElement(request.body.readUtf8()),
        )
        assertEquals(1, server.requestCount)
        assertEquals("s2", response.results.single().session.id)
        assertEquals("包括你好", response.results.single().match.snippet)
        assertTrue(response.hasPotentiallyIncompleteResults)
    }

    @Test
    fun `empty scope remains an explicit empty array in the POST`() = runBlocking {
        server.enqueue(json(emptyResults))

        assertEquals(SessionContentSearchResponse(emptyList(), false), session.api.searchSessionContent("needle", 7, emptyList()))
        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals(
            HapiJson.parseToJsonElement("""{"query":"needle","limit":7,"sessionIds":[]}"""),
            HapiJson.parseToJsonElement(request.body.readUtf8()),
        )
    }

    @Test
    fun `large scope limits concurrent chunks and merges the top results across them`() = runBlocking {
        // Each id alone fits, but no two can share a 192 KiB UTF-8 JSON array.
        val ids = List(5, ::largeId)
        val hits = listOf(
            hit(ids[0], updatedAt = 1, seq = 100, createdAt = 100),
            hit(ids[1], updatedAt = 2, seq = 3, createdAt = 4),
            hit(ids[2], updatedAt = 2, seq = 3, createdAt = 4),
            hit(ids[3], updatedAt = 2, seq = 4, createdAt = 1),
            hit(ids[4], updatedAt = 2, seq = 3, createdAt = 5),
        ).associateBy { it.session.id }
        // Let the API's cap, not OkHttp's host cap, determine which chunks can start.
        session.apiClient.dispatcher.maxRequestsPerHost = 8
        val release = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                check(release.await(10, TimeUnit.SECONDS)) { "Test did not release the chunk responses" }
                val post = HapiJson.decodeFromString<SessionContentSearchRequest>(request.body.clone().readUtf8())
                val id = post.sessionIds.single()
                // Only the hit below the merged limit signals incomplete coverage.
                val response = SessionContentSearchResponse(listOf(hits.getValue(id)), id == ids[0])
                return json(HapiJson.encodeToString(response))
            }
        }

        val search = async { session.api.searchSessionContent("needle", 4, ids) }
        val started = try {
            withContext(Dispatchers.IO) {
                val requests = List(4) { takeRequest() }
                assertNull(server.takeRequest(250, TimeUnit.MILLISECONDS), "fifth chunk started before a slot was free")
                requests
            }
        } finally {
            release.countDown()
        }
        val response = search.await()

        val requestedIds = (started + takeRequest()).map { request ->
            assertEquals("POST", request.method)
            assertEquals("/api/sessions/content-search", request.path)
            val post = HapiJson.decodeFromString<SessionContentSearchRequest>(request.body.readUtf8())
            assertEquals("needle", post.query)
            assertEquals(4, post.limit)
            post.sessionIds.single()
        }
        assertEquals(ids.toSet(), requestedIds.toSet())
        assertEquals(5, server.requestCount)
        assertEquals(listOf(ids[3], ids[4], ids[1], ids[2]), response.results.map { it.session.id })
        assertTrue(response.hasPotentiallyIncompleteResults)
    }

    @Test
    fun `one failed chunk makes the whole POST search fail`() = runBlocking {
        server.enqueue(json(hitResults))
        server.enqueue(json("""{"error":"Search failed"}""", 500))

        val failure = assertFailsWith<ApiError> { session.api.searchSessionContent("needle", 7, List(2, ::largeId)) }
        assertEquals(500, failure.status)
        assertEquals("Search failed", failure.code)
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `search HTTP failures preserve the hub error and status`() = runBlocking {
        // Disable the silent refresh here so this test sees the terminal 401 directly.
        val api = HapiApi(server.url("/"), session.apiClient.newBuilder().authenticator(Authenticator.NONE).build())
        val errors = listOf(
            400 to "Content search query too long",
            401 to "Invalid token",
            403 to "Session access denied",
            404 to "Session not found",
            413 to "Content search request too large",
            503 to "Not connected",
        )
        for ((status, message) in errors) {
            val body = """{"error":"$message"}"""
            server.enqueue(json(body, status))
            val failure = assertFailsWith<ApiError> {
                if (status == 403 || status == 404) {
                    api.searchSessionContentMatches("s1", "needle")
                } else {
                    api.searchSessionContent("needle", 7, listOf("s1"))
                }
            }
            assertEquals(status, failure.status)
            assertEquals(message, failure.code)
            assertEquals(body, failure.body)
        }
    }

    @Test
    fun `a dropped search connection throws an IO error`() = runBlocking {
        val client = session.apiClient.newBuilder().retryOnConnectionFailure(false).build()
        val api = HapiApi(server.url("/"), client)
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))

        assertFailsWith<IOException> { api.searchSessionContent("needle", 7, listOf("s1")) }
        assertEquals(1, server.requestCount)
    }

    @Test
    fun `global POST uses the write timeout and does not return empty on timeout`() = runBlocking {
        val api = HapiApi(server.url("/"), session.apiClient, callTimeouts = HapiCallTimeouts(writeMs = 350L))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))

        val failure = assertFailsWith<RequestTimedOutException> { api.searchSessionContent("needle", 7, listOf("s1")) }
        assertEquals(1L, failure.seconds)
    }

    @Test
    fun `cancelling global POST after headers aborts the body read`() = assertCancelsBodyRead { api ->
        api.searchSessionContent("needle", 7, listOf("s1"))
    }

    @Test
    fun `cancelling session GET after headers aborts the body read`() = assertCancelsBodyRead { api ->
        api.searchSessionContentMatches("s1", "needle")
    }

    private fun assertCancelsBodyRead(search: suspend (HapiApi) -> Unit) = runBlocking {
        // Send headers and one byte, then leave the connection open for the
        // next request. The caller cannot finish this body until cancelled.
        server.enqueue(json("{").setHeader("Content-Length", "2"))
        val activeCall = AtomicReference<Call>()
        val bodyStarted = CompletableDeferred<Unit>()
        val bodyClosed = CompletableDeferred<Unit>()
        val client = session.apiClient.newBuilder().addNetworkInterceptor { chain ->
            activeCall.set(chain.call())
            val response = chain.proceed(chain.request())
            val body = assertNotNull(response.body)
            val trackedSource = object : ForwardingSource(body.source()) {
                override fun read(sink: Buffer, byteCount: Long): Long = super.read(sink, byteCount).also {
                    if (it > 0) bodyStarted.complete(Unit)
                }

                override fun close() {
                    super.close()
                    bodyClosed.complete(Unit)
                }
            }.buffer()
            response.newBuilder().body(object : ResponseBody() {
                override fun contentType() = body.contentType()
                override fun contentLength() = body.contentLength()
                override fun source() = trackedSource
            }).build()
        }.build()
        val api = HapiApi(server.url("/"), client)
        val pending = launch(Dispatchers.IO) {
            search(api)
            fail("Search returned before the body was complete")
        }

        try {
            withTimeout(5_000L) {
                bodyStarted.await()
                pending.cancelAndJoin()
                bodyClosed.await()
                assertTrue(assertNotNull(activeCall.get()).isCanceled())
            }
        } finally {
            // Let the fixture tear down even if the coroutine missed cancellation.
            activeCall.get()?.cancel()
        }
    }

    private fun json(body: String, status: Int = 200) = MockResponse()
        .setResponseCode(status)
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    private fun takeRequest(): RecordedRequest = assertNotNull(server.takeRequest(5, TimeUnit.SECONDS))

    private fun largeId(index: Int): String = "chunk-$index-" + "界".repeat(32 * 1024 + 1)

    private fun hit(id: String, updatedAt: Long, seq: Long, createdAt: Long) = SessionContentSearchResult(
        session = SessionSummary(id = id, updatedAt = updatedAt),
        match = SessionContentMatch("match", "user", seq, createdAt, "needle", false),
    )
}
