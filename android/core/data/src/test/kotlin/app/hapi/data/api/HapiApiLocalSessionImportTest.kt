package app.hapi.data.api

import app.hapi.data.HubSession
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import app.hapi.data.fakeJwt
import app.hapi.protocol.wire.LocalImportFlavor
import app.hapi.protocol.wire.LocalImportRequest
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

class HapiApiLocalSessionImportTest {

    private lateinit var server: MockWebServer
    private lateinit var session: HubSession
    private val jwt = fakeJwt(expSeconds = 4_000_000_000)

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

    private fun ok(body: String) = MockResponse()
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    @Test
    fun `getLocalSessions hits each flavor route with trimmed non-blank params`() {
        for (flavor in LocalImportFlavor.entries) {
            server.enqueue(
                ok("""{"success":true,"sessions":[{"id":"${flavor.route}-1","title":"T","file":"/f","modifiedAt":1}],"machineId":"m1"}"""),
            )
            val res = runBlocking { session.api.getLocalSessions(flavor, cwd = "  /repo  ", machineId = " m1 ") }
            val req = server.takeRequest()
            assertEquals("GET", req.method)
            assertEquals("/api/${flavor.route}/sessions", req.requestUrl!!.encodedPath)
            assertEquals("/repo", req.requestUrl!!.queryParameter("cwd"))
            assertEquals("m1", req.requestUrl!!.queryParameter("machineId"))
            assertTrue(res.success)
            assertEquals("${flavor.route}-1", res.sessions.single().id)
        }
    }

    @Test
    fun `getLocalSessions omits blank query params`() {
        server.enqueue(ok("""{"success":true,"sessions":[]}"""))
        runBlocking { session.api.getLocalSessions(LocalImportFlavor.Claude, cwd = "   ", machineId = "") }
        val url = server.takeRequest().requestUrl!!
        assertNull(url.queryParameter("cwd"))
        assertNull(url.queryParameter("machineId"))
    }

    @Test
    fun `importLocalSessions posts exact launch config with explicit nulls`() {
        server.enqueue(
            ok("""{"success":true,"results":[{"claudeSessionId":"cl-1","hapiSessionId":"h-1","action":"created"}],"machineId":"m1"}"""),
        )
        val res = runBlocking {
            session.api.importLocalSessions(
                LocalImportFlavor.Claude,
                LocalImportRequest(
                    sessionIds = listOf("cl-1"),
                    cwd = "/repo",
                    machineId = "m1",
                    includeModel = true,
                    model = null,
                    includeEffort = true,
                    effort = "high",
                    includePermissionMode = true,
                    permissionMode = "bypassPermissions",
                ),
            )
        }
        val req = server.takeRequest()
        assertEquals("POST", req.method)
        assertEquals("/api/claude/import-sessions", req.requestUrl!!.encodedPath)
        val body = Json.parseToJsonElement(req.body.readUtf8()).jsonObject
        assertEquals(listOf("cl-1"), body["sessionIds"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertEquals(JsonNull, body["model"], "explicit null preserved for re-import reset")
        assertEquals("high", body["effort"]!!.jsonPrimitive.content)
        assertFalse("modelReasoningEffort" in body)
        assertEquals("bypassPermissions", body["permissionMode"]!!.jsonPrimitive.content)
        assertEquals("cl-1", res.results.single().nativeSessionId())
        assertEquals("h-1", res.results.single().hapiSessionId)
    }

    @Test
    fun `importLocalSessions hits cursor route without launch config fields`() {
        server.enqueue(
            ok("""{"success":true,"results":[{"cursorSessionId":"cu-9","hapiSessionId":"h-9","action":"created"}],"machineId":"m1"}"""),
        )
        val res = runBlocking {
            session.api.importLocalSessions(
                LocalImportFlavor.Cursor,
                LocalImportRequest(sessionIds = listOf("cu-9"), cwd = "/repo", machineId = "m1"),
            )
        }
        val req = server.takeRequest()
        assertEquals("/api/cursor/import-sessions", req.requestUrl!!.encodedPath)
        val body = Json.parseToJsonElement(req.body.readUtf8()).jsonObject
        assertFalse("model" in body)
        assertFalse("permissionMode" in body)
        assertEquals("cu-9", res.results.single().nativeSessionId())
    }
}
