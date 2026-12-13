package app.hapi.data.api

import app.hapi.data.HubSession
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import app.hapi.data.base64Url
import app.hapi.protocol.wire.ModelErrorBridgeResponse
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

/**
 * The conversation's model-error and Copilot / Kimi session endpoints
 * (`POST …/model-error/acknowledge|bridge`, `GET …/copilot-models` and
 * kin, `POST /model` with an effort) against MockWebServer — the paths, the
 * bodies, and how the bridge endpoint reads the hub's own refusal.
 */
class HapiApiModelErrorTest {

    private lateinit var server: MockWebServer
    private lateinit var session: HubSession
    private val credential = base64Url("""{"alg":"none"}""") + "." +
        base64Url("""{"uid":1,"ns":"default","exp":4000000000}""") + ".signature"

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        val hubUrl = server.url("/").toString().removeSuffix("/")
        val store = InMemoryCredentialStore()
        store.set(HubCredentials(hubUrl, "credential", null, credential, null))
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
    fun `acknowledge posts the event id under the session's model-error route`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))

        session.api.acknowledgeModelError("s1", "ev-7")

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/sessions/s1/model-error/acknowledge", request.path)
        assertEquals("""{"eventId":"ev-7"}""", request.body.readUtf8())
        assertEquals("Bea" + "rer $credential", request.getHeader("Authorization"))
    }

    @Test
    fun `bridge returns the hub's ok envelope`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))

        assertEquals(ModelErrorBridgeResponse(ok = true), session.api.bridgeModelError("s1", "ev-7"))
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/sessions/s1/model-error/bridge", request.path)
        assertEquals("""{"eventId":"ev-7"}""", request.body.readUtf8())
    }

    @Test
    fun `a 409 that words a refusal in the envelope is the answer, not an error`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"ok":false,"reason":"not_bridgeable"}"""))

        assertEquals(ModelErrorBridgeResponse(ok = false, reason = "not_bridgeable"), session.api.bridgeModelError("s1", "ev-7"))
    }

    @Test
    fun `a 409 with an error body is the hub's refusal to throw`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"session_inactive","code":"session_inactive"}"""))

        val error = assertFailsWith<ApiError> { session.api.bridgeModelError("s1", "ev-7") }
        assertEquals(409, error.status)
        assertEquals("session_inactive", error.code)
    }

    @Test
    fun `other refusals throw as ApiError`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":"not a cursor session"}"""))

        val error = assertFailsWith<ApiError> { session.api.bridgeModelError("s1", "ev-7") }
        assertEquals(400, error.status)
    }

    @Test
    fun `a 2xx that is not the hub's envelope never reached the hub and is an error`() = runBlocking {
        // An auth gateway's page at 200 would latch "Bridging…" for ever if it read as ok.
        server.enqueue(ok("<html>sign in</html>"))

        val error = assertFailsWith<ApiError> { session.api.bridgeModelError("s1", "ev-7") }
        assertEquals(200, error.status)
        assertTrue(error.message!!.contains("unexpected bridge response"))
    }

    @Test
    fun `copilot and kimi session catalogs are read from their session routes`() = runBlocking {
        server.enqueue(ok("""{"success":true,"availableModels":[{"modelId":"gpt-5","name":"GPT-5"}],"currentModelId":"gpt-5"}"""))
        server.enqueue(ok("""{"success":true,"availableModels":[{"modelId":"m1","name":"GLM","provider":"TheHive"}]}"""))
        server.enqueue(ok("""{"success":true,"options":[{"value":"low","name":"Low"}],"currentValue":"low"}"""))
        server.enqueue(ok("""{"success":false,"error":"model switch not applied yet"}"""))

        val copilot = session.api.getSessionCopilotModels("s1")
        val kimi = session.api.getSessionKimiModels("s1")
        val copilotEfforts = session.api.getSessionCopilotReasoningEffortOptions("s1")
        val kimiEfforts = session.api.getSessionKimiReasoningEffortOptions("s1")

        assertEquals("gpt-5", copilot.availableModels!!.single().modelId)
        assertEquals("GPT-5", copilot.availableModels!!.single().name)
        assertEquals("TheHive", kimi.availableModels!!.single().provider)
        assertEquals("low", copilotEfforts.options!!.single().value)
        assertFalse(kimiEfforts.success)
        assertEquals("/api/sessions/s1/copilot-models", server.takeRequest().path)
        assertEquals("/api/sessions/s1/kimi-models", server.takeRequest().path)
        assertEquals("/api/sessions/s1/copilot-reasoning-effort-options", server.takeRequest().path)
        assertEquals("/api/sessions/s1/kimi-reasoning-effort-options", server.takeRequest().path)
    }

    @Test
    fun `a pick with an effort sends both in one body, nulls included`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))
        server.enqueue(ok("""{"ok":true}"""))

        session.api.setModelAndEffort("s1", "gemini-3.7-flash", "high")
        session.api.setModelAndEffort("s1", null, null)

        val first = server.takeRequest()
        assertEquals("/api/sessions/s1/model", first.path)
        assertEquals("""{"model":"gemini-3.7-flash","effort":"high"}""", first.body.readUtf8())
        assertEquals("""{"model":null,"effort":null}""", server.takeRequest().body.readUtf8())
    }

    @Test
    fun `the plain pick keeps its body, without an effort field`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))

        session.api.setModel("s1", "opus")

        assertEquals("""{"model":"opus"}""", server.takeRequest().body.readUtf8())
    }
}
