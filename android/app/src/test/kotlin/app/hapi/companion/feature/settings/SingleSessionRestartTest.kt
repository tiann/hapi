package app.hapi.companion.feature.settings

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.SessionRestartOutcomes
import app.hapi.protocol.wire.SessionRestartResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartRunStates
import app.hapi.protocol.wire.SessionRestartStatuses
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6q B — restarting one session: nothing open, the question, the ask on its
 * way, and what the hub said came of it.
 *
 * The machine is the web's `useSessionRestart` in one place: the run gate is
 * asked before the restart (the hub refuses a second run, and a single restart
 * would race the run's own end→resume of this session), `skipped` is an answer
 * and not a failure, and a refusal the hub throws (409/429/502/503) is kept as
 * the code and status it came with — the dialog says it, and nothing of it is a
 * toast.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class SingleSessionRestartTest {

    private class FakeGateway(
        /** The run of the moment here, as `GET …/restart-all` answers it. */
        var running: SessionRestartRun? = null,
        /** What the restart answers; a thrown [ApiError] is the hub refusing it. */
        var answer: SessionRestartResponse = SessionRestartResponse(ok = true, outcome = SessionRestartOutcomes.RESTARTED),
        var refusal: ApiError? = null,
        var runGateFails: Boolean = false,
    ) : SingleSessionRestartGateway {
        val restarted = mutableListOf<String>()
        var gateAsked = 0

        override suspend fun restart(sessionId: String): SessionRestartResponse {
            restarted += sessionId
            refusal?.let { throw it }
            return answer
        }

        override suspend fun currentRun(): SessionRestartRun? {
            gateAsked += 1
            if (runGateFails) throw ApiError(status = 503, code = "restart_disabled", body = """{"error":"hub cannot say"}""")
            return running
        }
    }

    private fun runningRun(runId: String = "run-1") = SessionRestartRun(
        runId = runId,
        state = SessionRestartRunStates.RUNNING,
        total = 3,
        done = 1,
        results = listOf(SessionRestartRunResult(sessionId = "other", status = SessionRestartStatuses.RESTARTED)),
    )

    /**
     * A machine on the test scheduler, closed however the test ends: the gate is asked in a coroutine of its own, and a
     * fake that kept answering would otherwise be asked once more as `runTest` drains the scheduler.
     */
    private fun TestScope.machine(gateway: FakeGateway): SingleSessionRestart =
        SingleSessionRestart(gateway, CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)))

    @Test
    fun `nothing is open until the row is tapped, then the question stands`() = runTest {
        val gateway = FakeGateway()
        val restart = machine(gateway)

        assertEquals(SingleRestartStage.IDLE, restart.state.value.stage)
        assertFalse(restart.state.value.showing)

        restart.ask("s1")
        advanceUntilIdle()

        assertEquals(SingleRestartStage.CONFIRM, restart.state.value.stage)
        assertEquals("s1", restart.state.value.sessionId)
        assertNull(restart.state.value.outcome)
        assertNull(restart.state.value.error)
        // The gate is asked as the question opens, so the menu can say why the row stands down.
        assertEquals(1, gateway.gateAsked)
        assertTrue(restart.state.value.gateAnswered)
    }

    @Test
    fun `a restart that happened is settled with what the hub said, and asks once`() = runTest {
        val gateway = FakeGateway()
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()

        val answer = restart.start()
        advanceUntilIdle()

        assertEquals(SessionRestartOutcomes.RESTARTED, answer?.outcome)
        assertEquals(SingleRestartStage.SETTLED, restart.state.value.stage)
        assertEquals(SessionRestartOutcomes.RESTARTED, restart.state.value.outcome?.outcome)
        assertNull(restart.state.value.error)
        assertEquals(listOf("s1"), gateway.restarted)
    }

    @Test
    fun `a run of every session here stands the ask down rather than sending it`() = runTest {
        val gateway = FakeGateway(running = runningRun())
        val restart = machine(gateway)

        restart.ask("s1")
        advanceUntilIdle()
        assertTrue(restart.state.value.busy)

        val answer = restart.start()
        advanceUntilIdle()

        assertNull(answer, "nothing is sent while a run is going")
        assertTrue(gateway.restarted.isEmpty())
        // The question stays open and says why: the operator reads it in the dialog, not as a failure.
        assertEquals(SingleRestartStage.CONFIRM, restart.state.value.stage)
        assertTrue(restart.state.value.busy)
        assertNull(restart.state.value.error)
    }

    @Test
    fun `a session left alone is an answer, not a failure`() = runTest {
        // The hub answers 200 with `skipped` and the gate that left it; a page that treated that as an error would
        // report a working hub as broken.
        val gateway = FakeGateway(
            answer = SessionRestartResponse(ok = false, outcome = SessionRestartOutcomes.SKIPPED, code = "busy_turn", reason = "A turn is in flight in it"),
        )
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()

        restart.start()
        advanceUntilIdle()

        assertEquals(SingleRestartStage.SETTLED, restart.state.value.stage)
        assertEquals("busy_turn", restart.state.value.outcome?.code)
        assertNull(restart.state.value.error)
        // And its row is said with the skip words, in the hint tone: `restart_all_skip_busy_turn`.
        assertEquals(
            RestartRowLine.Words(app.hapi.companion.R.string.restart_all_skip_busy_turn),
            restartRowLine(
                SessionRestartRunResult(
                    sessionId = "s1",
                    status = SessionRestartOutcomes.SKIPPED,
                    code = "busy_turn",
                ),
            ),
        )
    }

    @Test
    fun `a restart refused too soon is the 429 it came with, and the question stays open`() = runTest {
        // `restart_too_soon` is thrown out of the route as a 429: one session is restarted at most every 30 s. The dialog
        // says that in the operator's language; nothing of it goes anywhere else, and the reader can try again.
        val gateway = FakeGateway(refusal = ApiError(status = 429, code = "restart_too_soon", body = """{"error":"too soon","code":"restart_too_soon"}"""))
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()

        restart.start()
        advanceUntilIdle()

        assertEquals(SingleRestartStage.CONFIRM, restart.state.value.stage)
        val error = restart.state.value.error
        assertEquals("restart_too_soon", error?.code)
        assertEquals(429, error?.status)
        assertEquals(app.hapi.companion.R.string.restart_all_failed_restart_too_soon, restartRefusalWords(error))
        assertNull(restart.state.value.outcome)
    }

    @Test
    fun `a hub that cannot say what it is running does not hold the ask back`() = runTest {
        // The gate is a courtesy; the hub's own refusal is the answer. A 503 on the gate is not the restart's answer.
        val gateway = FakeGateway(runGateFails = true)
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()
        assertFalse(restart.state.value.gateAnswered)

        restart.start()
        advanceUntilIdle()

        assertEquals(listOf("s1"), gateway.restarted)
        assertEquals(SingleRestartStage.SETTLED, restart.state.value.stage)
    }

    @Test
    fun `closing the dialog keeps the run gate it last read, and clears the rest`() = runTest {
        val gateway = FakeGateway(running = runningRun())
        val restart = machine(gateway)
        restart.ask("s1")
        advanceUntilIdle()

        restart.dismiss()

        assertEquals(SingleRestartStage.IDLE, restart.state.value.stage)
        assertEquals("", restart.state.value.sessionId)
        assertNull(restart.state.value.outcome)
        // A menu that flipped back open on a stale read would offer a restart the hub would refuse.
        assertTrue(restart.state.value.busy)
        assertTrue(restart.state.value.gateAnswered)
    }
}
