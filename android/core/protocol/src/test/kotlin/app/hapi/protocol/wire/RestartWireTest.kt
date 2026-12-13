package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The P6p restart payloads: what a restart of many answers (202 + the run to
 * watch), what a run says of itself while it goes, and the `runId` a
 * "one is already running" 409 points at. The shapes are the hub's own
 * (`hub/src/web/routes/maintenance.ts`, `hub/src/sync/restartPlan.ts`).
 */
class RestartWireTest {

    @Test
    fun `a started run decodes with the status it came back in`() {
        val started = HapiJson.decodeFromString<SessionRestartRunStarted>(
            """{"runId":"run-7","status":"running","plan":{"counts":{"total":3}},"counts":{"total":3}}""",
        )
        assertEquals("run-7", started.runId)
        assertEquals(SessionRestartRunStates.RUNNING, started.status)
    }

    @Test
    fun `a run decodes its totals, its finished stamp and one result per session`() {
        val run = HapiJson.decodeFromString<SessionRestartRun>(
            """
            {"runId":"run-7","state":"running","total":3,"done":1,"startedAt":1700000000000,
             "results":[
               {"sessionId":"s1","machineId":"m1","flavor":"dsh","status":"restarted","ms":1457,"beforeHostPid":26863,"afterHostPid":15362},
               {"sessionId":"s2","machineId":"m1","flavor":"dsh","status":"ending"},
               {"sessionId":"s3","machineId":"m2","flavor":"dsh","status":"skipped","reason":"machine_offline"}
             ]}
            """.trimIndent(),
        )
        assertEquals(3, run.total)
        assertEquals(1, run.done)
        assertEquals(1700000000000L, run.startedAt)
        assertNull(run.finishedAt)
        assertTrue(run.isRunning)
        assertEquals("s2", run.current?.sessionId)
        assertEquals(26863L, run.results.first().beforeHostPid)
        // A skip's reason is its gate: the plan named the same word before the run started.
        assertEquals("machine_offline", run.results[2].gate)
        assertTrue(run.failed.isEmpty())
    }

    @Test
    fun `a run that ended is not running, and says how it ended`() {
        for ((state, stage) in listOf(
            SessionRestartRunStates.DONE to SessionRestartRunStates.DONE,
            SessionRestartRunStates.CANCELLED to SessionRestartRunStates.CANCELLED,
            SessionRestartRunStates.TIMED_OUT to SessionRestartRunStates.TIMED_OUT,
        )) {
            val run = HapiJson.decodeFromString<SessionRestartRun>(
                """{"runId":"r","state":"$state","total":0,"done":0,"startedAt":1,"finishedAt":2,"results":[]}""",
            )
            assertEquals(state, stage)
            assertEquals(false, run.isRunning)
            assertEquals(2L, run.finishedAt)
        }
    }

    @Test
    fun `the failed sessions are the ones a retry names`() {
        val run = HapiJson.decodeFromString<SessionRestartRun>(
            """
            {"runId":"r","state":"done","total":2,"done":2,"startedAt":1,"results":[
              {"sessionId":"a","machineId":"m","flavor":"dsh","status":"failed","reason":"the process did not answer"},
              {"sessionId":"b","machineId":"m","flavor":"dsh","status":"skipped","code":"busy_turn"}
            ]}
            """.trimIndent(),
        )
        assertEquals(listOf("a"), run.failed.map { it.sessionId })
    }

    @Test
    fun `the current run of a namespace is null when none is going`() {
        assertNull(HapiJson.decodeFromString<SessionRestartCurrentRun>("""{"current":null}""").current)
        val running = HapiJson.decodeFromString<SessionRestartCurrentRun>(
            """{"current":{"runId":"run-9","state":"running","total":1,"done":0,"startedAt":1,"results":[]}}""",
        )
        assertEquals("run-9", running.current?.runId)
        assertTrue(running.current!!.isRunning)
    }

    @Test
    fun `a restart of one session decodes the outcome and the hub's code`() {
        val restarted = HapiJson.decodeFromString<SessionRestartResponse>(
            """{"ok":true,"outcome":"restarted","ms":1457,"beforeHostPid":1,"afterHostPid":2}""",
        )
        assertEquals(SessionRestartOutcomes.RESTARTED, restarted.outcome)
        assertEquals(1457L, restarted.ms)
        val skipped = HapiJson.decodeFromString<SessionRestartResponse>(
            """{"ok":false,"outcome":"skipped","reason":"A turn is in flight in it","code":"busy_turn"}""",
        )
        assertEquals(SessionRestartOutcomes.SKIPPED, skipped.outcome)
        assertEquals("busy_turn", skipped.code)
    }

    @Test
    fun `the run_in_progress body names the run to take up`() {
        assertEquals(
            "run-3",
            sessionRestartRunIdInProgress(
                """{"error":"A restart of every session is already running","code":"run_in_progress","runId":"run-3"}""",
            ),
        )
        // A refusal that names no readable run is no run to take up.
        assertNull(sessionRestartRunIdInProgress("""{"error":"already running","code":"run_in_progress"}"""))
        assertNull(sessionRestartRunIdInProgress("""{"error":"already running","code":"run_in_progress","runId":""}"""))
        assertNull(sessionRestartRunIdInProgress("not json"))
        assertNull(sessionRestartRunIdInProgress(null))
    }

    @Test
    fun `the plan's twenty reasons are the words a page has for a skip`() {
        // `hub/src/sync/restartPlan.ts` `RestartSkipReason`: 19 gates plus the web's own `not_idle`.
        assertEquals(20, SessionRestartCodes.SKIP_CODES.size)
        assertEquals(
            setOf(
                "archived", "busy_turn", "machine_offline", "not_dsh", "not_runner_started", "not_running",
                "runner_not_on_installed_build", "session_job_running", "stop_in_flight", "pty", "shared_process",
                "no_resume_target", "agent_request_pending", "derived_tool_work", "history_action_in_flight",
                "archived_fork_pending", "opencode_rewind_pending", "runner_build_changed", "over_cap", "not_idle",
            ),
            SessionRestartCodes.SKIP_CODES,
        )
        // A machine's missing permission is its own sentence (it names the machine), not one of the twenty.
        assertTrue(SessionRestartCodes.PERMISSION_NEEDED !in SessionRestartCodes.SKIP_CODES)
    }

    @Test
    fun `a restart-all request says only what it was given`() {
        val scoped = HapiJson.encodeToString(
            SessionRestartAllRequest(machineIds = listOf("m1"), includeBusy = true),
        )
        assertEquals("""{"machineIds":["m1"],"includeBusy":true}""", scoped)
        assertEquals("{}", HapiJson.encodeToString(SessionRestartAllRequest()))
    }
}
