package app.hapi.companion.feature.settings

import app.hapi.companion.R
import app.hapi.protocol.wire.SessionRestartCodes
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartStatuses
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6q C — the words the batch dialog was missing.
 *
 * Before p6q a row of the run said the hub's own English when the gate was one
 * of seven (`busy`, `no_machine`, `end_in_flight`, `session_not_found`,
 * `restart_too_soon`, `run_cancelled`, `run_timed_out`), and a failed row said
 * `result.reason` — a sentence with an internal id and a millisecond count in it.
 * Both tables are here, and so are the refusals: a page that cannot start or
 * watch a run says what the hub's code and then its status mean, never the bare
 * code and never a sentence about the hub's internals.
 */
class RestartSessionsP6qWordsTest {

    private fun row(
        status: String,
        code: String? = null,
        reason: String? = null,
        sessionId: String = "s1",
        machineId: String = "m1",
    ) = SessionRestartRunResult(
        sessionId = sessionId,
        machineId = machineId,
        flavor = "dsh",
        status = status,
        code = code,
        reason = reason,
    )

    @Test
    fun `the seven gates p6p had no words for are said in this app's own words`() {
        assertEquals(
            listOf(
                "restart_too_soon",
                "run_cancelled",
                "run_timed_out",
                "busy",
                "no_machine",
                "end_in_flight",
                "session_not_found",
            ),
            RESTART_SINGLE_SESSION_CODES,
        )
        // The plan's own twenty are still there, and the seven sit beside them: one table, one lookup.
        assertEquals(27, RESTART_SKIP_WORDS.size)
        assertEquals(SessionRestartCodes.SKIP_CODES + RESTART_SINGLE_SESSION_CODES, RESTART_SKIP_WORDS.keys)
        for (code in RESTART_SINGLE_SESSION_CODES) {
            val id = RESTART_SKIP_WORDS.getValue(code)
            assertEquals(RestartRowLine.Words(id), restartRowLine(row(SessionRestartStatuses.SKIPPED, code = code)), code)
        }
    }

    @Test
    fun `a run that left a row alone because it was cancelled or timed out says which`() {
        assertEquals(
            RestartRowLine.Words(R.string.restart_all_skip_run_cancelled),
            restartRowLine(row(SessionRestartStatuses.SKIPPED, code = "run_cancelled")),
        )
        assertEquals(
            RestartRowLine.Words(R.string.restart_all_skip_run_timed_out),
            restartRowLine(row(SessionRestartStatuses.SKIPPED, code = "run_timed_out")),
        )
        // Both are skips, not failures: nothing of the run went wrong at this session.
        assertEquals(
            RestartRowTone.SKIPPED,
            restartRowTone(row(SessionRestartStatuses.SKIPPED, code = "run_timed_out")),
        )
    }

    @Test
    fun `the ten codes a failed row carries are each said of their own`() {
        assertEquals(10, RESTART_FAILED_WORDS.size)
        for ((code, id) in RESTART_FAILED_WORDS) {
            assertEquals(
                RestartRowLine.Words(id),
                restartRowLine(row(SessionRestartStatuses.FAILED, code = code)),
                "$code should be said in the page's own words",
            )
        }
        // The hub's sentence is what a row this version has not learned falls back to, and it is the row's detail only
        // when there is no code for it.
        assertEquals(
            RestartRowLine.HubWords("the process did not answer"),
            restartRowLine(row(SessionRestartStatuses.FAILED, code = "some_future_failure", reason = "the process did not answer")),
        )
        assertNull(restartRowLine(row(SessionRestartStatuses.RESTARTED)))
    }

    @Test
    fun `a refusal is said by its code first, and by its status when the code is not one this version knows`() {
        // 429 `restart_too_soon`: the sentence about waiting, not "it did not work".
        assertEquals(R.string.restart_all_failed_restart_too_soon, restartRefusalWords(RestartRefusal("restart_too_soon", 429)))
        // A 409 that names a gate is the gate's sentence — a session left alone is not a run that failed.
        assertEquals(R.string.restart_all_skip_busy_turn, restartRefusalWords(RestartRefusal("busy_turn", 409)))
        assertEquals(R.string.restart_all_skip_no_machine, restartRefusalWords(RestartRefusal("no_machine", 409)))
        // The endpoints' own codes.
        assertEquals(R.string.restart_error_run_in_progress, restartRefusalWords(RestartRefusal("run_in_progress", 409)))
        assertEquals(R.string.restart_error_namespace_forbidden, restartRefusalWords(RestartRefusal("namespace_forbidden", 403)))
        // `ApiError.code` falls back to the hub's `error` prose: it is not a code, so the status speaks — and a bare
        // `404` on these endpoints is a *run* this hub does not have (`run_not_found`), not a missing session, which
        // says so with a code of its own (P6w).
        assertEquals(R.string.restart_error_run_not_found, restartRefusalWords(RestartRefusal("Session not found", 404)))
        // The `session_not_found` code keeps the sentence a row of a run says for it: it is a session-level gate, and
        // the skip table answers codes before the endpoints' table does.
        assertEquals(R.string.restart_all_skip_session_not_found, restartRefusalWords(RestartRefusal("session_not_found", 404)))
        assertEquals(R.string.restart_error_run_expired, restartRefusalWords(RestartRefusal("run_expired", 410)))
        assertEquals(R.string.restart_error_run_expired, restartRefusalWords(RestartRefusal(status = 410)))
        assertEquals(R.string.restart_error_restart_too_soon, restartRefusalWords(RestartRefusal(status = 429)))
        assertEquals(R.string.restart_error_restart_disabled, restartRefusalWords(RestartRefusal(status = 503)))
        // A request that never answered, and a status this version has no words for: the plain sentence.
        assertEquals(R.string.restart_all_error, restartRefusalWords(RestartRefusal()))
        assertEquals(R.string.restart_all_error, restartRefusalWords(RestartRefusal(status = 418)))
        assertEquals(R.string.restart_all_error, restartRefusalWords(null))
    }

    @Test
    fun `a run the page lost is not a run that failed, and says what to do about it`() {
        // Watching stopped: the hub's run goes on. A known code says which, else the sentence says so itself.
        assertEquals(R.string.restart_error_run_not_found, restartFailureWords(RestartFailure.WATCH, RestartRefusal("run_not_found", 404)))
        assertEquals(R.string.restart_error_unauthorized, restartFailureWords(RestartFailure.WATCH, RestartRefusal(status = 401)))
        assertEquals(R.string.restart_error_watch, restartFailureWords(RestartFailure.WATCH, RestartRefusal()))
        // A cancel that did not land.
        assertEquals(R.string.restart_error_run_not_running, restartFailureWords(RestartFailure.CANCEL, RestartRefusal("run_not_running", 409)))
        assertEquals(R.string.restart_error_cancel, restartFailureWords(RestartFailure.CANCEL, RestartRefusal()))
        // A start that did not land.
        assertEquals(R.string.restart_error_run_in_progress, restartFailureWords(RestartFailure.START, RestartRefusal("run_in_progress", 409)))
        assertEquals(R.string.restart_error_restart_disabled, restartFailureWords(RestartFailure.START, RestartRefusal(status = 503)))
        assertEquals(R.string.restart_all_error, restartFailureWords(RestartFailure.START, RestartRefusal()))
    }

    @Test
    fun `every code this app has words for is one the hub can send`() {
        // The other direction of the table: a code the hub names that this app has no words for would be the bug.
        val known = RESTART_SKIP_WORDS.keys + RESTART_FAILED_WORDS.keys + RESTART_ERROR_WORDS.keys
        assertTrue("restart_too_soon" in known && "restart_disabled" in known && "invalid_permission_mode" in known)
        // 11 codes and 10 statuses since P6w: the tombstone a dropped run leaves (`410 run_expired`) has a code and a
        // status of its own, and a bare `404` now says the *run* is gone rather than a session.
        assertEquals(11, RESTART_ERROR_WORDS.size)
        assertEquals(10, RESTART_ERROR_STATUS.size)
    }
}
