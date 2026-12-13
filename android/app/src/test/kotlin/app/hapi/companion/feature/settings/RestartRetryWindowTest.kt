package app.hapi.companion.feature.settings

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.SessionRestartAllRequest
import app.hapi.protocol.wire.SessionRestartCancelResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartRunStarted
import app.hapi.protocol.wire.SessionRestartRunStates
import app.hapi.protocol.wire.SessionRestartStatuses
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The wait between a batch restart and asking again for what failed (P6r):
 * the moment is the one the hub named — `restart_too_soon`'s `retryAfter`, or
 * its own 30 s window over a run that skipped rows with that code — and where
 * nothing named one the dialog says the words without a countdown. The button
 * counts in minutes; nothing here starts a second's ticker.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class RestartRetryWindowTest {
    @get:Rule val compose = createComposeRule()

    private val now = 1_800_000_000_000L
    private val failedRow = SessionRestartRunResult(
        sessionId = "ses-a",
        machineId = "m1",
        flavor = "dsh",
        status = SessionRestartStatuses.FAILED,
        code = "session_not_resumed",
    )

    private fun finishedRun(
        finishedAt: Long,
        vararg rows: SessionRestartRunResult,
    ) = SessionRestartRun(
        runId = "run-1",
        state = SessionRestartRunStates.DONE,
        total = rows.size,
        done = rows.size,
        startedAt = finishedAt - 1_000L,
        finishedAt = finishedAt,
        results = rows.toList(),
    )

    // ------------------------------------------------------------ the clock --

    @Test
    fun `the countdown is whole minutes, rounded up, and gone once the window is`() {
        assertEquals(1L, retryMinutesLeft(now + 1L, now))
        assertEquals(1L, retryMinutesLeft(now + 30_000L, now), "half a minute is still a minute to wait")
        assertEquals(2L, retryMinutesLeft(now + 60_001L, now))
        assertNull(retryMinutesLeft(now, now), "the window has run out: no countdown")
        assertNull(retryMinutesLeft(now - 1L, now))
        assertNull(retryMinutesLeft(null, now), "nothing named a moment: no countdown")
    }

    // ------------------------------------------------------ where it comes from --

    @Test
    fun `the hub's retryAfter is the next moment`() {
        assertEquals(now + 12_000L, restartRetryAtMillis(retryAfterSeconds = 12L, run = null, nowMs = now))
        assertEquals(now, restartRetryAtMillis(retryAfterSeconds = 0L, run = null, nowMs = now))
    }

    @Test
    fun `a run that skipped rows as restart_too_soon is inside the hub's own window`() {
        val tooSoon = SessionRestartRunResult(
            sessionId = "ses-b",
            machineId = "m1",
            flavor = "dsh",
            status = SessionRestartStatuses.SKIPPED,
            code = "restart_too_soon",
        )
        assertEquals(
            now + SESSION_RESTART_MIN_INTERVAL_MS,
            restartRetryAtMillis(null, finishedRun(finishedAt = now, tooSoon), now),
        )
        // The moment is the run's end, whenever this page reads it: a run that ended a minute ago names
        // nothing (its window is long gone), which is why the dialog shows no countdown for it.
        val old = finishedRun(finishedAt = now - 60_000L, tooSoon)
        assertEquals(now - 60_000L + SESSION_RESTART_MIN_INTERVAL_MS, restartRetryAtMillis(null, old, now))
        assertNull(retryMinutesLeft(restartRetryAtMillis(null, old, now), now))
    }

    @Test
    fun `a run without such a skip names no moment`() {
        assertNull(restartRetryAtMillis(null, finishedRun(finishedAt = now, failedRow), now))
        // Still running: its rows have not been settled, so nothing is known yet.
        assertNull(
            restartRetryAtMillis(
                null,
                SessionRestartRun(runId = "run-2", state = SessionRestartRunStates.RUNNING, startedAt = now),
                now,
            ),
        )
        assertNull(restartRetryAtMillis(null, null, now))
    }

    @Test
    fun `the refusal's body names the wait, under any of the three keys the hub writes`() {
        val body = """{"ok":false,"code":"restart_too_soon","retryAfter":12}"""
        assertEquals(12L, restartRetryAfterSeconds(ApiError(429, "restart_too_soon", body)))
        assertEquals(12L, restartRetryAfterSeconds(ApiError(429, "restart_too_soon", """{"retryAfterSeconds":12}""")))
        assertEquals(12L, restartRetryAfterSeconds(ApiError(429, "restart_too_soon", """{"retry_after":12}""")))
        // A refusal about something else is not a wait, and a 429 with no body names nothing.
        assertNull(restartRetryAfterSeconds(ApiError(409, "run_in_progress", body)))
        assertNull(restartRetryAfterSeconds(ApiError(429, "restart_too_soon", null)))
        assertNull(restartRetryAfterSeconds(ApiError(429, "restart_too_soon", """{"retryAfter":"soon"}""")))
        assertNull(restartRetryAfterSeconds(IllegalStateException("not the hub's answer")))
    }

    // ------------------------------------------------------------ the machine --

    private class FakeGateway(
        var run: SessionRestartRun?,
    ) : SessionRestartGateway {
        val starts = AtomicInteger()
        var refusal: Exception? = null

        override suspend fun runAll(request: SessionRestartAllRequest): SessionRestartRunStarted {
            starts.incrementAndGet()
            val thrown = refusal
            if (thrown != null) throw thrown
            return SessionRestartRunStarted(runId = run?.runId ?: "run-1")
        }

        override suspend fun currentRun(): SessionRestartRun? = run
        override suspend fun run(runId: String): SessionRestartRun = run ?: error("no run")
        override suspend fun cancelRun(runId: String): SessionRestartCancelResponse = SessionRestartCancelResponse()
    }

    @Test
    fun `a refused retry names the wait, and inside it no second ask goes out`() =
        runTest(kotlinx.coroutines.test.UnconfinedTestDispatcher()) {
        val tooSoon = SessionRestartRunResult(
            sessionId = "ses-b",
            machineId = "m1",
            flavor = "dsh",
            status = SessionRestartStatuses.SKIPPED,
            code = "restart_too_soon",
        )
        // The run ended a minute ago: its own window is long past, so a retry may go out.
        val gateway = FakeGateway(finishedRun(finishedAt = now - 60_000L, failedRow, tooSoon))
        val machine = RestartSessionsMachine(gateway, this, nowMs = { now })
        // The confirm starts a run; this fixture's answer is the one the watch reads.
        machine.ask()
        machine.start(includeBusy = false)
        assertEquals(RestartStage.DONE, machine.state.value.stage)
        // The run's own `restart_too_soon` skip names the end of its window — already behind this clock.
        assertEquals(now - 60_000L + SESSION_RESTART_MIN_INTERVAL_MS, machine.state.value.retryAtMillis)
        assertEquals(1, machine.state.value.failed.size)

        // A click on Retry is refused with the hub's own wait: the button would say 20 minutes... 20 seconds.
        gateway.refusal = ApiError(429, "restart_too_soon", """{"code":"restart_too_soon","retryAfter":20}""")
        machine.retryFailed()
        assertEquals(now + 20_000L, machine.state.value.retryAtMillis)
        assertEquals(RestartFailure.START, machine.state.value.error)
        val startsAfterRefusal = gateway.starts.get()

        // Inside that window nothing is asked: the click does not reach the hub.
        machine.retryFailed()
        assertEquals(startsAfterRefusal, gateway.starts.get())
        assertEquals(RestartStage.DONE, machine.state.value.stage, "the run it came from is still the one shown")
    }

    // ------------------------------------------------------------- the dialog --

    @Test
    fun `the retry button counts minutes, waits, and says the window has to run out`() {
        val state = RestartSessionsState(
            stage = RestartStage.DONE,
            run = finishedRun(finishedAt = System.currentTimeMillis(), failedRow),
            retryAtMillis = System.currentTimeMillis() + 90_000L,
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    RestartSessionsDialog(
                        state = state,
                        onlineCount = 1,
                        onStart = {},
                        onCancel = {},
                        onRetryFailed = {},
                        onDismiss = {},
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("restart-retry-window").assertIsDisplayed()
        compose.onNodeWithTag("restart-retry-failed").assertIsNotEnabled()
        compose.onNodeWithText("Again in 2 min").assertIsDisplayed()
        // The way out stays where it was: the countdown's sentence lives with the run's own words, not in the
        // footer row the buttons share (a long sentence there pushed them off the dialog).
        compose.onNodeWithTag("restart-close").assertIsDisplayed()
        // The words of the run's own failure are still under the rows.
        compose.onNodeWithText("The session did not come back in a process of the installed build").assertIsDisplayed()
    }

    @Test
    fun `without a named moment the retry is the plain button, with no countdown`() {
        val state = RestartSessionsState(
            stage = RestartStage.DONE,
            run = finishedRun(finishedAt = System.currentTimeMillis() - 600_000L, failedRow),
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    RestartSessionsDialog(
                        state = state,
                        onlineCount = 1,
                        onStart = {},
                        onCancel = {},
                        onRetryFailed = {},
                        onDismiss = {},
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("restart-retry-window").assertDoesNotExist()
        compose.onNodeWithText("Retry the 1 that failed").assertIsDisplayed()
    }
}
