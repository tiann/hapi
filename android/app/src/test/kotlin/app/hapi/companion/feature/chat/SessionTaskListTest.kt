package app.hapi.companion.feature.chat

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.SessionTasksState
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskError
import app.hapi.protocol.wire.SessionTaskItem
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * What the pending panel does with the session's tasks (web `SessionTaskList`
 * and its rows): what it lists, what each row's buttons ask of the session,
 * the question delete asks first, what waits while a change is out, and when
 * nothing of the tasks is drawn.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class SessionTaskListTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val now = 1_797_000_000_000L
    private val minute = 60_000L

    private class Asks {
        val paused = mutableListOf<Pair<String, Boolean>>()
        val ran = mutableListOf<String>()
        val deleted = mutableListOf<String>()
        var retried = 0
    }

    private class Panel(initial: SessionTasksState, open: Boolean = true) {
        var state by mutableStateOf(initial)
        var open by mutableStateOf(open)
    }

    private fun mount(panel: Panel, asks: Asks = Asks()) {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxSize()) {
                        PendingPanelHost(
                            rows = emptyList(),
                            tasks = SessionTasksUi(
                                panel.state,
                                onSetPaused = { id, paused -> asks.paused += id to paused },
                                onRunNow = { asks.ran += it },
                                onDelete = { asks.deleted += it },
                                onRetry = { asks.retried += 1 },
                            ),
                            open = panel.open,
                            onOpenChange = { panel.open = it },
                            onSteer = {},
                            onDeliverNow = {},
                            onRetry = {},
                            onEdit = {},
                            onCancel = {},
                            composerHeight = { 130.dp },
                            modifier = Modifier.fillMaxSize(),
                            now = { now },
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun task(
        id: String,
        kind: String = SessionTask.KIND_REPEAT,
        state: String = SessionTask.STATE_ACTIVE,
        runCount: Int = 0,
        totalRuns: Int? = null,
        pending: Boolean = false,
        nextRunAt: Long? = now + 2 * minute,
        lastError: String? = null,
        items: List<String> = listOf("check the dependencies for security updates"),
    ) = SessionTask(
        id = id, sessionId = "s", kind = kind, state = state, items = items.map { SessionTaskItem(it) }, intervalMs = 600_000,
        runCount = runCount, totalRuns = totalRuns, nextRunAt = nextRunAt, pending = pending, lastError = lastError, startAt = now,
    )

    private val two = listOf(
        task("a", runCount = 3),
        task("b", kind = SessionTask.KIND_QUEUE, runCount = 1, totalRuns = 3, nextRunAt = now + 6 * minute, items = listOf("run the tests", "compare with yesterday", "write it up")),
    )

    private fun said(res: Int, vararg args: Any) = context.getString(res, *args)

    @Test
    fun `the tasks are listed with what kind each is how far it has got how often it runs and when next`() {
        mount(Panel(SessionTasksState(tasks = two, loaded = true)))
        compose.onNodeWithText(said(R.string.tasks_title)).assertIsDisplayed()
        compose.onNodeWithText("· 2").assertIsDisplayed()
        compose.onAllNodesWithTag("task-row").assertCountEquals(2)

        compose.onNodeWithText(said(R.string.tasks_kind_repeat)).assertIsDisplayed()
        compose.onNodeWithText(said(R.string.tasks_every, said(R.string.tasks_unit_minutes, "10"))).assertIsDisplayed()
        compose.onNodeWithText("check the dependencies for security updates").assertIsDisplayed()
        compose.onNodeWithText(said(R.string.tasks_kind_queue)).assertIsDisplayed()
        compose.onNodeWithText(said(R.string.tasks_progress, 1, 3)).assertIsDisplayed()
        compose.onNodeWithText(said(R.string.tasks_gap, said(R.string.tasks_unit_minutes, "10"))).assertIsDisplayed()
        // The queue's next prompt, not the one it sent.
        compose.onNodeWithText("compare with yesterday").assertIsDisplayed()
        compose.onNodeWithText("run the tests", substring = true).assertDoesNotExist()
        compose.onAllNodesWithText(said(R.string.tasks_next_run, "in 2m")).assertCountEquals(1)
        compose.onAllNodesWithText(said(R.string.tasks_next_run, "in 6m")).assertCountEquals(1)
        // The two rules under the list: the first only while there is a repeat task.
        compose.onNodeWithText(said(R.string.tasks_hint_skip)).assertIsDisplayed()
        compose.onNodeWithText(said(R.string.tasks_hint_wake)).assertIsDisplayed()
    }

    @Test
    fun `pause and resume reach the session with the task they are pressed on`() {
        val asks = Asks()
        mount(Panel(SessionTasksState(tasks = listOf(task("a"), task("b", state = SessionTask.STATE_PAUSED, nextRunAt = null)), loaded = true)), asks)
        compose.onAllNodesWithTag("task-toggle")[0].assertContentDescriptionEquals(said(R.string.tasks_pause))
        compose.onAllNodesWithTag("task-toggle")[1].assertContentDescriptionEquals(said(R.string.tasks_resume))
        // A paused task says so where the others say when.
        compose.onNodeWithText(said(R.string.tasks_paused)).assertIsDisplayed()

        compose.onAllNodesWithTag("task-toggle")[0].performClick()
        compose.onAllNodesWithTag("task-toggle")[1].performClick()
        assertEquals(listOf("a" to true, "b" to false), asks.paused)
        assertTrue(asks.ran.isEmpty() && asks.deleted.isEmpty())
    }

    @Test
    fun `run now reaches the session unless a prompt of the task is still waiting`() {
        val asks = Asks()
        mount(Panel(SessionTasksState(tasks = listOf(task("a", pending = true, runCount = 1, nextRunAt = null), task("b")), loaded = true)), asks)
        // The hub keeps one prompt per task: the button waits and says why.
        compose.onAllNodesWithTag("task-run-now")[0].assertIsNotEnabled()
        compose.onAllNodesWithTag("task-run-now")[0].assertContentDescriptionEquals(said(R.string.tasks_prompt_pending))
        compose.onNodeWithText(said(R.string.tasks_sent_waiting)).assertIsDisplayed()
        compose.onAllNodesWithTag("task-run-now")[1].assertIsEnabled()
        compose.onAllNodesWithTag("task-run-now")[1].assertContentDescriptionEquals(said(R.string.tasks_run_now))

        compose.onAllNodesWithTag("task-run-now")[1].performClick()
        assertEquals(listOf("b"), asks.ran)
    }

    @Test
    fun `delete asks in the row and keep or delete answers it`() {
        val asks = Asks()
        mount(Panel(SessionTasksState(tasks = listOf(task("a"), task("b")), loaded = true)), asks)
        compose.onAllNodesWithTag("task-delete")[0].performClick()
        // The line under the prompt becomes the question, and the buttons become Keep task and Delete.
        compose.onNodeWithText(said(R.string.tasks_confirm_delete)).assertIsDisplayed()
        compose.onAllNodesWithTag("task-status").assertCountEquals(1)
        compose.onAllNodesWithTag("task-toggle").assertCountEquals(1)
        compose.onNodeWithText(said(R.string.tasks_keep_task)).assertIsDisplayed()
        compose.onNodeWithText(said(R.string.tasks_confirm_delete_button)).assertIsDisplayed()
        // The other row is as it was.
        compose.onAllNodesWithTag("task-delete").assertCountEquals(1)

        compose.onNodeWithTag("task-keep").performClick()
        compose.onAllNodesWithTag("task-status").assertCountEquals(2)
        compose.onAllNodesWithTag("task-delete").assertCountEquals(2)
        assertTrue(asks.deleted.isEmpty())

        compose.onAllNodesWithTag("task-delete")[0].performClick()
        compose.onNodeWithTag("task-confirm-delete").performClick()
        assertEquals(listOf("a"), asks.deleted)
        assertTrue(asks.paused.isEmpty() && asks.ran.isEmpty())
    }

    @Test
    fun `while a change is out the row waits and its neighbours do not`() {
        mount(Panel(SessionTasksState(tasks = two, loaded = true, busy = setOf("a"))))
        for (tag in listOf("task-toggle", "task-run-now", "task-delete")) {
            compose.onAllNodesWithTag(tag)[0].assertIsNotEnabled()
            compose.onAllNodesWithTag(tag)[1].assertIsEnabled()
        }
    }

    @Test
    fun `what holds a task up is said under its prompt`() {
        mount(Panel(SessionTasksState(tasks = listOf(task("a", nextRunAt = now - minute, lastError = SessionTaskError.MACHINE_OFFLINE)), loaded = true)))
        compose.onNodeWithText(said(R.string.tasks_error_machine_offline)).assertIsDisplayed()
        compose.onNodeWithText(said(R.string.tasks_next_run, "soon")).assertDoesNotExist()
    }

    @Test
    fun `a failed read says so and its retry asks again`() {
        val asks = Asks()
        mount(Panel(SessionTasksState(loaded = true, error = "HTTP 500")), asks)
        compose.onNodeWithText(said(R.string.tasks_load_failed)).assertIsDisplayed()
        compose.onAllNodesWithTag("task-row").assertCountEquals(0)
        // Nothing to count.
        compose.onNodeWithText("· 0").assertDoesNotExist()
        compose.onNodeWithText(said(R.string.tasks_hint_wake)).assertDoesNotExist()

        compose.onNodeWithTag("tasks-retry").performClick()
        assertEquals(1, asks.retried)
    }

    @Test
    fun `nothing of the tasks is drawn before the first answer on a hub without the routes or once the last task is gone`() {
        val panel = Panel(SessionTasksState())
        mount(panel)
        // With nothing to show the open panel closes by itself, as on the web.
        for (state in listOf(SessionTasksState(), SessionTasksState(loaded = true, unsupported = true), SessionTasksState(loaded = true))) {
            panel.state = state
            compose.onAllNodesWithTag("session-tasks").assertCountEquals(0)
            compose.onAllNodesWithTag("pending-panel").assertCountEquals(0)
            compose.onAllNodesWithTag("pending-tab").assertCountEquals(0)
        }
        assertTrue(!panel.open)

        // A task arriving puts the tab there; it opens the panel on the tasks.
        panel.state = SessionTasksState(tasks = two, loaded = true)
        compose.onAllNodesWithTag("pending-tab").assertCountEquals(1)
        compose.onAllNodesWithTag("task-row").assertCountEquals(0)
        compose.onNodeWithTag("pending-tab").performClick()
        compose.onAllNodesWithTag("task-row").assertCountEquals(2)
        // And the last task going takes the panel with it.
        panel.state = SessionTasksState(loaded = true)
        compose.onAllNodesWithTag("task-row").assertCountEquals(0)
        compose.onAllNodesWithTag("pending-panel").assertCountEquals(0)
        compose.onAllNodesWithTag("pending-tab").assertCountEquals(0)
    }

    @Test
    fun `the tab counts the tasks says when the next one goes out and carries a mark when a task needs a look`() {
        val asks = Asks()
        val panel = Panel(SessionTasksState(tasks = two, loaded = true), open = false)
        mount(panel, asks)
        compose.onNodeWithTag("pending-tab").assertContentDescriptionEquals(said(R.string.pending_tab_label_next, 2, "in 2m"))
        compose.onAllNodesWithTag("pending-tab-attention").assertCountEquals(0)
        compose.onAllNodesWithTag("pending-panel").assertCountEquals(0)

        compose.onNodeWithTag("pending-tab").performClick()
        compose.onAllNodesWithTag("task-row").assertCountEquals(2)

        panel.state = SessionTasksState(tasks = two + task("c", nextRunAt = now - minute, lastError = SessionTaskError.SEND_FAILED), loaded = true)
        compose.onNodeWithTag("pending-panel").assertIsDisplayed()
        compose.onNodeWithTag("thread-side-panel-close").performClick()
        compose.onNodeWithTag("pending-tab").assertContentDescriptionEquals(said(R.string.pending_tab_label_next, 3, "in 2m") + ". " + said(R.string.pending_tab_attention))
        compose.onAllNodesWithTag("pending-tab-attention").assertCountEquals(1)
    }

    private fun liveRegion(mode: LiveRegionMode) =
        SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, mode)

    @Test
    fun `a task that is waiting on the clock announces its state and never the countdown`() {
        mount(Panel(SessionTasksState(tasks = listOf(task("a", nextRunAt = now + 2 * minute)), loaded = true)))
        // What a screen reader holds: the state alone, in a live region, so it is
        // said once when it changes — the clock's number is drawn, not read.
        compose.onNodeWithTag("task-status")
            .assert(liveRegion(LiveRegionMode.Polite))
            .assertTextEquals(said(R.string.tasks_status_next_run_live))
        // The line the eye reads still counts down, a minute at a time.
        compose.onAllNodesWithText(said(R.string.tasks_next_run, "in 2m")).assertCountEquals(1)
    }

    @Test
    fun `a state that does not tick is announced as the words it is drawn in`() {
        mount(
            Panel(
                SessionTasksState(
                    tasks = listOf(
                        task("a", state = SessionTask.STATE_PAUSED, nextRunAt = null),
                        task("b", pending = true, runCount = 1, nextRunAt = null),
                    ),
                    loaded = true,
                ),
            ),
        )
        val status = compose.onAllNodesWithTag("task-status")
        status.assertCountEquals(2)
        status[0].assert(liveRegion(LiveRegionMode.Polite)).assertTextEquals(said(R.string.tasks_paused))
        status[1].assert(liveRegion(LiveRegionMode.Polite)).assertTextEquals(said(R.string.tasks_sent_waiting))
    }

    @Test
    fun `a list that could not be read puts the tab there with its mark`() {
        mount(Panel(SessionTasksState(loaded = true, error = "EIO"), open = false))
        compose.onNodeWithTag("pending-tab").assertContentDescriptionEquals(said(R.string.pending_tab_label, 0) + ". " + said(R.string.pending_tab_attention))
        compose.onAllNodesWithTag("pending-tab-attention").assertCountEquals(1)
    }
}
