package app.hapi.companion.feature.sessions

import app.hapi.data.api.ApiError
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest

/**
 * How a dialog classifies a refusal from the hub (web `apiErrorMessage`,
 * `DeleteSessionDialog`, `deleteSessionError.ts`), and [runOnScope]'s
 * isolation from a dialog leaving composition mid-flight.
 */
class DialogFailuresTest {

    @Test
    fun `apiErrorMessage unwraps hub JSON error, falls back to code then fallback`() {
        val withJson = ApiError(500, code = "internal", body = """{"error":"Directory is busy"}""")
        assertEquals("Directory is busy", apiErrorMessage(withJson, "fallback"))

        val withCodeOnly = ApiError(409, code = "session_busy", body = "not json")
        assertEquals("session_busy", apiErrorMessage(withCodeOnly, "fallback"))

        val withUnparseableBody = ApiError(400, code = null, body = "not json")
        assertEquals("fallback", apiErrorMessage(withUnparseableBody, "fallback"))

        assertEquals("boom", apiErrorMessage(IllegalStateException("boom"), "fallback"))
        assertEquals("fallback", apiErrorMessage(IllegalStateException(), "fallback"))
    }

    @Test
    fun `dialogRefusal separates an unreachable hub from a hub or client sentence`() {
        assertEquals(DialogRefusal.HubUnreachable, dialogRefusal(IOException("reset")))
        assertEquals(
            DialogRefusal.Said("Session is busy"),
            dialogRefusal(ApiError(409, body = """{"error":"Session is busy"}""")),
        )
        assertEquals(DialogRefusal.Said(""), dialogRefusal(ApiError(500, body = "plain text")))
    }

    /** A switch `POST /sessions/:id/model` refused with `model_unavailable`, as the hub's route writes it (`web/routes/sessions.ts`). */
    private fun refusedSwitch(reasonCode: String?): DialogRefusal = configChangeRefusal(
        ApiError(
            status = 409,
            code = "model_unavailable",
            body = "{\"error\":\"This model cannot be used on this machine (${reasonCode ?: "unknown"})\",\"code\":\"model_unavailable\"" +
                (reasonCode?.let { ",\"reasonCode\":\"$it\"" } ?: "") + "}",
        ),
    )

    @Test
    fun `a model switch the hub refused is known by the hub's reason code, to be said in the page's words`() {
        for (reasonCode in listOf(
            "machine-offline", "machine-old-runner", "session-started-before-catalog", "session-started-locally",
            "no-key", "not-mounted", "made-up-reason",
        )) {
            assertEquals(DialogRefusal.ModelUnavailable(reasonCode), refusedSwitch(reasonCode), reasonCode)
        }
        // Without a reason code the page says its general sentence; as the hub's route builds it (`ApiError.from`).
        assertEquals(DialogRefusal.ModelUnavailable(null), refusedSwitch(null))
        assertEquals(
            DialogRefusal.ModelUnavailable("machine-offline"),
            configChangeRefusal(ApiError.from(409, """{"error":"This model cannot be used on this machine (machine-offline)","code":"model_unavailable","reasonCode":"machine-offline"}""")),
        )
    }

    @Test
    fun `any other refusal of a settings change is read as before`() {
        assertEquals(
            DialogRefusal.Said("Session is busy"),
            configChangeRefusal(ApiError(409, code = "session_active", body = """{"error":"Session is busy"}""")),
        )
        assertEquals(DialogRefusal.Said(""), configChangeRefusal(ApiError(500, body = "not json")))
        assertEquals(DialogRefusal.HubUnreachable, configChangeRefusal(IOException("reset")))
        // Not the hub's to answer: whatever the line said of it.
        assertEquals(DialogRefusal.Said("boom"), configChangeRefusal(IllegalStateException("boom")))
    }

    @Test
    fun `deleteRefusal tells live attached jobs, generic job conflicts and active sessions apart`() {
        val liveJob = ApiError(
            status = 409,
            code = "attached_job_running",
            body = """{"code":"attached_job_running","job":{"label":"Nightly import"},"error":"Cannot delete a session while an attached job is running."}""",
        )
        assertEquals(DialogRefusal.LiveJob("Nightly import"), deleteRefusal(liveJob))

        val unnamedJob = ApiError(
            status = 409,
            code = "attached_job_running",
            body = """{"code":"attached_job_running","error":"Cannot delete a session while an attached job is running."}""",
        )
        assertEquals(DialogRefusal.AttachedJobConflict, deleteRefusal(unnamedJob))

        // The job route's own name for the same refusal (`DELETE .../jobs/:key`): one vocabulary,
        // so the dialog says the live meter rather than a run-generation mismatch.
        val liveMeterJobRoute = ApiError(
            status = 409,
            code = "attached_job_live",
            body = """{"code":"attached_job_live","job":{"label":"Nightly import"},"error":"attached job is live"}""",
        )
        assertEquals(DialogRefusal.LiveJob("Nightly import"), deleteRefusal(liveMeterJobRoute))

        val uncodedJobConflict = ApiError(
            status = 409,
            body = """{"error":"Cannot delete a session while an attached job is running"}""",
        )
        assertEquals(DialogRefusal.AttachedJobConflict, deleteRefusal(uncodedJobConflict))

        val stillActive = ApiError(
            status = 409,
            code = "session_active",
            body = """{"code":"session_active","error":"Cannot delete active session. Archive it first."}""",
        )
        assertEquals(DialogRefusal.SessionActive, deleteRefusal(stillActive))

        assertEquals(DialogRefusal.HubUnreachable, deleteRefusal(IOException("offline")))
        assertEquals(
            DialogRefusal.Said("Disk full"),
            deleteRefusal(ApiError(500, body = """{"error":"Disk full"}""")),
        )
    }

    @Test
    fun `runOnScope finishes its work and does not leak exceptions when the caller leaves`() = runTest {
        val owner = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val gate = CompletableDeferred<Unit>()
            var settled = false
            val waiter = launch(start = CoroutineStart.UNDISPATCHED) {
                runOnScope(owner) {
                    gate.await()
                    settled = true
                    throw IllegalStateException("late failure")
                }
            }
            // The dialog leaves before the hub answers.
            waiter.cancel()
            assertFalse(settled)

            // The hub answers after the dialog has gone: the store settles and the owner stays alive.
            gate.complete(Unit)
            assertTrue(settled)

            // Synchronous failures still propagate to an awaiting caller without hurting the owner.
            val thrown = runCatching {
                runOnScope(owner) { throw ApiError(500, body = """{"error":"nope"}""") }
            }.exceptionOrNull()
            assertIs<ApiError>(thrown)

            // If the owner closes while awaited, awaiting cancels rather than hanging.
            val stuck = CompletableDeferred<Unit>()
            val pending = launch {
                val caught = runCatching { runOnScope(owner) { stuck.await() } }.exceptionOrNull()
                assertIs<CancellationException>(caught)
            }
            owner.cancel()
            pending.join()
        } finally {
            owner.cancel()
        }
    }
}
