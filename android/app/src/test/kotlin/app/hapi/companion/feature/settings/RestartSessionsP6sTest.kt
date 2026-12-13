package app.hapi.companion.feature.settings

import app.hapi.companion.R
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.SessionRestartAllRequest
import app.hapi.protocol.wire.SessionRestartCancelResponse
import app.hapi.protocol.wire.SessionRestartDecision
import app.hapi.protocol.wire.SessionRestartPlan
import app.hapi.protocol.wire.SessionRestartPlanCounts
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunStarted
import app.hapi.protocol.wire.SessionRestartStaleJob
import app.hapi.protocol.wire.SessionRestartStaleMeter
import app.hapi.protocol.wire.countsWithMeters
import app.hapi.protocol.wire.SessionRestartDryRun
import app.hapi.protocol.wire.staleJobMetersOf
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6s A: the plan behind the confirm (web `useSessionRestartAll.ts` `preview` /
 * `previewPlan` / `clearStaleMeter`).
 *
 * - The confirm is opened with the hub's own `dryRun`, never with the count of
 *   online sessions the page happens to hold: the two differ by every session a
 *   restart leaves alone (2026-12-11 audit, R-14/C5).
 * - Ticking "also restart sessions with a turn in flight" changes what would be
 *   queued, so the plan is asked again with it — a number that does not move when
 *   the box does is the wrong number for the ask that follows.
 * - A stale background-job record the plan named is one the operator can clear,
 *   and the plan is read again whatever came of it: gone must stop being listed,
 *   and moved is a different record than the sentence next to the button.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class RestartSessionsP6sTest {

    private class FakeGateway : SessionRestartGateway {
        /** What a dry run answers, or throws. */
        var planAnswer: (SessionRestartAllRequest) -> SessionRestartPlanCounts = { SessionRestartPlanCounts() }
        var clearAnswer: (SessionRestartStaleJob) -> Unit = { }
        var clearFailures: MutableMap<String, Exception> = mutableMapOf()

        val plans = mutableListOf<SessionRestartAllRequest>()
        val cleared = mutableListOf<SessionRestartStaleJob>()

        override suspend fun runAll(request: SessionRestartAllRequest): SessionRestartRunStarted =
            SessionRestartRunStarted("run-1")

        override suspend fun plan(request: SessionRestartAllRequest): SessionRestartPlanCounts {
            plans += request
            return planAnswer(request)
        }

        override suspend fun clearStale(meter: SessionRestartStaleJob) {
            cleared += meter
            clearFailures[meter.sessionId]?.let { throw it }
        }

        override suspend fun currentRun(): SessionRestartRun? = null

        override suspend fun run(runId: String): SessionRestartRun =
            SessionRestartRun(runId = runId, state = "running", total = 1, done = 0, startedAt = 1)

        override suspend fun cancelRun(runId: String): SessionRestartCancelResponse = SessionRestartCancelResponse()
    }

    private class Harness(scope: TestScope) {
        val gateway = FakeGateway()
        val machine = RestartSessionsMachine(
            gateway = gateway,
            scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(scope.testScheduler)),
        )
        val state get() = machine.state.value
    }

    @Test
    fun `the confirm opens on the hub's plan, not on the page's count`() = runTest {
        val harness = Harness(this)
        harness.gateway.planAnswer = {
            SessionRestartDryRun(
                plan = SessionRestartPlan(
                    decisions = listOf(
                        SessionRestartDecision("s1", "m1", status = "queued"),
                        SessionRestartDecision("s2", "m1", status = "skipped", reason = "busy_turn"),
                        SessionRestartDecision("s3", "m1", status = "skipped", reason = "not_running"),
                    ),
                ),
                counts = SessionRestartPlanCounts(
                    total = 3,
                    queued = 1,
                    skipped = 2,
                    byReason = mapOf("busy_turn" to 1, "not_running" to 1),
                    staleJobs = 0,
                ),
            ).countsWithMeters()
        }

        harness.machine.ask(listOf("m1"))
        runCurrent()

        assertEquals(1, harness.gateway.plans.size)
        val asked = harness.gateway.plans.single()
        assertEquals(listOf("m1"), asked.machineIds)
        assertEquals(false, asked.includeBusy)
        assertEquals(true, asked.dryRun)
        assertEquals(1, harness.state.preview?.queued)
        assertEquals(2, harness.state.preview?.skipped)
        assertEquals(false, harness.state.previewing)
    }

    @Test
    fun `ticking the box reads the plan again with it`() = runTest {
        val harness = Harness(this)
        harness.gateway.planAnswer = { request ->
            SessionRestartPlanCounts(
                total = 10,
                queued = if (request.includeBusy == true) 9 else 4,
                skipped = if (request.includeBusy == true) 1 else 6,
                byReason = if (request.includeBusy == true) mapOf("not_dsh" to 1) else mapOf("busy_turn" to 5, "not_dsh" to 1),
            )
        }

        harness.machine.ask()
        runCurrent()
        assertEquals(4, harness.state.preview?.queued)

        harness.machine.previewPlan(includeBusy = true)
        runCurrent()
        assertEquals(9, harness.state.preview?.queued)
        assertEquals(true, harness.gateway.plans.last().includeBusy)
    }

    @Test
    fun `a hub that cannot answer leaves the confirm estimating`() = runTest {
        val harness = Harness(this)
        harness.gateway.planAnswer = { throw ApiError(503, code = "restart_disabled") }

        harness.machine.ask()
        runCurrent()

        assertNull(harness.state.preview)
        assertEquals(false, harness.state.previewing)
        assertTrue(harness.state.staleMeters.isEmpty())
    }

    @Test
    fun `a stale record is cleared, and the plan is read again with the same box`() = runTest {
        val harness = Harness(this)
        val meter = SessionRestartStaleJob("s1", "batch.001", "r7", 1_000, 2_000)
        harness.gateway.planAnswer = {
            SessionRestartPlanCounts(
                total = 2,
                queued = 1,
                skipped = 1,
                byReason = mapOf("not_running" to 1),
                staleJobs = 1,
                staleMeters = listOf(meter),
            )
        }

        harness.machine.ask()
        runCurrent()
        assertEquals(listOf(meter), harness.state.staleMeters)

        harness.machine.previewPlan(includeBusy = true)
        runCurrent()
        harness.machine.clearStaleMeter(meter)
        runCurrent()

        assertEquals(listOf(meter), harness.gateway.cleared)
        assertEquals(RestartMeterOutcome.CLEARED, harness.state.meterClear?.outcome)
        assertEquals("s1", harness.state.meterClear?.sessionId)
        assertNull(harness.state.clearingMeter)
        // The plan is read again after the clear, and with the box as it was: a re-read with the box forgotten would
        // answer the next click with a plan of a different ask.
        assertEquals(3, harness.gateway.plans.size)
        assertEquals(true, harness.gateway.plans.last().includeBusy)
    }

    @Test
    fun `a record the hub holds differently is a changed record, not a failed click`() = runTest {
        val harness = Harness(this)
        val meter = SessionRestartStaleJob("s1", "batch.001", "r7", 1_000, 2_000)
        harness.gateway.clearFailures["s1"] = ApiError(409, code = "job_changed")

        harness.machine.ask()
        runCurrent()
        harness.machine.clearStaleMeter(meter)
        runCurrent()

        assertEquals(RestartMeterOutcome.CHANGED, harness.state.meterClear?.outcome)
        // Read again whatever came of it: a record that moved is a different record than the one next to the button.
        assertEquals(2, harness.gateway.plans.size)
    }

    @Test
    fun `a clear that did not land says so and still reads the plan again`() = runTest {
        val harness = Harness(this)
        val meter = SessionRestartStaleJob("s1", "batch.001", null, 1_000, 2_000)
        harness.gateway.clearFailures["s1"] = ApiError(403, code = "namespace_forbidden")

        harness.machine.ask()
        runCurrent()
        harness.machine.clearStaleMeter(meter)
        runCurrent()

        assertEquals(RestartMeterOutcome.FAILED, harness.state.meterClear?.outcome)
        assertEquals(2, harness.gateway.plans.size)
    }

    @Test
    fun `one clear at a time`() = runTest {
        val harness = Harness(this)
        val first = SessionRestartStaleJob("s1", "k1", null, 1, 2)
        val second = SessionRestartStaleJob("s2", "k2", null, 3, 4)
        harness.machine.ask()
        runCurrent()
        harness.machine.clearStaleMeter(first)
        runCurrent()
        harness.machine.clearStaleMeter(second)
        runCurrent()

        // Two clicks, two records, one after the other: each clear names the record it was pressed for.
        assertEquals(listOf(first, second), harness.gateway.cleared)
        assertEquals("s2", harness.state.meterClear?.sessionId)
    }

    @Test
    fun `the plan's reasons are the three biggest the page has words for`() {
        val reasons = restartPlanReasons(
            mapOf(
                "busy_turn" to 5,
                "not_running" to 3,
                "machine_offline" to 1,
                "a_code_from_the_future" to 9,
            ),
        )

        assertEquals(listOf(5, 3, 1), reasons.map { it.count })
        assertEquals(
            listOf(
                R.string.restart_all_skip_busy_turn,
                R.string.restart_all_skip_not_running,
                R.string.restart_all_skip_machine_offline,
            ),
            reasons.map { it.words },
        )
        assertTrue(reasons.none { it.namesMachine })
    }

    @Test
    fun `the one reason that names a machine says so`() {
        val reasons = restartPlanReasons(mapOf("permission_needed" to 2))

        assertEquals(1, reasons.size)
        assertEquals(R.string.restart_all_skip_permission_needed, reasons.single().words)
        assertTrue(reasons.single().namesMachine)
    }
}
