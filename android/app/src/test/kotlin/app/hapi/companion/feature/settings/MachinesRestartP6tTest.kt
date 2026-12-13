package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import app.hapi.protocol.wire.SessionRestartPlanCounts
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartStaleJob
import app.hapi.protocol.wire.SessionRestartStatuses
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6t C and D: the Machines page's restart controls and the run dialog's
 * progress.
 *
 * - One machine's restart button is **there whatever the run is doing** and
 *   says so with `disabled`: a button that vanishes moves the row and takes the
 *   focus with it (web `restartDisabled`, 2026-12-11 audit).
 * - It names its machine: "Restart this machine's sessions" is the same label on
 *   every row, and a screen reader listing them has nothing to tell one from
 *   another (WCAG 2.4.6 / 2.5.3).
 * - Clearing a stale background-job record names the session whose record it
 *   is, so a list of identical buttons is not a list of identical labels.
 * - The run's progress line is not a live region; a separate hidden node is,
 *   and it counts in about ten steps, so a run of eighty sessions does not talk
 *   over everything else the reader says.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class MachinesRestartP6tTest {
    @get:Rule val compose = createComposeRule()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private fun word(id: Int, vararg args: Any): String = app.getString(id, *args)

    private fun machine(id: String, host: String = "hal.local"): Machine = Machine(
        id = id,
        namespace = "default",
        seq = 1,
        createdAt = 0,
        updatedAt = 0,
        active = true,
        activeAt = 0,
        metadata = MachineMetadata(host = host, platform = "darwin", happyCliVersion = "0.36.7"),
        metadataVersion = 1,
        runnerState = null,
        runnerStateVersion = 0,
    )

    private fun online(total: Int, vararg perMachine: Pair<String, Int>) = OnlineSessions(
        total = total,
        byMachine = perMachine.toMap(),
        names = emptyMap(),
    )

    private fun row(status: String, sessionId: String = "s1") = SessionRestartRunResult(
        sessionId = sessionId,
        machineId = "m1",
        flavor = "dsh",
        status = status,
    )

    private fun run(total: Int, done: Int, vararg rows: SessionRestartRunResult) = SessionRestartRun(
        runId = "run-1",
        state = "running",
        total = total,
        done = done,
        startedAt = 1,
        results = rows.toList(),
    )

    private fun mount(
        restart: RestartSessionsState = RestartSessionsState(),
        sessionName: (String) -> String? = { null },
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                MachinesScreenContent(
                    machines = listOf(machine("m1"), machine("m2", host = "studio.local")),
                    online = online(2, "m1" to 2),
                    restart = restart,
                    isOwner = true,
                    onBack = {},
                    onRename = { _, _ -> RenameOutcome.Saved },
                    machineName = { id -> id },
                    sessionName = sessionName,
                )
            }
        }
        compose.waitForIdle()
    }

    // ------------------------------------------------- the machine button --

    @Test
    fun `the machine's restart button is there and enabled when nothing runs`() {
        mount()

        compose.onAllNodesWithTag("restart-machine-button")[0].assertIsDisplayed().assertIsEnabled()
    }

    @Test
    fun `with a run open the button stays where it is, and waits`() {
        mount(restart = RestartSessionsState(stage = RestartStage.RUNNING, run = run(3, 1, row("restarted"))))

        // Still mounted: a button that vanishes moves the row under the operator's finger (and drops the focus).
        compose.onAllNodesWithTag("restart-machine-button")[0].assertIsDisplayed().assertIsNotEnabled()
    }

    @Test
    fun `the button names the machine whose sessions it would restart`() {
        mount()

        compose.onAllNodesWithTag("restart-machine-button")[0].assert(
            SemanticsMatcher.expectValue(
                SemanticsProperties.ContentDescription,
                listOf(word(R.string.restart_all_machine_button_for, "hal.local")),
            ),
        )
    }

    // ------------------------------------------------------ stale meters --

    @Test
    fun `clearing a stale record names the session whose record it is`() {
        val stale = SessionRestartStaleJob(sessionId = "s-nightly", jobKey = "import", startedAt = 1, heartbeatAt = 2)
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.CONFIRM,
                staleMeters = listOf(stale),
                preview = SessionRestartPlanCounts(total = 2, queued = 2, skipped = 0, staleJobs = 1),
            ),
            sessionName = { id -> if (id == "s-nightly") "Nightly" else null },
        )

        compose.onNodeWithTag("restart-clear-stale-s-nightly").assert(
            SemanticsMatcher.expectValue(
                SemanticsProperties.ContentDescription,
                listOf(word(R.string.restart_all_stale_clear_for, "Nightly")),
            ),
        )
    }

    // --------------------------------------------------------- progress --

    @Test
    fun `the visible progress line is not the live region`() {
        mount(restart = RestartSessionsState(stage = RestartStage.RUNNING, run = run(3, 2, row("restarted"), row("resuming", "s2"))))

        // The eye's line reads exactly, and says nothing out loud.
        compose.onNodeWithTag("restart-progress").assertIsDisplayed()
        compose.onNodeWithTag("restart-progress").assert(
            SemanticsMatcher.keyNotDefined(SemanticsProperties.LiveRegion),
        )
        compose.onNodeWithTag("restart-progress-announcement").assert(
            SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, LiveRegionMode.Polite),
        )
    }

    @Test
    fun `the spoken count is coarsened to about ten steps of the run`() {
        // 82 sessions, 17 done, the session being worked on named: the reader hears 16 of 82, not every increment.
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.RUNNING,
                run = run(82, 17, row("restarted"), row("resuming", "s2")),
            ),
            sessionName = { id -> if (id == "s2") "Nightly" else null },
        )

        // The eye's line is exact…
        compose.onNodeWithTag("restart-progress").assertTextEquals(word(R.string.restart_all_progress, 17, 82, "Nightly"))
        // …and the spoken one has moved on to the tenth step (8), so 17 is said as 16.
        compose.onNodeWithTag("restart-progress-announcement")
            .assertTextEquals(word(R.string.restart_all_progress, 16, 82, "Nightly"))
    }

    @Test
    fun `a run of ten or fewer is spoken exactly`() {
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.RUNNING,
                run = run(9, 5, row("restarted"), row("queued", "s2")),
            ),
        )
        // Bucket = 1 for a run of nine: 5 of 9, exactly — nothing is coarsened.
        compose.onNodeWithTag("restart-progress-announcement")
            .assertTextEquals(word(R.string.restart_all_progress_count, 5, 9))
        // The eye's line says the same number here — a run of nine has no step to lose.
        compose.onNodeWithTag("restart-progress").assertTextEquals(word(R.string.restart_all_progress_count, 5, 9))
    }

    @Test
    fun `a finished run says how many were restarted`() {
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.DONE,
                run = run(9, 9, row("restarted"), row("restarted", "s2")),
            ),
        )
        compose.onNodeWithTag("restart-progress-announcement")
            .assertTextEquals(word(R.string.restart_all_progress_done, 9, 9))
    }

    // ------------------------------------------- the coarsening, in the raw --

    @Test
    fun `a tenth of the run is the step, and a short run has no step at all`() {
        assertEquals(0, restartSpokenDone(0, 82))
        assertEquals(8, restartSpokenDone(9, 82))
        assertEquals(16, restartSpokenDone(17, 82))
        assertEquals(80, restartSpokenDone(81, 82))
        // The last step is 80 too: a finished run is said exactly, by its own sentence (`live.done`).
        assertEquals(80, restartSpokenDone(82, 82))
        // A run of ten or fewer is spoken exactly: nothing to coarsen.
        assertEquals(5, restartSpokenDone(5, 9))
        assertEquals(10, restartSpokenDone(10, 10))
        // A run whose total is not known yet still speaks, one step at a time.
        assertEquals(3, restartSpokenDone(3, 0))
    }

    @Test
    fun `a cancelled run says it was cancelled, and a run not yet started says so`() {
        assertEquals(RestartAnnouncement.Starting, restartAnnouncement(RestartStage.STARTING, null))
        assertEquals(RestartAnnouncement.Cancelled, restartAnnouncement(RestartStage.CANCELLED, run(3, 1, row("restarted"))))
        assertEquals(RestartAnnouncement.Done(3, 3), restartAnnouncement(RestartStage.DONE, run(3, 3, row("restarted"))))
        assertEquals(RestartAnnouncement.Count(0, 82), restartAnnouncement(RestartStage.RUNNING, run(82, 3, row("queued"))))
    }
}
