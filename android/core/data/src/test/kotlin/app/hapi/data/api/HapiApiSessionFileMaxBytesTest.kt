package app.hapi.data.api

import app.hapi.data.HubSession
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

/**
 * `GET /api/sessions/:id/file?path=&maxBytes=` — the ceiling the HTML preview's
 * per-asset reads carry down (web `api.readSessionFile(sessionId, path,
 * MAX_ASSET_FILE_BYTES)`, hub `boundedFileReadSchema`):
 *
 * - passed → `maxBytes` rides the query string as the plain integer the hub's
 *   `z.coerce.number()` parses (`4 * 1024 * 1024` = `4194304`);
 * - omitted (null ≈ the ordinary source/diff/download read) → no `maxBytes` at
 *   all, so an older hub and the unbounded read are untouched.
 */
class HapiApiSessionFileMaxBytesTest {

    private lateinit var server: MockWebServer
    private lateinit var session: HubSession

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        val hubUrl = server.url("/").toString().removeSuffix("/")
        val store = InMemoryCredentialStore()
        store.set(HubCredentials(hubUrl = hubUrl, accessToken = "test"))
        session = HubSession(server.url("/"), store)
    }

    @AfterTest
    fun tearDown() {
        session.close()
        server.shutdown()
    }

    private fun ok(content: String = "aGVsbG8=") = MockResponse()
        .setHeader("Content-Type", "application/json")
        .setBody("""{"success":true,"content":"$content","size":5}""")

    @Test
    fun `the HTML preview's 4 MiB ceiling rides the query string`() = runBlocking {
        server.enqueue(ok())

        val response = session.api.readSessionFile("s1", "preview/img/logo.png", 4L * 1024 * 1024)

        val request = server.takeRequest()
        val url = request.requestUrl!!
        assertEquals("GET", request.method)
        assertEquals("/api/sessions/s1/file", url.encodedPath)
        assertEquals("preview/img/logo.png", url.queryParameter("path"))
        // The hub parses `maxBytes` with z.coerce.number().int() — a plain integer.
        assertEquals("4194304", url.queryParameter("maxBytes"))
        assertTrue(request.path.orEmpty().contains("maxBytes=4194304"), request.path.orEmpty())
        assertTrue(response.success)
        assertEquals("aGVsbG8=", response.content)
    }

    @Test
    fun `omitting the ceiling sends no maxBytes`() = runBlocking {
        server.enqueue(ok())

        session.api.readSessionFile("s1", "src/main.ts")

        val url = server.takeRequest().requestUrl!!
        assertEquals("/api/sessions/s1/file", url.encodedPath)
        assertEquals("src/main.ts", url.queryParameter("path"))
        assertNull(url.queryParameter("maxBytes"), "the unbounded read is byte-identical to before")
    }

    @Test
    fun `an explicit null is the same as omitting it`() = runBlocking {
        server.enqueue(ok())

        session.api.readSessionFile("s1", "README.md", null)

        val url = server.takeRequest().requestUrl!!
        assertEquals("README.md", url.queryParameter("path"))
        assertNull(url.queryParameter("maxBytes"))
    }

    @Test
    fun `a capped read still carries the hub's failure body`() = runBlocking {
        // The hub answers an over-cap read with a failed envelope, not bytes
        // (the inliner treats it as a skipped asset).
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "application/json")
                .setBody("""{"success":false,"error":"File exceeds max bytes"}"""),
        )

        val response = session.api.readSessionFile("s1", "big.bin", 4L * 1024 * 1024)

        val url = server.takeRequest().requestUrl!!
        assertEquals("4194304", url.queryParameter("maxBytes"))
        assertFalse(response.success)
        assertEquals("File exceeds max bytes", response.error)
        assertNull(response.content)
    }
}
