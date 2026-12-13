package app.hapi.companion.feature.settings

import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.SemanticsProperties
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import android.app.Application
import androidx.test.core.app.ApplicationProvider
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartStatuses
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P6p: the Machines page's restart controls (web `machines.tsx`) and the run
 * dialog (`RestartSessionsDialog.tsx`) — the owner's gate, the counts, the
 * confirm's `includeBusy` tick, and the progress dialog's polite live region
 * with its cancel / retry / close.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class MachinesRestartScreenTest {
    @get:Rule val compose = createComposeRule()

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

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private fun word(id: Int, vararg args: Any): String = app.getString(id, *args)

    private fun online(total: Int, vararg perMachine: Pair<String, Int>) = OnlineSessions(
        total = total,
        byMachine = perMachine.toMap(),
        names = emptyMap(),
    )

    private fun mount(
        isOwner: Boolean = true,
        online: OnlineSessions = online(2, "m1" to 2),
        restart: RestartSessionsState = RestartSessionsState(),
        onAskAll: () -> Unit = {},
        onAskMachine: (String) -> Unit = {},
        onStart: (Boolean) -> Unit = {},
        onCancel: () -> Unit = {},
        onRetryFailed: () -> Unit = {},
        onDismiss: () -> Unit = {},
        sessionName: (String) -> String? = { null },
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                MachinesScreenContent(
                    machines = listOf(machine(id = "m1"), machine(id = "m2", host = "studio.local")),
                    online = online,
                    restart = restart,
                    isOwner = isOwner,
                    onBack = {},
                    onRename = { _, _ -> RenameOutcome.Saved },
                    machineName = { id -> id },
                    sessionName = sessionName,
                    onAskAll = onAskAll,
                    onAskMachine = onAskMachine,
                    onStart = onStart,
                    onCancel = onCancel,
                    onRetryFailed = onRetryFailed,
                    onDismiss = onDismiss,
                )
            }
        }
        compose.waitForIdle()
    }

    private fun row(status: String, sessionId: String = "s1", code: String? = null, reason: String? = null) =
        SessionRestartRunResult(
            sessionId = sessionId,
            machineId = "m1",
            flavor = "dsh",
            status = status,
            code = code,
            reason = reason,
        )

    private fun run(state: String = "running", vararg rows: SessionRestartRunResult) = SessionRestartRun(
        runId = "run-1",
        state = state,
        total = rows.size,
        done = rows.count { it.status != SessionRestartStatuses.QUEUED },
        startedAt = 1,
        finishedAt = if (state == "running") null else 9,
        results = rows.toList(),
    )

    // ------------------------------------------------------------ the page --

    @Test
    fun `the owner sees how many sessions are online and the button that takes them`() {
        var asked = 0
        mount(isOwner = true, online = online(2, "m1" to 2), onAskAll = { asked += 1 })

        compose.onNodeWithText(word(R.string.restart_all_online_count, 2)).assertIsDisplayed()
        // The web's `role="status"`: the count announces itself without cutting off a screen reader.
        compose.onNodeWithTag("restart-online-count")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, LiveRegionMode.Polite))
        compose.onNodeWithText(word(R.string.restart_all_button)).assertIsEnabled().performClick()
        assertEquals(1, asked)
    }

    @Test
    fun `anyone else sees neither the count nor the button`() {
        mount(isOwner = false, online = online(2, "m1" to 2))

        compose.onAllNodesWithText(word(R.string.restart_all_button)).assertCountEquals(0)
        compose.onAllNodesWithTag("restart-online-count").assertCountEquals(0)
        compose.onAllNodesWithText(word(R.string.restart_all_machine_button)).assertCountEquals(0)
    }

    @Test
    fun `with nothing online the button is there and does nothing`() {
        var asked = 0
        mount(isOwner = true, online = online(0), onAskAll = { asked += 1 })

        compose.onNodeWithText(word(R.string.restart_all_online_count, 0)).assertIsDisplayed()
        compose.onNodeWithText(word(R.string.restart_all_button)).assertIsNotEnabled()
        assertEquals(0, asked)
    }

    @Test
    fun `a machine with sessions online has its own button, one with none does not`() {
        val asked = mutableListOf<String>()
        mount(isOwner = true, online = online(2, "m1" to 2), onAskMachine = { asked += it })

        // One per machine that has sessions to restart: m1's.
        compose.onAllNodesWithText(word(R.string.restart_all_machine_button)).assertCountEquals(1)
        compose.onNodeWithText(word(R.string.restart_all_machine_button)).performClick()
        assertEquals(listOf("m1"), asked)
    }

    @Test
    fun `while a run is open the page's restart controls stand down`() {
        mount(
            isOwner = true,
            online = online(2, "m1" to 2),
            restart = RestartSessionsState(stage = RestartStage.RUNNING, run = run("running", row("ending"))),
        )

        // P6t: one machine's button stays where it is and waits, rather than vanishing under the operator's finger.
        compose.onAllNodesWithTag("restart-machine-button").assertCountEquals(1)
        compose.onNodeWithTag("restart-machine-button").assertIsNotEnabled()
        compose.onNodeWithText(word(R.string.restart_all_button)).assertIsNotEnabled()
    }

    // --------------------------------------------------------- the confirm --

    @Test
    fun `the confirm counts the sessions and can take the ones with a turn in flight`() {
        val starts = mutableListOf<Boolean>()
        mount(
            restart = RestartSessionsState(stage = RestartStage.CONFIRM, machineIds = listOf("m1")),
            online = online(2, "m1" to 2),
            onStart = { starts += it },
        )

        compose.onNodeWithText(word(R.string.restart_all_title)).assertIsDisplayed()
        compose.onNodeWithText(word(R.string.restart_all_description, 2)).assertIsDisplayed()
        // Off unless the operator asks for it: ending a turn is not this button's decision.
        compose.onNodeWithTag("restart-include-busy").assertIsOff()
        compose.onNodeWithText(word(R.string.restart_all_confirm)).performClick()
        assertEquals(listOf(false), starts)

        compose.onNodeWithTag("restart-include-busy").performClick()
        compose.onNodeWithTag("restart-include-busy").assertIsOn()
        compose.onNodeWithText(word(R.string.restart_all_confirm)).performClick()
        assertEquals(listOf(false, true), starts)
    }

    @Test
    fun `a refusal only the owner could avoid says so instead of that something broke`() {
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.CONFIRM,
                error = RestartFailure.OWNER_ONLY,
            ),
        )

        compose.onNodeWithTag("restart-owner-only")
            .assertIsDisplayed()
        compose.onNodeWithText(word(R.string.machines_restart_owner_only)).assertIsDisplayed()
    }

    // -------------------------------------------------------- the progress --

    @Test
    fun `the progress line says which session it is on, and the region that speaks is the hidden one`() {
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.RUNNING,
                run = run("running", row("restarted", "s1"), row("ending", "s2"), row("queued", "s3")),
            ),
            sessionName = { id -> if (id == "s2") "Nightly" else null },
        )

        // P6t: the eye's line reads exactly and says nothing out loud; the one live region is its own node.
        compose.onNodeWithTag("restart-progress").assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.LiveRegion))
        compose.onNodeWithTag("restart-progress-announcement")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, LiveRegionMode.Polite))
        // Two of the three are done (one restarted, one being reopened); the third is still queued.
        // Said twice — the exact line for the eye, and the same number spoken, since a run of three has no step.
        compose.onAllNodesWithText(word(R.string.restart_all_progress, 2, 3, "Nightly")).assertCountEquals(2)
    }

    @Test
    fun `a row says its session, its state and why it was left alone`() {
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.DONE,
                run = run(
                    "done",
                    row("skipped", "s1", code = "permission_needed"),
                    row("skipped", "s2", code = "over_cap"),
                    row("failed", "s3", reason = "The process did not answer"),
                    row("restarted", "s4"),
                ),
            ),
        )

        compose.onAllNodesWithTag("restart-session-row").assertCountEquals(4)
        // The machine that has not allowed Documents yet is named, in the skip's own words.
        compose.onNodeWithText(word(R.string.restart_all_skip_permission_needed, "m1")).assertIsDisplayed()
        // Over the cap is a limit, said as a skip rather than as a fault.
        compose.onNodeWithText(word(R.string.restart_all_skip_over_cap)).assertIsDisplayed()
        // A failure keeps the hub's own words.
        compose.onNodeWithText("The process did not answer").assertIsDisplayed()
        compose.onNodeWithText(word(R.string.restart_all_status_restarted)).assertIsDisplayed()
    }

    @Test
    fun `a running run offers only the cancel that stops what has not started`() {
        var cancels = 0
        mount(
            restart = RestartSessionsState(stage = RestartStage.RUNNING, run = run("running", row("ending"))),
            onCancel = { cancels += 1 },
        )

        compose.onNodeWithText(word(R.string.restart_all_cancel)).performClick()
        assertEquals(1, cancels)
        // Nothing to retry and nothing to close while it goes.
        compose.onAllNodesWithText(word(R.string.restart_all_retry_failed, 1)).assertCountEquals(0)
        compose.onAllNodesWithText(word(R.string.dialog_close)).assertCountEquals(0)
    }

    @Test
    fun `a finished run offers a retry of what failed and a way out`() {
        var retries = 0
        var closes = 0
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.DONE,
                run = run("done", row("restarted", "s1"), row("failed", "s2", reason = "gone")),
            ),
            onRetryFailed = { retries += 1 },
            onDismiss = { closes += 1 },
        )

        compose.onNodeWithText(word(R.string.restart_all_retry_failed, 1)).assertIsDisplayed().performClick()
        assertEquals(1, retries)
        compose.onNodeWithText(word(R.string.dialog_close)).performClick()
        assertEquals(1, closes)
    }

    @Test
    fun `a cancelled run says what was in flight was not interrupted`() {
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.CANCELLED,
                run = run("cancelled", row("restarted", "s1"), row("queued", "s2")),
            ),
        )

        compose.onNodeWithTag("restart-cancelled-note").assertIsDisplayed()
        // The sentence is said twice: under the run's rows for the eye, and by the hidden live region for the reader.
        compose.onAllNodesWithText(word(R.string.restart_all_cancelled_note)).assertCountEquals(2)
        // A run that ended is closable, whatever became of it.
        compose.onNodeWithText(word(R.string.dialog_close)).assertIsDisplayed()
    }

    @Test
    fun `a poll that stopped for good says the run went on without the page, and offers to keep watching`() {
        // P6q: a page that lost the run is not a run that failed — the hub is still restarting sessions. The sentence is
        // about the page (and about what to do next), and the way back in is the run's, not a cancel the page cannot see.
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.RUNNING,
                run = run("running", row("restarted", "s1")),
                error = RestartFailure.WATCH,
                refusal = RestartRefusal(),
            ),
        )

        compose.onNodeWithTag("restart-error").assertIsDisplayed()
        assertTrue(
            compose.onAllNodesWithText(word(R.string.restart_error_watch)).fetchSemanticsNodes().isNotEmpty(),
        )
        compose.onNodeWithTag("restart-keep-watching").assertIsDisplayed()
    }

    @Test
    fun `a start the hub refused says what the hub said, by code`() {
        // A code the page knows is a sentence the reader can act on; the bare code and the hub's English are not.
        mount(
            restart = RestartSessionsState(
                stage = RestartStage.CONFIRM,
                error = RestartFailure.START,
                refusal = RestartRefusal(code = "run_in_progress", status = 409),
            ),
        )

        assertTrue(
            compose.onAllNodesWithText(word(R.string.restart_error_run_in_progress)).fetchSemanticsNodes().isNotEmpty(),
        )
    }

    @Test
    fun `nothing is drawn while no ask is open`() {
        mount(restart = RestartSessionsState())

        compose.onAllNodesWithText(word(R.string.restart_all_title)).assertCountEquals(0)
        compose.onAllNodesWithText(word(R.string.restart_all_progress_title)).assertCountEquals(0)
    }
}
