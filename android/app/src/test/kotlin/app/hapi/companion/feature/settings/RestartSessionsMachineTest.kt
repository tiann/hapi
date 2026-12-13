package app.hapi.companion.feature.settings

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.SessionRestartAllRequest
import app.hapi.protocol.wire.SessionRestartCancelResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartRunStarted
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6p: the "restart all sessions" state machine (web
 * `useSessionRestartAll.ts`). A run is asked about once a second while the
 * dialog is open, a second click takes up the run already going, a signed-out
 * or unanswerable hub ends the asking instead of asking a second time, cancel
 * stops the delivering without interrupting what is in flight, and a retry
 * names only the sessions that failed.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class RestartSessionsMachineTest {

    // ----------------------------------------------------------------- fakes --

    private class FakeGateway : SessionRestartGateway {
        /** No test of this machine asks for more than a handful of polls; a hundred means it never paused. */
        private val MAX_POLLS = 100

        /** What a restart-all answers, or throws. */
        var startAnswer: (SessionRestartAllRequest) -> SessionRestartRunStarted = { SessionRestartRunStarted("run-1") }
        var currentAnswer: () -> SessionRestartRun? = { null }
        /** What the [index]-th poll answers. */
        var runAnswer: (Int) -> SessionRestartRun = {
            SessionRestartRun(runId = "run-1", state = "running", total = 1, done = 0, startedAt = 1)
        }
        /** What the [index]-th poll throws instead (1-based: the first poll is 1). */
        var failures: MutableMap<Int, Exception> = mutableMapOf()
        var cancelAnswer: (String) -> SessionRestartCancelResponse = { SessionRestartCancelResponse(it.isNotEmpty()) }

        val requests = mutableListOf<SessionRestartAllRequest>()
        val polls = mutableListOf<String>()
        val cancels = mutableListOf<String>()

        override suspend fun runAll(request: SessionRestartAllRequest): SessionRestartRunStarted {
            requests += request
            return startAnswer(request)
        }

        override suspend fun currentRun(): SessionRestartRun? = currentAnswer()

        override suspend fun run(runId: String): SessionRestartRun {
            // A machine that polls without ever suspending is a bug: fail loudly rather than out of heap.
            check(polls.size < MAX_POLLS) { "runaway polling: ${polls.size} asks with no pause" }
            polls += runId
            failures[polls.size]?.let { throw it }
            return runAnswer(polls.size - 1)
        }

        override suspend fun cancelRun(runId: String): SessionRestartCancelResponse {
            cancels += runId
            return cancelAnswer(runId)
        }
    }

    private fun result(
        sessionId: String,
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

    private fun running(done: Int, total: Int, vararg rows: SessionRestartRunResult) = SessionRestartRun(
        runId = "run-1",
        state = "running",
        total = total,
        done = done,
        startedAt = 1,
        results = rows.toList(),
    )

    private fun done(vararg rows: SessionRestartRunResult) = SessionRestartRun(
        runId = "run-1",
        state = "done",
        total = rows.size,
        done = rows.size,
        startedAt = 1,
        finishedAt = 9,
        results = rows.toList(),
    )

    private class Harness(scope: TestScope) {
        val gateway = FakeGateway()
        val machine = RestartSessionsMachine(
            gateway = gateway,
            scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(scope.testScheduler)),
        )
        val state get() = machine.state.value
    }

    /**
     * One test, with the machine's scope closed however it ends: a fake that keeps
     * answering "running" would otherwise be polled for ever once `runTest` drains the
     * test scheduler, which is the same scheduler the machine's scope runs on.
     */
    private fun machineTest(block: suspend TestScope.(Harness) -> Unit) = runTest {
        val h = Harness(this)
        try {
            block(h)
        } finally {
            h.machine.close()
            runCurrent()
        }
    }

    private fun conflict(code: String, runId: String? = null) = ApiError(
        status = 409,
        code = code,
        body = buildString {
            append("""{"error":"$code","code":"$code"""")
            if (runId != null) append(""","runId":"$runId"""")
            append("}")
        },
    )

    // ----------------------------------------------------------------- tests --

    @Test
    fun `asking opens the confirm and names the machines it is about`() = machineTest {
        val h = Harness(this)

        h.machine.ask(listOf("m1"))

        assertEquals(RestartStage.CONFIRM, h.state.stage)
        assertEquals(listOf("m1"), h.state.machineIds)
        assertTrue(h.state.confirming)
        assertEquals(null, h.state.error)
    }

    @Test
    fun `a run another page left going is taken up instead of a second confirm`() = machineTest {
        val h = Harness(this)
        h.gateway.currentAnswer = { running(1, 2, result("s1", "restarted"), result("s2", "queued")) }

        h.machine.ask()
        runCurrent()

        assertEquals(RestartStage.RUNNING, h.state.stage)
        assertEquals(listOf("run-1"), h.gateway.polls)
    }

    @Test
    fun `starting posts the scope and the operator's word about turns in flight`() = machineTest {
        val h = Harness(this)

        h.machine.ask(listOf("m1"))
        h.machine.start(includeBusy = true)
        runCurrent()

        val request = h.gateway.requests.single()
        assertEquals(listOf("m1"), request.machineIds)
        assertNull(request.sessionIds)
        assertEquals(true, request.includeBusy)
        assertEquals(RestartStage.RUNNING, h.state.stage)
    }

    @Test
    fun `the run is asked about once a second and its end is where the page stops`() = machineTest {
        val h = Harness(this)
        h.gateway.runAnswer = { index ->
            if (index < 2) running(index, 2, result("s1", "restarted"), result("s2", "queued")) else {
                done(result("s1", "restarted"), result("s2", "restarted"))
            }
        }

        h.machine.ask()
        h.machine.start()
        runCurrent()
        assertEquals(1, h.gateway.polls.size)

        advanceTimeBy(SESSION_RESTART_POLL_MS)
        runCurrent()
        assertEquals(2, h.gateway.polls.size)

        advanceTimeBy(SESSION_RESTART_POLL_MS)
        runCurrent()
        assertEquals(3, h.gateway.polls.size)
        assertEquals(RestartStage.DONE, h.state.stage)
        assertEquals(2, h.state.run?.results?.size)

        // Ended: no further asks.
        advanceTimeBy(SESSION_RESTART_POLL_MS * 5)
        runCurrent()
        assertEquals(3, h.gateway.polls.size)
    }

    @Test
    fun `a second click while one is going takes the running run up`() = machineTest {
        val h = Harness(this)
        h.gateway.startAnswer = { throw conflict("run_in_progress", runId = "run-7") }

        h.machine.ask()
        h.machine.start()
        runCurrent()

        assertEquals(RestartStage.RUNNING, h.state.stage)
        assertNull(h.state.error)
        assertEquals(listOf("run-7"), h.gateway.polls)
    }

    @Test
    fun `a refusal that names no run leaves the confirm standing with the reason`() = machineTest {
        val h = Harness(this)
        h.gateway.startAnswer = { throw ApiError(status = 409, code = "run_not_running", body = """{"code":"run_not_running"}""") }

        h.machine.ask()
        h.machine.start()
        runCurrent()

        assertEquals(RestartStage.CONFIRM, h.state.stage)
        assertEquals(RestartFailure.START, h.state.error)
        assertTrue(h.gateway.polls.isEmpty())
    }

    @Test
    fun `only the owner may restart every session`() = machineTest {
        val h = Harness(this)
        h.gateway.startAnswer = {
            throw ApiError(status = 403, code = "namespace_forbidden", body = """{"code":"namespace_forbidden"}""")
        }

        h.machine.ask()
        h.machine.start()
        runCurrent()

        // The confirm stays, and says why rather than that something broke.
        assertEquals(RestartStage.CONFIRM, h.state.stage)
        assertEquals(RestartFailure.OWNER_ONLY, h.state.error)
    }

    @Test
    fun `a signed-out poll stops the asking instead of asking again`() = machineTest {
        val h = Harness(this)
        h.gateway.failures[1] = ApiError(status = 401, body = """{"error":"Unauthorized"}""")

        h.machine.ask()
        h.machine.start()
        runCurrent()
        advanceTimeBy(SESSION_RESTART_POLL_MS * 5)
        runCurrent()

        assertEquals(1, h.gateway.polls.size)
        assertEquals(RestartFailure.WATCH, h.state.error)
    }

    @Test
    fun `a hub that cannot say what it runs ends the asking at once`() = machineTest {
        val h = Harness(this)
        h.gateway.failures[1] = ApiError(status = 503, code = "restart_disabled", body = """{"code":"restart_disabled"}""")

        h.machine.ask()
        h.machine.start()
        runCurrent()
        advanceTimeBy(SESSION_RESTART_POLL_MS * 3)
        runCurrent()

        assertEquals(1, h.gateway.polls.size)
        assertEquals(RestartFailure.WATCH, h.state.error)
    }

    @Test
    fun `a poll that keeps failing is tried three times and then let go`() = machineTest {
        val h = Harness(this)
        for (index in 1..3) h.gateway.failures[index] = RuntimeException("flaky")

        h.machine.ask()
        h.machine.start()
        runCurrent()
        repeat(4) {
            advanceTimeBy(SESSION_RESTART_POLL_MS)
            runCurrent()
        }

        assertEquals(SESSION_RESTART_POLL_RETRIES, h.gateway.polls.size)
        assertEquals(RestartFailure.WATCH, h.state.error)
    }

    @Test
    fun `cancelling stops the polls and says what remained in flight was not interrupted`() = machineTest {
        val h = Harness(this)

        h.machine.ask()
        h.machine.start()
        runCurrent()
        h.machine.cancel()
        runCurrent()

        assertEquals(listOf("run-1"), h.gateway.cancels)
        assertEquals(RestartStage.CANCELLED, h.state.stage)

        // The click ended the watching: no poll after it.
        advanceTimeBy(SESSION_RESTART_POLL_MS * 3)
        runCurrent()
        assertEquals(1, h.gateway.polls.size)
    }

    @Test
    fun `cancelling a run that already ended says where it came to`() = machineTest {
        val h = Harness(this)
        h.gateway.runAnswer = { done(result("s1", "restarted"), result("s2", "skipped", code = "busy_turn")) }
        h.gateway.cancelAnswer = { throw conflict("run_not_running") }

        h.machine.ask()
        h.machine.start()
        runCurrent()
        assertEquals(RestartStage.DONE, h.state.stage)
        h.machine.cancel()
        runCurrent()

        // Read once where it came to, and said that rather than "cancelled".
        assertEquals(RestartStage.DONE, h.state.stage)
        assertNull(h.state.error)
    }

    @Test
    fun `a retry asks for the failed sessions only`() = machineTest {
        val h = Harness(this)
        h.gateway.runAnswer = {
            done(
                result("s1", "restarted"),
                result("s2", "failed", reason = "the process did not answer"),
                result("s3", "skipped", code = "busy_turn"),
                result("s4", "failed", reason = "the process did not answer"),
            )
        }

        h.machine.ask()
        h.machine.start()
        runCurrent()
        assertEquals(listOf("s2", "s4"), h.state.failed.map { it.sessionId })

        h.machine.retryFailed()
        runCurrent()

        val retry = h.gateway.requests.last()
        assertEquals(listOf("s2", "s4"), retry.sessionIds)
        // A retry never takes a turn in flight on its own: the operator asked for these two, not for their turns.
        assertEquals(false, retry.includeBusy)
    }

    @Test
    fun `a retry with nothing failed asks for nothing`() = machineTest {
        val h = Harness(this)
        h.gateway.runAnswer = { done(result("s1", "restarted")) }

        h.machine.ask()
        h.machine.start()
        runCurrent()
        h.machine.retryFailed()
        runCurrent()

        assertEquals(1, h.gateway.requests.size)
    }

    @Test
    fun `dismissing closes the dialog and stops the watching`() = machineTest {
        val h = Harness(this)

        h.machine.ask()
        h.machine.start()
        runCurrent()
        h.machine.dismiss()
        advanceTimeBy(SESSION_RESTART_POLL_MS * 3)
        runCurrent()

        assertEquals(RestartStage.IDLE, h.state.stage)
        assertNull(h.state.run)
        assertEquals(1, h.gateway.polls.size)
    }

    @Test
    fun `entering the page takes up a run left going in this namespace`() = machineTest {
        val h = Harness(this)
        h.gateway.currentAnswer = { running(0, 1, result("s1", "queued")) }

        h.machine.resumeCurrentRun()
        runCurrent()

        assertEquals(RestartStage.RUNNING, h.state.stage)
        assertEquals(listOf("run-1"), h.gateway.polls)
    }

    @Test
    fun `entering the page with nothing running leaves it closed`() = machineTest {
        val h = Harness(this)

        h.machine.resumeCurrentRun()
        runCurrent()

        assertEquals(RestartStage.IDLE, h.state.stage)
        assertTrue(h.gateway.polls.isEmpty())
    }

    @Test
    fun `entering the page does not disturb a dialog already open`() = machineTest {
        val h = Harness(this)
        h.gateway.currentAnswer = { running(0, 1) }

        h.machine.ask()
        runCurrent()
        val pollsAfterAsk = h.gateway.polls.size
        h.machine.resumeCurrentRun()
        runCurrent()

        // The run the ask took up is the one being watched; the page entry asked nothing more.
        assertEquals(pollsAfterAsk, h.gateway.polls.size)
    }

    @Test
    fun `a run that ends cancelled says cancelled, not done`() = machineTest {
        val h = Harness(this)
        h.gateway.runAnswer = {
            SessionRestartRun(runId = "run-1", state = "cancelled", total = 2, done = 1, startedAt = 1, finishedAt = 3)
        }

        h.machine.ask()
        h.machine.start()
        runCurrent()

        assertEquals(RestartStage.CANCELLED, h.state.stage)
    }
}
