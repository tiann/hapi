package app.hapi.companion.feature.settings

import androidx.compose.material3.Surface
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SessionRestartPlanCounts
import app.hapi.protocol.wire.SessionRestartStaleJob
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6s A in the confirm itself (web `RestartSessionsDialog.tsx`): the numbers are
 * the hub's plan and not the page's count of online sessions, the reasons behind
 * them are named, a stale background-job record the plan named has its own row
 * and its own button, and what came of clearing it is said next to that list.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class RestartSessionsP6sDialogTest {
    @get:Rule val compose = createComposeRule()

    private var starts = mutableListOf<Boolean>()
    private var previews = mutableListOf<Boolean>()
    private var cleared = mutableListOf<SessionRestartStaleJob>()

    private fun mount(state: RestartSessionsState, onlineCount: Int = 82) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    RestartSessionsDialog(
                        state = state,
                        onlineCount = onlineCount,
                        machineName = { "Home" },
                        sessionName = { id -> "Session $id" },
                        onStart = { starts += it },
                        onCancel = {},
                        onRetryFailed = {},
                        onPreviewPlan = { previews += it },
                        onClearStaleMeter = { cleared += it },
                        onDismiss = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private val meter = SessionRestartStaleJob(
        sessionId = "s1",
        jobKey = "batch.001",
        runId = "r7",
        startedAt = 1_000,
        heartbeatAt = 2_000,
    )

    @Test
    fun `the confirm says what the plan would do, not how many are online`() {
        mount(
            RestartSessionsState(
                stage = RestartStage.CONFIRM,
                preview = SessionRestartPlanCounts(
                    total = 82,
                    queued = 11,
                    skipped = 71,
                    byReason = mapOf("busy_turn" to 50, "not_dsh" to 21),
                    staleJobs = 0,
                ),
            ),
        )

        compose.onNodeWithText("This restarts 11 of the 82 online sessions; the other 71 are left alone.").assertExists()
        // "11 of 82" without a reason reads as a bug: the gates that leave the most alone are named, biggest first.
        compose.onNodeWithText("Left alone: 50 · A turn is in flight in it; 21 · Only dsh sessions are restarted in place.").assertExists()
        // Nothing the plan did not name is claimed about stale meters.
        compose.onNodeWithTag("restart-plan-stale-jobs").assertDoesNotExist()
    }

    @Test
    fun `without a plan the confirm says it is estimating from what the page holds`() {
        mount(RestartSessionsState(stage = RestartStage.CONFIRM, preview = null), onlineCount = 3)

        compose.onNodeWithText(
            "3 online sessions will be disconnected and opened again; a turn in flight is left alone unless you ask for it.",
        ).assertExists()
        compose.onNodeWithTag("restart-plan-reasons").assertDoesNotExist()
    }

    @Test
    fun `ticking the box asks the plan again with it`() {
        mount(RestartSessionsState(stage = RestartStage.CONFIRM, preview = SessionRestartPlanCounts(total = 2, queued = 1, skipped = 1)))

        compose.onNodeWithTag("restart-include-busy").performClick()
        compose.waitForIdle()

        assertEquals(listOf(true), previews)
    }

    @Test
    fun `a stale record the plan named has its row, its button, and a clear that names it`() {
        mount(
            RestartSessionsState(
                stage = RestartStage.CONFIRM,
                preview = SessionRestartPlanCounts(
                    total = 3,
                    queued = 1,
                    skipped = 2,
                    byReason = mapOf("not_running" to 2),
                    staleJobs = 1,
                    staleMeters = listOf(meter),
                ),
                staleMeters = listOf(meter),
            ),
        )

        compose.onNodeWithTag("restart-plan-stale-jobs").assertExists()
        compose.onNodeWithText("Stale background-job records").assertExists()
        // P6t: the row's name is for the eye only; the button carries it, so a list of identical buttons is not a list
        // of identical labels for a screen reader.
        compose.onNodeWithTag("restart-clear-stale-s1").assert(
            SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("Clear the background-job record of Session s1")),
        )
        compose.onNodeWithTag("restart-clear-stale-s1").assertIsEnabled().performClick()
        compose.waitForIdle()
        assertEquals(listOf(meter), cleared)
    }

    @Test
    fun `one clear at a time, and not while the run is starting`() {
        mount(
            RestartSessionsState(
                stage = RestartStage.CONFIRM,
                preview = SessionRestartPlanCounts(total = 2, queued = 1, skipped = 1, staleJobs = 1, staleMeters = listOf(meter)),
                staleMeters = listOf(meter),
                clearingMeter = "s1",
            ),
        )

        compose.onNodeWithTag("restart-clear-stale-s1").assertIsNotEnabled()
        compose.onNodeWithText("Clearing…").assertExists()
    }

    @Test
    fun `what a clear came to is said next to the list it was pressed in`() {
        mount(
            RestartSessionsState(
                stage = RestartStage.CONFIRM,
                preview = SessionRestartPlanCounts(total = 1, queued = 1, skipped = 0),
                meterClear = RestartMeterClear("s1", RestartMeterOutcome.CHANGED),
            ),
        )

        compose.onNodeWithText(
            "Session s1: the hub holds a different record now; the details above have been read again.",
        ).assertExists()
    }
}
