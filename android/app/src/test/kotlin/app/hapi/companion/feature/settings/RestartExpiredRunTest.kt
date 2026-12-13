@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.settings

import app.hapi.companion.R
import app.hapi.data.api.ApiError
import app.hapi.data.api.sessionRestartExpiredRun
import app.hapi.protocol.wire.SessionRestartAllRequest
import app.hapi.protocol.wire.SessionRestartCancelResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunStarted
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6w: what the batch-restart page does when the run it was polling is gone.
 *
 * A run the hub dropped but remembers the end of answers `410 run_expired` with
 * the run in its body: that is the run's last word — the page writes it, takes
 * its terminal stage and stops asking (web `expiredSessionRestartRun`). A `404`
 * is a run this hub never had, said once instead of retried; and a `410` without
 * a readable run is neither, so it stays a failure the page can name.
 */
class RestartExpiredRunTest {

    private class FakeGateway : SessionRestartGateway {
        var runAnswer: (Int) -> SessionRestartRun = {
            SessionRestartRun(runId = "run-1", state = "running", total = 1, done = 0, startedAt = 1)
        }
        /** What the [index]-th poll throws instead (1-based). */
        var failures: MutableMap<Int, Exception> = mutableMapOf()

        val polls = mutableListOf<String>()

        override suspend fun runAll(request: SessionRestartAllRequest): SessionRestartRunStarted =
            SessionRestartRunStarted("run-1")

        override suspend fun currentRun(): SessionRestartRun? = null

        override suspend fun run(runId: String): SessionRestartRun {
            check(polls.size < 100) { "runaway polling: ${polls.size} asks with no pause" }
            polls += runId
            failures[polls.size]?.let { throw it }
            return runAnswer(polls.size - 1)
        }

        override suspend fun cancelRun(runId: String): SessionRestartCancelResponse =
            SessionRestartCancelResponse(true)
    }

    private class Harness(scope: TestScope) {
        val gateway = FakeGateway()
        val machine = RestartSessionsMachine(
            gateway = gateway,
            scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(scope.testScheduler)),
        )
        val state get() = machine.state.value
    }

    private fun machineTest(block: suspend TestScope.(Harness) -> Unit) = runTest {
        val h = Harness(this)
        try {
            block(h)
        } finally {
            h.machine.close()
            runCurrent()
        }
    }

    /** The hub's tombstone: `410`, the code, and the run it remembers. */
    private fun expired(run: SessionRestartRun) = ApiError(
        status = 410,
        code = "run_expired",
        body = """{"error":"Run has ended; this is what came of it","code":"run_expired","run":""" +
            """{"runId":"${run.runId}","state":"${run.state}","total":${run.total},"done":${run.done},""" +
            """"startedAt":${run.startedAt},"finishedAt":${run.finishedAt ?: 0},"results":[]}}""",
    )

    private fun gone(status: Int, code: String) = ApiError(status = status, code = code, body = """{"code":"$code"}""")

    private val finished = SessionRestartRun(
        runId = "run-9",
        state = "done",
        total = 2,
        done = 2,
        startedAt = 1,
        finishedAt = 9,
    )

    // -------------------------------------------------------------- the read --

    @Test
    fun `only a 410 that names the tombstone and carries a readable run is one`() {
        // The answer, in full: status, code and the run.
        assertEquals("run-9", sessionRestartExpiredRun(expired(finished))?.runId)
        // The status without the code, the code without the run, a run this build cannot read, and the plain `404`:
        // none of them is the tombstone, and a page that invented one would show results the hub never sent.
        assertNull(sessionRestartExpiredRun(gone(410, "run_expired")))
        assertNull(
            sessionRestartExpiredRun(
                ApiError(status = 410, code = "run_expired", body = """{"code":"run_expired","run":"nope"}"""),
            ),
        )
        assertNull(sessionRestartExpiredRun(ApiError(status = 410, code = "run_expired", body = "not json")))
        // A tombstone for a run that says it is still going is not one: settling on it would stop the watch.
        assertNull(sessionRestartExpiredRun(expired(finished.copy(state = "running", finishedAt = null))))
        assertNull(sessionRestartExpiredRun(gone(404, "run_not_found")))
        assertNull(sessionRestartExpiredRun(gone(409, "run_in_progress")))
        assertNull(sessionRestartExpiredRun(IllegalStateException("offline")))
    }

    // ------------------------------------------------------------- the 410 --

    @Test
    fun `a run the hub dropped but remembers settles the page and stops the asking`() = machineTest {
        val h = Harness(this)
        h.gateway.failures[2] = expired(finished)

        h.machine.ask()
        h.machine.start()
        runCurrent()
        assertEquals(1, h.gateway.polls.size)

        advanceTimeBy(SESSION_RESTART_POLL_MS)
        runCurrent()

        // The tombstone is the run: its id, how it ended, and the page's terminal stage.
        assertEquals("run-9", h.state.run?.runId)
        assertEquals(RestartStage.DONE, h.state.stage)
        assertNull(h.state.error)
        assertNull(h.state.refusal)
        assertTrue(!h.state.watching)

        // Ended by the answer: no further asks, however long the dialog stays open.
        advanceTimeBy(SESSION_RESTART_POLL_MS * 5)
        runCurrent()
        assertEquals(2, h.gateway.polls.size)
    }

    @Test
    fun `a 410 without the run in its body is a failure the page names, not a settled run`() = machineTest {
        val h = Harness(this)
        // The status without the code, and the code without the run: neither is the tombstone.
        for (index in 1..5) h.gateway.failures[index] = gone(410, "run_expired")

        h.machine.ask()
        h.machine.start()
        runCurrent()
        advanceTimeBy(SESSION_RESTART_POLL_MS * 10)
        runCurrent()

        assertEquals(RestartFailure.WATCH, h.state.error)
        assertNull(h.state.run)
        assertEquals(RestartStage.RUNNING, h.state.stage)
    }

    // ------------------------------------------------------------- the 404 --

    @Test
    fun `a run this hub never heard of is said once, not retried`() = machineTest {
        val h = Harness(this)
        h.gateway.failures[1] = gone(404, "run_not_found")

        h.machine.ask()
        h.machine.start()
        runCurrent()
        advanceTimeBy(SESSION_RESTART_POLL_MS * 10)
        runCurrent()

        assertEquals(1, h.gateway.polls.size)
        assertEquals(RestartFailure.WATCH, h.state.error)
        // A `404` on these endpoints is a run the hub does not have — never "that session is gone".
        assertEquals("run_not_found", h.state.refusal?.code)
        assertEquals(R.string.restart_error_run_not_found, restartFailureWords(RestartFailure.WATCH, h.state.refusal))
    }

    @Test
    fun `an expired run is said in the operator's language by code and by status`() {
        assertEquals(
            R.string.restart_error_run_expired,
            restartFailureWords(RestartFailure.WATCH, RestartRefusal(code = "run_expired", status = 410)),
        )
        assertEquals(
            R.string.restart_error_run_expired,
            restartFailureWords(RestartFailure.WATCH, RestartRefusal(status = 410)),
        )
        // A session the hub cannot find keeps the sentence a run's row says for it (the skip table answers first).
        assertEquals(
            R.string.restart_all_skip_session_not_found,
            restartFailureWords(RestartFailure.START, RestartRefusal(code = "session_not_found", status = 404)),
        )
    }
}
