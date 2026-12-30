package app.hapi.data.api

import app.hapi.data.HubSession
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import app.hapi.data.fakeJwt
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.SpawnSessionRequest
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer

/** Request/response shapes of [HapiApi] against MockWebServer. */
class HapiApiTest {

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

    private fun lastRequestBody() = Json.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject

    @Test fun cursorRetryUpdateSendsOnlyTheFlagAndReturnsTheHubState() {
        server.enqueue(ok("""{"autoBridgeTransientModelErrors":false}"""))
        val confirmed = runBlocking { session.api.setCursorAutoRetry(true) }
        assertEquals(false, confirmed.autoBridgeTransientModelErrors)
        val req = server.takeRequest()
        assertEquals("PUT", req.method)
        assertEquals("/api/hub-settings", req.path)
        assertEquals("""{"autoBridgeTransientModelErrors":true}""", req.body.readUtf8())
    }

    @Test fun followUpDefaultUpdateSendsOnlyThatSettingAndReturnsTheHubState() {
        server.enqueue(ok("""{"followUpDefault":"queue"}"""))
        assertEquals("queue", runBlocking { session.api.setFollowUpDefault("queue") }.followUpDefault)
        val req = server.takeRequest()
        assertEquals("PUT", req.method)
        assertEquals("/api/hub-settings", req.path)
        assertEquals("""{"followUpDefault":"queue"}""", req.body.readUtf8())
        server.enqueue(ok("{}")) // older hub: field absent
        assertEquals(null, runBlocking { session.api.getHubSettings() }.followUpDefault)
    }

    @Test fun sessionSummaryUpdateSendsOnlyTheOneFieldAndReturnsTheHubState() {
        // The hub rejects a PUT with more than one field ("Update one hub setting
        // per request"), so the switch's PUT must carry its field on its own.
        server.enqueue(ok("""{"sessionSummaryContract":true,"sessionSummaryInChat":false}"""))
        val confirmed = runBlocking { session.api.setSessionSummaryContract(true) }
        assertEquals(true, confirmed.sessionSummaryContract)
        assertEquals(false, confirmed.sessionSummaryInChat)
        val req = server.takeRequest()
        assertEquals("PUT", req.method)
        assertEquals("/api/hub-settings", req.path)
        assertEquals("""{"sessionSummaryContract":true}""", req.body.readUtf8())
    }

    @Test
    fun `production clients reject cleartext hub urls`() {
        assertFailsWith<IllegalArgumentException> {
            HapiApi("http://hub.example", OkHttpClient())
        }
        assertFailsWith<IllegalArgumentException> {
            HubSession("http://hub.example", InMemoryCredentialStore())
        }
    }

    // ------------------------------------------------------------ ApiError --

    @Test
    fun `409 session_inactive maps to ApiError with code`() {
        server.enqueue(
            MockResponse().setResponseCode(409)
                .setBody("""{"error":"Session is inactive","code":"session_inactive"}""")
        )

        val error = assertFailsWith<ApiError> { runBlocking { session.api.abortSession("s1") } }
        assertEquals(409, error.status)
        assertEquals("session_inactive", error.code)
        assertEquals("""{"error":"Session is inactive","code":"session_inactive"}""", error.body)
    }

    @Test
    fun `503 rpc_target_missing maps to ApiError with code`() {
        server.enqueue(
            MockResponse().setResponseCode(503)
                .setBody("""{"error":"RPC handler unregistered","code":"rpc_target_missing"}""")
        )

        val error = assertFailsWith<ApiError> { runBlocking { session.api.getSlashCommands("s1") } }
        assertEquals(503, error.status)
        assertEquals("rpc_target_missing", error.code)
    }

    @Test
    fun `code falls back to the error string when absent`() {
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"Session not found"}"""))

        val error = assertFailsWith<ApiError> { runBlocking { session.api.getSession("gone") } }
        assertEquals(404, error.status)
        assertEquals("Session not found", error.code)
    }

    @Test
    fun `non-json error bodies keep a null code`() {
        server.enqueue(MockResponse().setResponseCode(500).setBody("boom"))

        val error = assertFailsWith<ApiError> { runBlocking { session.api.getMachines() } }
        assertEquals(500, error.status)
        assertNull(error.code)
        assertEquals("boom", error.body)
    }

    // ------------------------------------------------------ request shapes --

    @Test fun `Codex implementation uses a dedicated endpoint and exact plan id`() = runBlocking {
        server.enqueue(ok("""{"ok":true}"""))
        session.api.implementCodexPlan("session/1", "plan:thread:turn:item")
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/sessions/session%2F1/codex/plan/implement", request.path)
        assertEquals("Bearer $jwt", request.getHeader("Authorization"))
        assertEquals("""{"planId":"plan:thread:turn:item"}""", request.body.readUtf8())
    }

    @Test fun `model error actions post the event id and throw on a refusal`() = runBlocking {
        for ((bridge, action) in listOf(true to "bridge", false to "acknowledge")) {
            server.enqueue(ok("""{"ok":true}"""))
            session.api.resolveModelError("s/1", "evt", bridge)
            val request = server.takeRequest()
            assertEquals("/api/sessions/s%2F1/model-error/$action", request.path)
            assertEquals("""{"eventId":"evt"}""", request.body.readUtf8())
        }
        server.enqueue(MockResponse().setResponseCode(409).setBody("""{"ok":false,"reason":"prompt_in_flight"}"""))
        assertEquals(409, assertFailsWith<ApiError> { session.api.resolveModelError("s", "evt", true) }.status)
    }

    @Test fun `uncertain plan implementation reports its error without automatic resubmission`() = runBlocking {
        for ((status, code) in listOf(409 to "stale_plan", 409 to "unavailable", 500 to "failed", 503 to "indeterminate")) {
            server.enqueue(MockResponse().setResponseCode(status).setBody("""{"ok":false,"code":"$code","error":"Not confirmed"}"""))
            val error = assertFailsWith<ApiError> { session.api.implementCodexPlan("session", "proposal") }
            assertEquals(status, error.status)
            assertEquals(code, error.code)
        }
        assertEquals(4, server.requestCount)
    }

    @Test
    fun `messages page sends compound cursor and epoch as query params`() {
        server.enqueue(
            ok("""{"messages":[],"page":{"direction":"before","limit":200,"epoch":3,"reset":false,"hasMore":false}}""")
        )

        val response = runBlocking {
            session.api.getMessages("s1", limit = 200, beforeSeq = 120, beforeAt = 1_755_000_000_000, epoch = 3)
        }

        val request = server.takeRequest()
        val url = requireNotNull(request.requestUrl)
        assertEquals("/api/sessions/s1/messages", url.encodedPath)
        assertEquals("1755000000000", url.queryParameter("beforeAt"))
        assertEquals("120", url.queryParameter("beforeSeq"))
        assertEquals("3", url.queryParameter("epoch"))
        assertEquals("200", url.queryParameter("limit"))
        assertNull(url.queryParameter("afterSeq"))
        assertNull(url.queryParameter("untilSeq"))
        assertEquals(3L, response.page.epoch)
        assertEquals(false, response.page.reset)
    }

    @Test
    fun `path params are percent-encoded`() {
        server.enqueue(
            ok("""{"session":{"id":"a/b","namespace":"default","seq":1,"createdAt":1,"updatedAt":1,"active":true,"metadataVersion":0,"agentStateVersion":0,"thinking":false,"thinkingAt":0}}""")
        )

        runBlocking { session.api.getSession("a/b") }
        assertEquals("/api/sessions/a%2Fb", server.takeRequest().path)
    }

    @Test
    fun `send message body carries deliveryMode steer and omits absent fields`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking {
            session.api.sendMessage(
                "s1",
                SendMessageRequest(text = "fix it", localId = "local-1", deliveryMode = "steer"),
            )
        }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/messages", request.path)
        assertEquals("POST", request.method)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals(
            buildJsonObject {
                put("text", "fix it")
                put("localId", "local-1")
                put("deliveryMode", "steer")
            },
            body,
            "null fields (attachments/scheduledAt) must be omitted, not sent as null",
        )
    }

    @Test
    fun `send message body carries scheduledAt as epoch millis`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking {
            session.api.sendMessage(
                "s1",
                SendMessageRequest(
                    text = "later",
                    localId = "local-2",
                    deliveryMode = "queue",
                    scheduledAt = 1_761_400_200_000L,
                ),
            )
        }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/messages", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals(
            buildJsonObject {
                put("text", "later")
                put("localId", "local-2")
                put("deliveryMode", "queue")
                put("scheduledAt", 1_761_400_200_000L)
            },
            body,
            "a scheduled send rides the wire as an epoch-millis number",
        )
    }

    @Test
    fun `fork conversation omits messageLocalId for the current head`() {
        server.enqueue(ok("""{"sessionId":"s2"}"""))

        val response = runBlocking { session.api.forkConversation("s1", messageLocalId = null) }

        assertEquals("s2", response.sessionId)
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/fork", request.path)
        assertEquals("POST", request.method)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertNull(body["messageLocalId"], "null messageLocalId must be omitted (web sends {})")
    }

    @Test
    fun `fork conversation at a boundary carries the messageLocalId`() {
        server.enqueue(ok("""{"sessionId":"s3"}"""))

        runBlocking { session.api.forkConversation("s1", messageLocalId = "lm-1") }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/fork", request.path)
        assertEquals("POST", request.method)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("lm-1", body.getValue("messageLocalId").jsonPrimitive.content)
    }

    @Test
    fun `rewind conversation posts the boundary messageLocalId`() {
        server.enqueue(ok("""{"success":true}"""))

        val response = runBlocking { session.api.rewindConversation("s1", messageLocalId = "lm-1") }

        assertTrue(response.success)
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/rewind", request.path)
        assertEquals("POST", request.method)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("lm-1", body.getValue("messageLocalId").jsonPrimitive.content)
    }

    @Test
    fun `rewind fork-safe ambiguity surfaces the machine code`() {
        server.enqueue(
            MockResponse().setResponseCode(409)
                .setBody("""{"error":"Native boundary is ambiguous","code":"ambiguous_native_boundary_fork_safe"}""")
        )

        val error = assertFailsWith<ApiError> { runBlocking { session.api.rewindConversation("s1", "lm-1") } }
        assertEquals(409, error.status)
        assertEquals("ambiguous_native_boundary_fork_safe", error.code)
    }

    @Test
    fun `upload posts json base64 (not multipart) and yields the hub path`() {
        server.enqueue(ok("""{"success":true,"path":"/tmp/uploads/shot.jpg"}"""))

        val response = runBlocking {
            session.api.uploadFile("s1", "shot.jpg", "QUJDRA==", "image/jpeg")
        }

        assertTrue(response.success)
        assertEquals("/tmp/uploads/shot.jpg", response.path)
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/upload", request.path)
        assertEquals("POST", request.method)
        assertTrue(request.getHeader("Content-Type")!!.startsWith("application/json"))
        assertEquals(
            buildJsonObject {
                put("filename", "shot.jpg")
                put("content", "QUJDRA==")
                put("mimeType", "image/jpeg")
            },
            Json.parseToJsonElement(request.body.readUtf8()).jsonObject,
        )
    }

    @Test
    fun `delete upload posts the path`() {
        server.enqueue(ok("""{"success":true}"""))

        val response = runBlocking { session.api.deleteUpload("s1", "/tmp/uploads/shot.jpg") }

        assertTrue(response.success)
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/upload/delete", request.path)
        assertEquals(
            buildJsonObject { put("path", "/tmp/uploads/shot.jpg") },
            Json.parseToJsonElement(request.body.readUtf8()).jsonObject,
        )
    }

    @Test
    fun `approve body supports nested answers`() {
        server.enqueue(ok("""{"ok":true}"""))

        val answers = buildJsonObject {
            put("q1", buildJsonObject { putJsonArray("answers") { add("yes") } })
        }
        runBlocking {
            session.api.approvePermission(
                "s1",
                "req-9",
                ApprovePermissionRequest(decision = "approved", answers = answers),
            )
        }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/permissions/req-9/approve", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("approved", body.getValue("decision").jsonPrimitive.content)
        val nested = body.getValue("answers").jsonObject.getValue("q1").jsonObject
        assertEquals("yes", nested.getValue("answers").jsonArray.single().jsonPrimitive.content)
        assertNull(body["mode"])
        assertNull(body["allowTools"])
    }

    @Test
    fun `deny without a decision sends an empty object`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking { session.api.denyPermission("s1", "req-9") }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/permissions/req-9/deny", request.path)
        assertEquals("{}", request.body.readUtf8())
    }

    @Test
    fun `clearing the model sends an explicit json null`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking { session.api.setModel("s1", model = null) }

        assertEquals(JsonNull, lastRequestBody().getValue("model"))
    }

    @Test
    fun `provider model variant sends the object form`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking { session.api.setModel("s1", provider = "anthropic", modelId = "claude-4") }

        val model = lastRequestBody().getValue("model").jsonObject
        assertEquals("anthropic", model.getValue("provider").jsonPrimitive.content)
        assertEquals("claude-4", model.getValue("modelId").jsonPrimitive.content)
    }

    @Test
    fun `spawn posts to the machine and decodes type-discriminated errors`() {
        server.enqueue(ok("""{"type":"error","message":"No such directory"}"""))

        val response = runBlocking {
            session.api.spawnSession("m1", SpawnSessionRequest(directory = "/work", agent = "claude", yolo = false))
        }

        val request = server.takeRequest()
        assertEquals("/api/machines/m1/spawn", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("/work", body.getValue("directory").jsonPrimitive.content)
        assertEquals("claude", body.getValue("agent").jsonPrimitive.content)
        assertEquals("error", response.type)
        assertEquals("No such directory", response.message)
    }

    @Test
    fun `machine codex models decode and rpc_target_missing surfaces as coded ApiError`() {
        server.enqueue(
            ok(
                """{"success":true,"models":[{"id":"gpt-5.2-codex","displayName":"GPT-5.2 Codex","isDefault":true,"supportedReasoningEfforts":["low","high"],"serviceTiers":["standard","fast"]}]}"""
            )
        )

        val response = runBlocking { session.api.getMachineCodexModels("m1") }
        assertEquals("/api/machines/m1/codex-models", server.takeRequest().path)
        assertTrue(response.success)
        val model = response.models!!.single()
        assertEquals("gpt-5.2-codex", model.id)
        assertTrue(model.isDefault)
        assertContentEquals(listOf("standard", "fast"), model.serviceTiers)

        // Runner without the machine RPC: 503 + code (the create form hides the picker).
        server.enqueue(
            MockResponse()
                .setResponseCode(503)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"success":false,"error":"no rpc","code":"rpc_target_missing"}""")
        )
        val error = assertFailsWith<ApiError> {
            runBlocking { session.api.getMachineCodexModels("m1") }
        }
        assertEquals(503, error.status)
        assertEquals("rpc_target_missing", error.code)
    }

    @Test
    fun `machine grok models pass cwd and keep auto support nullable`() {
        server.enqueue(
            ok(
                """{"success":true,"availableModels":[{"modelId":"grok-4","name":"Grok 4"}],"currentModelId":"grok-4","autoPermissionModeSupported":false}"""
            )
        )

        val response = runBlocking { session.api.getMachineGrokModels("m1", "/home/dev/proj") }
        val request = server.takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/machines/m1/grok-models", request.path!!.substringBefore('?'))
        assertEquals("/home/dev/proj", request.requestUrl!!.queryParameter("cwd"))
        assertTrue(response.success)
        assertEquals(false, response.autoPermissionModeSupported)
        assertEquals("grok-4", response.availableModels!!.single().modelId)
        assertEquals("Grok 4", response.availableModels!!.single().name)
        assertEquals("grok-4", response.currentModelId)

        // Field omitted (runner never reported it): null — must never read as false.
        server.enqueue(ok("""{"success":true,"availableModels":[]}"""))
        val omitted = runBlocking { session.api.getMachineGrokModels("m1", "/cwd") }
        assertNull(omitted.autoPermissionModeSupported)
    }

    @Test
    fun `session config catalog endpoints hit their per-flavor paths and decode`() {
        server.enqueue(
            ok("""{"success":true,"options":[{"value":"low","name":"Low"},{"value":"high"}],"currentValue":"high","currentModelId":"m1","targetModelId":"m1"}""")
        )
        val opencode = runBlocking { session.api.getSessionOpencodeReasoningEffortOptions("s1") }
        assertEquals("/api/sessions/s1/opencode-reasoning-effort-options", server.takeRequest().path)
        assertTrue(opencode.success)
        assertEquals("low", opencode.options!!.first().value)
        assertEquals("Low", opencode.options!!.first().name)
        assertEquals("high", opencode.currentValue)

        server.enqueue(ok("""{"success":true,"options":[{"value":"high","name":"Think hard"}],"currentValue":null}"""))
        val grok = runBlocking { session.api.getSessionGrokReasoningEffortOptions("s1") }
        assertEquals("/api/sessions/s1/grok-reasoning-effort-options", server.takeRequest().path)
        assertEquals("Think hard", grok.options!!.single().name)
        assertNull(grok.currentValue)

        server.enqueue(ok("""{"success":true,"availableModels":[{"provider":"pi","modelId":"0.5-pro","reasoning":true}]}"""))
        val pi = runBlocking { session.api.getSessionPiModels("s1") }
        assertEquals("/api/sessions/s1/pi-models", server.takeRequest().path)
        assertEquals("0.5-pro", pi.availableModels!!.single().modelId)
        assertTrue(pi.availableModels!!.single().reasoning == true)

        server.enqueue(
            ok(
                """{"success":true,"availableModels":[{"modelId":"composer-2.5[fast=true]"}],"cliModelSkus":[{"modelId":"composer-2.5-high","name":"High"}],"currentModelId":"composer-2.5[fast=true]","parameterized":true}"""
            )
        )
        val sessionCursor = runBlocking { session.api.getSessionCursorModels("s1") }
        assertEquals("/api/sessions/s1/cursor-models", server.takeRequest().path)
        assertEquals("composer-2.5[fast=true]", sessionCursor.currentModelId)
        assertEquals("composer-2.5[fast=true]", sessionCursor.availableModels!!.single().modelId)
        assertEquals("High", sessionCursor.cliModelSkus!!.single().name)
        assertTrue(sessionCursor.parameterized == true)

        server.enqueue(ok("""{"success":true,"availableModels":[],"cliModelSkus":[]}"""))
        runBlocking { session.api.getMachineCursorModels("m1", null) }
        assertEquals("/api/machines/m1/cursor-models", server.takeRequest().path)
    }

    @Test
    fun `service tier posts the string value`() {
        // The hub schema takes `'fast' | 'standard'` only (`null` is a 400),
        // so the parameter is non-null and nothing else is ever sent.
        server.enqueue(ok("""{"ok":true}"""))
        runBlocking { session.api.setServiceTier("s1", "fast") }
        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/service-tier", request.path)
        assertEquals(
            "fast",
            Json.parseToJsonElement(request.body.readUtf8()).jsonObject.getValue("serviceTier").jsonPrimitive.content,
        )

        server.enqueue(ok("""{"ok":true}"""))
        runBlocking { session.api.setServiceTier("s1", "standard") }
        val standard = server.takeRequest()
        assertEquals("/api/sessions/s1/service-tier", standard.path)
        assertEquals(
            "standard",
            Json.parseToJsonElement(standard.body.readUtf8()).jsonObject.getValue("serviceTier").jsonPrimitive.content,
        )
    }

    @Test
    fun `unregister device is a DELETE with a json body`() {
        server.enqueue(ok("""{"ok":true}"""))

        runBlocking { session.api.unregisterDevice("fcm-token") }

        val request = server.takeRequest()
        assertEquals("DELETE", request.method)
        assertEquals("/api/devices/register", request.path)
        assertEquals("fcm-token", Json.parseToJsonElement(request.body.readUtf8()).jsonObject.getValue("token").jsonPrimitive.content)
    }

    @Test
    fun `register device sends the persisted encryption key along with the install id`() {
        server.enqueue(ok("""{"ok":true}"""))
        val key = java.util.Base64.getEncoder().encodeToString(ByteArray(32))
        runBlocking { session.api.registerDevice(token = "FCM:MixedCase", deviceId = "install", pushKey = key) }
        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/devices/register", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("FCM:MixedCase", body.getValue("token").jsonPrimitive.content)
        assertEquals("phone", body.getValue("platform").jsonPrimitive.content)
        assertEquals("install", body.getValue("deviceId").jsonPrimitive.content)
        assertEquals(key, body.getValue("pushKey").jsonPrimitive.content)
    }

    // --------------------------------------------------- health & binaries --

    @Test
    fun `usage summary sends range and timeZone and decodes with auth`() {
        server.enqueue(
            ok(
                """
                {"range":{"from":null,"to":1755600000000},
                 "totals":{"inputTokens":10,"outputTokens":2,"cacheReadTokens":4,"cacheCreationTokens":1,
                           "totalTokens":12,"uncachedTokens":6,"requests":3,"sessions":2},
                 "daily":[],"byAgent":[],"byModel":[],"updatedAt":1755600000000}
                """.trimIndent()
            )
        )

        val summary = runBlocking { session.api.getUsageSummary(range = "all", timeZone = "Asia/Shanghai") }

        val request = server.takeRequest()
        val url = requireNotNull(request.requestUrl)
        assertEquals("/api/usage/summary", url.encodedPath)
        assertEquals("all", url.queryParameter("range"))
        assertEquals("Asia/Shanghai", url.queryParameter("timeZone"))
        assertEquals("Bearer $jwt", request.getHeader("Authorization"))
        assertNull(summary.range.from)
        assertEquals(12L, summary.totals.totalTokens)
    }

    @Test
    fun `usage quotas decode arbitrary agents and force refresh only on request`() {
        val response = """
            {"machines":[{"machineId":"m","machineName":"runner","supported":true,"accounts":[
              {"agent":"future-cli","status":"ok","available":true,"creditsLabel":"USD 10","buckets":[
                {"label":"Monthly","remainingPercent":42.75,"usedPercent":57.25,"resetsAt":1789000000000}
              ]}
            ]}]}
        """.trimIndent()
        for (refresh in listOf(false, true)) {
            server.enqueue(ok(response))
            val quotas = runBlocking { session.api.getUsageQuotas(refresh) }
            val request = server.takeRequest()
            assertEquals("/api/usage/quotas" + if (refresh) "?refresh=1" else "", request.path)
            assertEquals("Bearer $jwt", request.getHeader("Authorization"))
            val account = quotas.machines.single().accounts.single()
            assertEquals("future-cli", account.agent)
            assertEquals("USD 10", account.creditsLabel)
            assertEquals(42.75, account.buckets.single().remainingPercent)
            assertEquals(1789000000000L, account.buckets.single().resetsAt)
        }
    }

    @Test
    fun `sqlite storage usage decodes and a 403 surfaces as coded ApiError`() {
        server.enqueue(
            ok("""{"path":"/x/hapi.db","databaseBytes":100,"walBytes":20,"shmBytes":4,"totalBytes":124}""")
        )
        val storage = runBlocking { session.api.getSqliteStorageUsage() }
        assertEquals("/api/storage/sqlite", server.takeRequest().path)
        assertEquals(124L, storage.totalBytes)

        server.enqueue(
            MockResponse().setResponseCode(403)
                .setBody("""{"error":"Storage usage is only available to the hub owner"}""")
        )
        val error = assertFailsWith<ApiError> { runBlocking { session.api.getSqliteStorageUsage() } }
        assertEquals(403, error.status)
    }

    @Test
    fun `health is fetched without an authorization header`() {
        server.enqueue(ok("""{"status":"ok","protocolVersion":1,"capabilities":{"titleSuggestion":true,"brandNew":true}}"""))

        val health = runBlocking { session.api.health() }

        val request = server.takeRequest()
        assertEquals("/health", request.path)
        assertNull(request.getHeader("Authorization"))
        assertEquals(1, health.protocolVersion)
        assertEquals(true, health.capabilities?.titleSuggestion)
    }

    @Test
    fun `generated images return raw bytes and mime type`() {
        val bytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A)
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "image/png")
                .setHeader("ETag", "\"img-1\"")
                .setBody(Buffer().write(bytes))
        )

        val image = runBlocking { session.api.getGeneratedImage("s1", "img-1") }

        assertEquals("/api/sessions/s1/generated-images/img-1", server.takeRequest().path)
        assertContentEquals(bytes, image.bytes)
        assertEquals("image/png", image.mimeType)
    }

    @Test
    fun `rename machine patches the display name and an empty string clears it`() {
        server.enqueue(ok("{}"))

        runBlocking { session.api.renameMachine("m1", "Laptop") }

        val request = server.takeRequest()
        assertEquals("PATCH", request.method)
        assertEquals("/api/machines/m1", request.path)
        assertEquals("""{"displayName":"Laptop"}""", request.body.readUtf8())

        // Empty display name = clear the custom name back to the hostname.
        server.enqueue(ok("{}"))
        runBlocking { session.api.renameMachine("m1", "") }
        assertEquals("""{"displayName":""}""", server.takeRequest().body.readUtf8())
    }

    @Test
    fun `transcription providers decode from the discovery endpoint`() {
        server.enqueue(
            ok(
                """{"providers":[
                    {"id":"openai","label":"OpenAI","modes":["standard","realtime"]},
                    {"id":"browser-local","label":"Browser on-device","modes":["realtime"]}
                ]}"""
            )
        )

        val result = runBlocking { session.api.getTranscriptionProviders() }

        assertEquals("/api/voice/transcription/providers", server.takeRequest().path)
        assertEquals(listOf("openai", "browser-local"), result.providers.map { it.id })
        assertEquals(listOf("standard", "realtime"), result.providers.first().modes)
        assertEquals("OpenAI", result.providers.first().label)
    }

    @Test
    fun `transcription helper posts multipart form data`() {
        server.enqueue(ok("""{"text":"hello world","language":"en"}"""))

        val result = runBlocking {
            session.api.transcribeVoice(
                audio = byteArrayOf(1, 2, 3),
                filename = "clip.m4a",
                mimeType = "audio/mp4",
                provider = "openai",
                language = "en-US",
            )
        }

        val request = server.takeRequest()
        assertEquals("/api/voice/transcription", request.path)
        assertTrue(request.getHeader("Content-Type")!!.startsWith("multipart/form-data"))
        val raw = request.body.readUtf8()
        assertTrue("""name="file"; filename="clip.m4a"""" in raw)
        assertTrue("""name="provider"""" in raw && "openai" in raw)
        assertTrue("""name="mode"""" in raw && "standard" in raw)
        assertTrue("""name="language"""" in raw && "en-US" in raw)
        assertEquals("hello world", result.text)
        assertEquals("en", result.language)
    }

    @Test
    fun `session file read sends the path and the byte cap as query params`() {
        server.enqueue(ok("""{"success":true,"content":"AQID","size":3,"modified":1700000000000}"""))

        val result = runBlocking { session.api.readSessionFile("s1", "docs/shot.png", maxBytes = 10L * 1024 * 1024) }

        val request = server.takeRequest()
        assertEquals("/api/sessions/s1/file?path=docs%2Fshot.png&maxBytes=10485760", request.path)
        assertEquals("AQID", result.content)
        assertEquals(3L, result.size)
    }

    @Test
    fun `session file read without a cap omits maxBytes`() {
        server.enqueue(ok("""{"success":true,"content":"AQID","size":3}"""))

        runBlocking { session.api.readSessionFile("s1", "README.md") }

        assertEquals("/api/sessions/s1/file?path=README.md", server.takeRequest().path)
    }

    // --------------------------------------------------- OkHttp governance --

    @Test
    fun `HubSession configures 20s pingInterval, 16 maxRequestsPerHost, and isolates imageClient dispatcher`() {
        assertEquals(20_000, session.apiClient.pingIntervalMillis)
        assertEquals(16, session.apiClient.dispatcher.maxRequestsPerHost)
        assertTrue(
            session.apiClient.dispatcher !== session.imageClient.dispatcher,
            "imageClient must have its own Dispatcher isolated from apiClient",
        )
        assertEquals(20_000, session.imageClient.pingIntervalMillis)
        // Evicting connections must succeed without closing the session.
        session.evictConnections()
        server.enqueue(ok("""{"sessions":[]}"""))
        val res = runBlocking { session.api.getSessions() }
        assertTrue(res.sessions.isEmpty())
    }

    @Test
    fun `HapiApi assigns graded callTimeouts per endpoint tier`() {
        assertEquals(20_000, session.api.messagesClient.callTimeoutMillis)
        assertEquals(30_000, session.api.writeClient.callTimeoutMillis)
        assertEquals(120_000, session.api.archiveClient.callTimeoutMillis)
        assertTrue(session.api.archiveClient.readTimeoutMillis >= 120_000)
        assertEquals(5_000, session.api.visibilityClient.callTimeoutMillis)
        assertEquals(0, session.api.exemptClient.callTimeoutMillis)
    }

    @Test
    fun `HapiApi throws RequestTimedOutException on slow-trickle message fetch and write`() {
        val fastTimeouts = HapiCallTimeouts(
            messagesMs = 250L,
            writeMs = 250L,
            archiveMs = 2_000L,
            visibilityMs = 200L,
        )
        val fastApi = HapiApi(
            baseUrl = server.url("/"),
            client = session.apiClient,
            imageClient = session.imageClient,
            authClient = session.apiClient,
            callTimeouts = fastTimeouts,
        )

        // Slow trickle body: 1 byte every 120ms over a ~90-byte response -> readTimeout never fires,
        // but 250ms callTimeout must fire and throw RequestTimedOutException.
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "application/json")
                .setBody("""{"messages":[],"page":{"direction":"latest","limit":20,"epoch":1,"reset":false,"hasMore":false}}""")
                .throttleBody(1, 120, java.util.concurrent.TimeUnit.MILLISECONDS),
        )
        val msgTimeout = assertFailsWith<RequestTimedOutException> {
            runBlocking { fastApi.getMessages("s1", limit = 20) }
        }
        assertEquals(1L, msgTimeout.seconds)

        // Stalled write (headers delayed past writeMs=250ms) -> throws RequestTimedOutException.
        server.enqueue(
            MockResponse()
                .setHeadersDelay(1_000, java.util.concurrent.TimeUnit.MILLISECONDS)
                .setBody("""{"ok":true}"""),
        )
        val writeTimeout = assertFailsWith<RequestTimedOutException> {
            runBlocking { fastApi.abortSession("s1") }
        }
        assertEquals(1L, writeTimeout.seconds)

        // Large file upload is EXEMPT from writeMs (succeeds even when slower than 250ms).
        server.enqueue(
            MockResponse()
                .setHeadersDelay(450, java.util.concurrent.TimeUnit.MILLISECONDS)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"success":true,"path":"/tmp/a.png"}"""),
        )
        val uploaded = runBlocking {
            fastApi.uploadFile("s1", "a.png", "AAAA", "image/png")
        }
        assertTrue(uploaded.success)
        assertEquals("/tmp/a.png", uploaded.path)
    }

    @Test
    fun `uploadFile reports real-time upload progress through CountingRequestBody`() {
        server.enqueue(ok("""{"success":true,"path":"/tmp/big.bin"}"""))
        val progress = mutableListOf<Pair<Long, Long>>()
        val payload = "A".repeat(16_384)
        val response = runBlocking {
            session.api.uploadFile(
                sessionId = "s1",
                filename = "big.bin",
                contentBase64 = payload,
                mimeType = "application/octet-stream",
                onProgress = { written, total -> progress += written to total },
            )
        }
        assertTrue(response.success)
        assertTrue(progress.isNotEmpty())
        assertEquals(0L, progress.first().first)
        assertEquals(progress.last().second, progress.last().first)
        assertTrue(progress.last().second > payload.length.toLong())
    }

    @Test
    fun `early external call cancellation does not masquerade as RequestTimedOutException`() {
        server.enqueue(
            MockResponse()
                .setHeadersDelay(5, java.util.concurrent.TimeUnit.SECONDS)
                .setBody("""{"ok":true}"""),
        )
        val canceller = Thread {
            Thread.sleep(60)
            session.apiClient.dispatcher.cancelAll()
        }
        canceller.start()
        val error = assertFailsWith<java.io.IOException> {
            runBlocking { session.api.abortSession("s1") }
        }
        canceller.join()
        kotlin.test.assertFalse(
            error is RequestTimedOutException,
            "early external cancel must surface as IOException, not RequestTimedOutException",
        )
    }
}
