package app.hapi.data.api

import app.hapi.data.HubSession
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import app.hapi.data.base64Url
import app.hapi.protocol.wire.SessionRestartAllRequest
import app.hapi.protocol.wire.SessionRestartRequest
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer

/**
 * P6p: the five restart endpoints against MockWebServer — the 202 a run is
 * started with, the 409 that names the run already going, the 403 that only
 * the owner is answered with, and the reads a page polls a run through
 * (`hub/src/web/routes/maintenance.ts`, web `web/src/api/client.ts:2030-2070`).
 */
class HapiApiSessionRestartTest {
    private fun credential(expSeconds: Long): String =
        "e30." + base64Url("""{"uid":1,"ns":"default","exp":$expSeconds}""") + ".x"


    private lateinit var server: MockWebServer
    private lateinit var session: HubSession

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        val hubUrl = server.url("/").toString().removeSuffix("/")
        val store = InMemoryCredentialStore()
        store.set(HubCredentials(hubUrl, "credential", null, credential(4_000_000_000)))
        session = HubSession(server.url("/"), store)
    }

    @AfterTest
    fun tearDown() {
        session.close()
        server.shutdown()
    }

    private fun response(body: String, status: Int = 200) = MockResponse()
        .setResponseCode(status)
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    @Test
    fun `a restart-all posts its scope and reads the 202 as the run to watch`() {
        server.enqueue(
            response(
                """{"runId":"run-1","status":"running","plan":{"counts":{"total":3}},"counts":{"total":3}}""",
                status = 202,
            ),
        )

        val started = runBlocking {
            session.api.runSessionRestartAll(SessionRestartAllRequest(machineIds = listOf("m1"), includeBusy = true))
        }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/maintenance/sessions/restart-all", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        assertEquals("m1", body.getValue("machineIds").let { it.toString() }.trim('[', ']', '"'))
        assertTrue(body.getValue("includeBusy").jsonPrimitive.content.toBoolean())
        // What was not asked for is not on the wire: the hub reads an absent key as "everything".
        assertNull(body["sessionIds"])
        assertNull(body["dryRun"])
        assertEquals("run-1", started.runId)
        assertEquals("running", started.status)
    }

    @Test
    fun `a second restart-all is a 409 that names the run already going`() {
        server.enqueue(
            response(
                """{"error":"A restart of every session is already running","code":"run_in_progress","runId":"run-4"}""",
                status = 409,
            ),
        )

        val refusal = assertFailsWith<ApiError> {
            runBlocking { session.api.runSessionRestartAll() }
        }

        assertEquals(409, refusal.status)
        assertEquals("run_in_progress", refusal.code)
        // The page takes that run up instead of telling the operator the click failed.
        assertEquals("run-4", sessionRestartRunInProgressId(refusal))
    }

    @Test
    fun `someone who is not the hub's owner is refused with the owner-only 403`() {
        server.enqueue(
            response(
                """{"error":"Restarting every session is only available to the hub owner","code":"namespace_forbidden"}""",
                status = 403,
            ),
        )

        val refusal = assertFailsWith<ApiError> { runBlocking { session.api.runSessionRestartAll() } }

        assertEquals(403, refusal.status)
        assertEquals("namespace_forbidden", refusal.code)
        assertTrue(isSessionRestartOwnerOnly(refusal))
        // A run in progress is a different refusal, and not the owner's gate.
        assertNull(sessionRestartRunInProgressId(refusal))
    }

    @Test
    fun `the run of the moment is asked for and decoded`() {
        server.enqueue(response("""{"current":null}"""))
        assertNull(runBlocking { session.api.getCurrentSessionRestartRun() })
        assertEquals("/api/maintenance/sessions/restart-all", server.takeRequest().path)

        server.enqueue(
            response(
                """{"current":{"runId":"run-2","state":"running","total":2,"done":1,"startedAt":10,"results":[
                     {"sessionId":"s1","machineId":"m1","flavor":"dsh","status":"restarted"},
                     {"sessionId":"s2","machineId":"m1","flavor":"dsh","status":"queued"}]}}""",
            ),
        )
        val current = runBlocking { session.api.getCurrentSessionRestartRun() }
        assertEquals("run-2", current?.runId)
        assertEquals(2, current?.total)
        assertEquals("m1", current?.results?.first()?.machineId)
    }

    @Test
    fun `one run is read by id, and a run the hub dropped is a 404`() {
        server.enqueue(
            response(
                """{"runId":"run-2","state":"done","total":1,"done":1,"startedAt":10,"finishedAt":20,
                   "results":[{"sessionId":"s1","machineId":"m1","flavor":"dsh","status":"skipped","code":"busy_turn"}]}""",
            ),
        )
        val run = runBlocking { session.api.getSessionRestartRun("run-2") }
        assertEquals("/api/maintenance/sessions/restart-all/run-2", server.takeRequest().path)
        assertEquals("done", run.state)
        assertEquals("busy_turn", run.results.single().gate)

        server.enqueue(response("""{"error":"Run not found","code":"run_not_found"}""", status = 404))
        val missing = assertFailsWith<ApiError> { runBlocking { session.api.getSessionRestartRun("gone") } }
        assertEquals(404, missing.status)
        assertTrue(isSessionRestartRunNotFound(missing))
    }

    @Test
    fun `cancelling a run posts an empty body and answers cancelling`() {
        server.enqueue(response("""{"cancelling":true}"""))

        val answer = runBlocking { session.api.cancelSessionRestartRun("run-2") }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/maintenance/sessions/restart-all/run-2/cancel", request.path)
        assertEquals("{}", request.body.readUtf8())
        assertTrue(answer.cancelling)
    }

    @Test
    fun `cancelling a run that already ended is the 409 run_not_running`() {
        server.enqueue(response("""{"error":"Run is not running","code":"run_not_running"}""", status = 409))

        val refusal = assertFailsWith<ApiError> { runBlocking { session.api.cancelSessionRestartRun("run-2") } }

        assertEquals(409, refusal.status)
        assertTrue(isSessionRestartRunNotRunning(refusal))
        assertFalse(isSessionRestartPollFatal(refusal))
    }

    @Test
    fun `a restart of one session sends it on its own way and decodes what came of it`() {
        server.enqueue(
            response("""{"ok":true,"outcome":"restarted","ms":1457,"beforeHostPid":26863,"afterHostPid":15362}"""),
        )

        val restarted = runBlocking { session.api.restartSession("s1", SessionRestartRequest(includeBusy = true)) }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/sessions/s1/restart", request.path)
        assertEquals("true", Json.parseToJsonElement(request.body.readUtf8()).jsonObject.getValue("includeBusy").jsonPrimitive.content)
        assertEquals("restarted", restarted.outcome)
        assertEquals(15362L, restarted.afterHostPid)

        // A session left alone is answered with its code, not as a failure.
        server.enqueue(
            response("""{"ok":false,"outcome":"skipped","reason":"A turn is in flight in it","code":"busy_turn"}""", status = 409),
        )
        val skipped = assertFailsWith<ApiError> { runBlocking { session.api.restartSession("s1") } }
        assertEquals(409, skipped.status)
        assertEquals(1, skipped.body?.let { body -> Regex("\"outcome\":\"skipped\"").findAll(body).count() })
    }

    @Test
    fun `a hub with the restart switch off answers 503, which no second poll improves`() {
        server.enqueue(
            response("""{"error":"Session restart is disabled","code":"restart_disabled"}""", status = 503),
        )

        val refusal = assertFailsWith<ApiError> { runBlocking { session.api.getSessionRestartRun("run-2") } }

        assertEquals(503, refusal.status)
        assertTrue(isSessionRestartPollFatal(refusal))
    }

    @Test
    fun `a dry run asks for the plan and reads the counts and the stale records it named`() {
        server.enqueue(
            response(
                """
                {
                  "plan": {
                    "decisions": [
                      { "sessionId": "s1", "machineId": "m1", "status": "queued", "jobStale": true,
                        "staleJob": { "jobKey": "batch.001", "runId": "r7", "startedAt": 1000, "heartbeatAt": 2000 } },
                      { "sessionId": "s2", "machineId": "m1", "status": "skipped", "reason": "busy_turn" }
                    ],
                    "truncated": false
                  },
                  "counts": { "total": 2, "queued": 1, "skipped": 1, "byReason": { "busy_turn": 1 }, "staleJobs": 1 }
                }
                """.trimIndent(),
            ),
        )

        val counts = runBlocking {
            session.api.previewSessionRestartAll(SessionRestartAllRequest(machineIds = listOf("m1")))
        }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/maintenance/sessions/restart-all", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        // Nothing is started: the one thing this ask says that a start does not is `dryRun`.
        assertEquals("true", body.getValue("dryRun").jsonPrimitive.content)
        assertEquals("1", counts.queued.toString())
        assertEquals(1, counts.staleJobsOrNull)
        // One answer carries both the number and the records: a clear cannot name a row the plan did not list.
        assertEquals(
            listOf(app.hapi.protocol.wire.SessionRestartStaleJob("s1", "batch.001", "r7", 1000, 2000)),
            counts.staleMeters,
        )
    }

    @Test
    fun `a stale record is cleared by the whole record the plan named`() {
        server.enqueue(response("""{"ok":true}"""))

        runBlocking {
            session.api.clearRestartStaleJob(
                "s1",
                app.hapi.protocol.wire.SessionRestartStaleJob("s1", "batch.001", "r7", 1000, 2000),
            )
        }

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/sessions/s1/jobs/batch.001/clear-stale", request.path)
        val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
        // The hub compares all three with the row it holds, and refuses one that moved rather than removing it.
        assertEquals("r7", body.getValue("runId").jsonPrimitive.content)
        assertEquals("1000", body.getValue("startedAt").jsonPrimitive.content)
        assertEquals("2000", body.getValue("heartbeatAt").jsonPrimitive.content)
    }

    @Test
    fun `a record the hub holds differently is its 409 saying so`() {
        server.enqueue(response("""{"error":"Job changed; check its current status.","code":"job_changed"}""", status = 409))

        val refusal = assertFailsWith<ApiError> {
            runBlocking {
                session.api.clearRestartStaleJob(
                    "s1",
                    app.hapi.protocol.wire.SessionRestartStaleJob("s1", "batch.001", null, 1000, 2000),
                )
            }
        }

        assertEquals(409, refusal.status)
        assertEquals("job_changed", refusal.code)
    }
}
