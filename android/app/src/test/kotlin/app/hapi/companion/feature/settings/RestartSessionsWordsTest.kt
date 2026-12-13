package app.hapi.companion.feature.settings

import app.hapi.companion.R
import app.hapi.protocol.wire.SessionRestartCodes
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartStatuses
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6p: the words the restart dialog says of a run — the twenty reasons the hub
 * leaves a session alone, the one that names a machine, the fallback to the
 * hub's own sentence for a code this version has no translation of, and the
 * tones that keep a skip (`over_cap` included) from reading as a failure.
 * The web twin is `RestartSessionsDialog.tsx`'s `SKIP_WORDS` / `restartResultWords`.
 */
class RestartSessionsWordsTest {

    private fun row(
        sessionId: String = "s1",
        status: String,
        machineId: String = "m1",
        code: String? = null,
        reason: String? = null,
    ) = SessionRestartRunResult(
        sessionId = sessionId,
        machineId = machineId,
        flavor = "dsh",
        status = status,
        code = code,
        reason = reason,
    )

    @Test
    fun `every one of the twenty-seven reasons has words of its own`() {
        // `RestartSkipReason` plus the seven p6q added (the single-session gates and the two a run writes for the rows it
        // never started): a skip the page has no words for would show the hub's English instead.
        assertEquals(27, RESTART_SKIP_WORDS.size)
        assertEquals(SessionRestartCodes.SKIP_CODES + RESTART_SINGLE_SESSION_CODES, RESTART_SKIP_WORDS.keys)
        for ((code, id) in RESTART_SKIP_WORDS) {
            val line = restartRowLine(row(status = SessionRestartStatuses.SKIPPED, code = code))
            assertEquals(RestartRowLine.Words(id), line, "$code should be said in the page's own words")
        }
    }

    @Test
    fun `a reason the plan named before the run started is read as the same gate`() {
        // The plan says `reason`, the run says `code`: the page says the same sentence either way.
        assertEquals(
            restartRowLine(row(status = SessionRestartStatuses.SKIPPED, code = "busy_turn")),
            restartRowLine(row(status = SessionRestartStatuses.SKIPPED, reason = "busy_turn")),
        )
    }

    @Test
    fun `a machine that has not allowed Documents yet is named, and is not a failure`() {
        val line = restartRowLine(
            row(status = SessionRestartStatuses.SKIPPED, machineId = "m2", code = SessionRestartCodes.PERMISSION_NEEDED),
            machineName = { id -> if (id == "m2") "Company Mac" else null },
        )

        assertEquals(RestartRowLine.Words(R.string.restart_all_skip_permission_needed, "Company Mac"), line)
        // Nothing is broken: the row reads like any other skip.
        assertEquals(
            RestartRowTone.SKIPPED,
            restartRowTone(row(status = SessionRestartStatuses.SKIPPED, code = SessionRestartCodes.PERMISSION_NEEDED)),
        )
        // Without a name for the machine, its id stands in rather than no sentence at all.
        assertEquals(
            RestartRowLine.Words(R.string.restart_all_skip_permission_needed, "m9"),
            restartRowLine(
                row(status = SessionRestartStatuses.SKIPPED, machineId = "m9", code = SessionRestartCodes.PERMISSION_NEEDED),
            ),
        )
    }

    @Test
    fun `a code this version does not know is said in the hub's own words`() {
        val line = restartRowLine(
            row(status = SessionRestartStatuses.SKIPPED, code = "some_future_gate", reason = "It is being migrated"),
        )

        assertEquals(RestartRowLine.HubWords("It is being migrated"), line)
    }

    @Test
    fun `a skip that says nothing at all falls back to the plain word`() {
        assertEquals(
            RestartRowLine.Words(R.string.restart_all_skip_other),
            restartRowLine(row(status = SessionRestartStatuses.SKIPPED)),
        )
    }

    @Test
    fun `a failure is said in the hub's words, and a restart needs no reason`() {
        assertEquals(
            RestartRowLine.HubWords("The process did not answer"),
            restartRowLine(row(status = SessionRestartStatuses.FAILED, reason = "The process did not answer")),
        )
        assertNull(restartRowLine(row(status = SessionRestartStatuses.RESTARTED)))
        assertNull(restartRowLine(row(status = SessionRestartStatuses.QUEUED)))
    }

    @Test
    fun `over the cap is a limit, not a fault`() {
        val overCap = row(status = SessionRestartStatuses.SKIPPED, code = SessionRestartCodes.OVER_CAP)

        assertEquals(RestartRowTone.SKIPPED, restartRowTone(overCap))
        assertEquals(RestartRowLine.Words(R.string.restart_all_skip_over_cap), restartRowLine(overCap))
    }

    @Test
    fun `each status is coloured by what it means`() {
        assertEquals(RestartRowTone.FAILED, restartRowTone(row(status = SessionRestartStatuses.FAILED)))
        assertEquals(RestartRowTone.RESTARTED, restartRowTone(row(status = SessionRestartStatuses.RESTARTED)))
        assertEquals(RestartRowTone.WORKING, restartRowTone(row(status = SessionRestartStatuses.ENDING)))
        assertEquals(RestartRowTone.WORKING, restartRowTone(row(status = SessionRestartStatuses.RESUMING)))
        assertEquals(RestartRowTone.SKIPPED, restartRowTone(row(status = SessionRestartStatuses.QUEUED)))
    }

    @Test
    fun `every status the hub sends has a label`() {
        assertEquals(RESTART_RUN_STATUSES.size, RESTART_RUN_STATUSES.mapNotNull(::restartStatusLabel).size)
        assertNull(restartStatusLabel("some_future_status"))
    }

    @Test
    fun `the progress line names the session being ended or opened again`() {
        assertEquals(RestartProgressLine.Starting, restartProgressLine(null))
        val run = SessionRestartRun(
            runId = "run-1",
            state = "running",
            total = 3,
            done = 1,
            startedAt = 1,
            results = listOf(
                row(sessionId = "s1", status = SessionRestartStatuses.RESTARTED),
                row(sessionId = "s2", status = SessionRestartStatuses.RESUMING),
                row(sessionId = "s3", status = SessionRestartStatuses.QUEUED),
            ),
        )
        assertEquals(RestartProgressLine.Current(done = 1, total = 3, sessionId = "s2"), restartProgressLine(run))

        val between = run.copy(results = run.results.map { it.copy(status = SessionRestartStatuses.RESTARTED) })
        assertTrue(restartProgressLine(between) is RestartProgressLine.Count)
        assertEquals(
            RestartProgressLine.Count(done = 1, total = 3),
            restartProgressLine(between),
        )
    }
}
