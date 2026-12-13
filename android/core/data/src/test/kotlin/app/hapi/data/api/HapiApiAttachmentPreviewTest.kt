package app.hapi.data.api

import app.hapi.data.HubSession
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

/**
 * `GET /api/sessions/:id/messages/:messageId/attachments/:attachmentId/preview`
 * against MockWebServer: the path the hub serves, the raw bytes with their
 * content type, and the 404 an older hub (or a message without a preview)
 * answers — which the bubble renders as its filename chip.
 */
class HapiApiAttachmentPreviewTest {

    private lateinit var server: MockWebServer
    private lateinit var session: HubSession
    private val accessValue = "test"

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        val hubUrl = server.url("/").toString().removeSuffix("/")
        val store = InMemoryCredentialStore()
        store.set(HubCredentials(hubUrl = hubUrl, accessToken = accessValue))
        session = HubSession(server.url("/"), store)
    }

    @AfterTest
    fun tearDown() {
        session.close()
        server.shutdown()
    }

    @Test
    fun `the preview's bytes come back with the hub's content type`() = runBlocking {
        val bytes = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47)
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "image/png")
                .setBody(okio.Buffer().write(bytes)),
        )

        val preview = session.api.messageAttachmentPreview("s1", "m1", "att-1")

        val request = server.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/sessions/s1/messages/m1/attachments/att-1/preview", request.path)
        assertEquals(bytes.toList(), preview.bytes.toList())
        assertEquals("image/png", preview.mimeType)
    }

    @Test
    fun `a message without a preview is a 404 ApiError`() = runBlocking {
        server.enqueue(
            MockResponse().setResponseCode(404).setBody("""{"error":"Attachment preview not found"}"""),
        )

        val error = assertFailsWith<ApiError> { session.api.messageAttachmentPreview("s1", "gone", "att-9") }
        assertEquals(404, error.status)
    }
}
