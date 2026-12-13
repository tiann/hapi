package app.hapi.companion.feature.chat.tasks

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.R
import app.hapi.companion.feature.chat.composer.ScheduleTimePicker
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.TaskHistory
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskRun
import androidx.test.core.app.ApplicationProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The clock panel's History (web `SessionTaskHistory.tsx`, `ScheduleTaskHistoryToggle` / `ScheduleTaskHistoryView`):
 * how a run is worded, what the view says while it asks, when the hub fails or has no route, and the
 * header's toggle swapping the forms for the runs and back.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class TaskHistoryTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val at = 1_797_000_000_000L

    private fun said(res: Int, vararg args: Any) = context.getString(res, *args)

    private fun run(
        id: String,
        kind: String = SessionTask.KIND_REPEAT,
        number: Int? = null,
        outcome: String,
        takenAt: Long? = null,
        detail: String? = null,
        preview: String? = "每天早上看一下 CI 有没有红的",
    ) = SessionTaskRun(
        id = id, sessionId = "s", taskId = "t-$kind", taskKind = kind, runNumber = number, outcome = outcome,
        scheduledFor = at, recordedAt = at, takenAt = takenAt, detail = detail, preview = preview,
    )

    private fun words() = RunWords(
        sentWaiting = said(R.string.tasks_run_sent_waiting),
        takenAt = { said(R.string.tasks_run_taken_at, it) },
        skipped = said(R.string.tasks_run_skipped),
        failed = { if (it != null) said(R.string.tasks_run_failed_with, it) else said(R.string.tasks_run_outcome_failed) },
        cancelled = said(R.string.tasks_run_cancelled),
        reason = { code ->
            when (code) {
                "machine_offline" -> said(R.string.tasks_run_failed_reason_machine_offline)
                "session_unavailable" -> said(R.string.tasks_run_failed_reason_session_unavailable)
                "session_archived" -> said(R.string.tasks_run_failed_reason_session_archived)
                "prompt_indeterminate" -> said(R.string.tasks_run_failed_reason_prompt_indeterminate)
                "prompt_not_taken" -> said(R.string.tasks_run_failed_reason_prompt_not_taken)
                "send_failed" -> said(R.string.tasks_run_failed_reason_send_failed)
                else -> null
            }
        },
    )

    private val time: (Long) -> String = { "12月6日 05:52" }

    // ------------------------------------------------------------------ how a run is worded --

    @Test
    fun `a queue's run says which prompt it was and a repeat task's says the kind`() {
        val queue = said(R.string.tasks_kind_queue)
        val repeat = said(R.string.tasks_kind_repeat)
        val numbered: (Int) -> String = { said(R.string.tasks_run_numbered, queue, it) }
        assertEquals(said(R.string.tasks_run_numbered, queue, 3), runLabel(run("r", SessionTask.KIND_QUEUE, 3, "sent"), queue, repeat, numbered))
        assertEquals(queue, runLabel(run("r", SessionTask.KIND_QUEUE, null, "skipped"), queue, repeat, numbered))
        assertEquals(repeat, runLabel(run("r", SessionTask.KIND_REPEAT, 3, "sent"), queue, repeat, numbered))
        assertEquals(repeat, runLabel(run("r", outcome = "sent"), queue, repeat, numbered))
    }

    @Test
    fun `what became of a run - sent and taken or waiting, skipped, failed with or without a reason, cancelled`() {
        assertEquals(RunLine(said(R.string.tasks_run_sent_waiting), warning = false), runLine(run("r", outcome = "sent"), words(), time))
        assertEquals(RunLine(said(R.string.tasks_run_taken_at, "12月6日 05:52"), warning = false), runLine(run("r", outcome = "sent", takenAt = at), words(), time))
        assertEquals(RunLine(said(R.string.tasks_run_skipped), warning = false), runLine(run("r", outcome = "skipped", detail = "agent_busy"), words(), time))
        assertEquals(
            RunLine(said(R.string.tasks_run_failed_with, said(R.string.tasks_run_failed_reason_machine_offline)), warning = true),
            runLine(run("r", outcome = "failed", detail = "machine_offline"), words(), time),
        )
        assertEquals(RunLine(said(R.string.tasks_run_outcome_failed), warning = true), runLine(run("r", outcome = "failed", detail = "something_new"), words(), time))
        assertEquals(RunLine(said(R.string.tasks_run_outcome_failed), warning = true), runLine(run("r", outcome = "failed"), words(), time))
        assertEquals(RunLine(said(R.string.tasks_run_cancelled), warning = false), runLine(run("r", outcome = "cancelled", detail = "cancel_unconfirmed"), words(), time))
        assertNull(runLine(run("r", outcome = "something_else"), words(), time))
    }

    @Test
    fun `every failure the hub words itself has its sentence and nothing else has`() {
        for (code in TASK_RUN_FAILURES) assertTrue(words().reason(code) != null, code)
        assertNull(words().reason("agent_busy"))
        assertNull(words().reason("cancel_unconfirmed"))
    }

    @Test
    fun `only a run whose cancel no CLI confirmed says so`() {
        assertTrue(isCancelUnconfirmed(run("r", outcome = "cancelled", detail = "cancel_unconfirmed")))
        assertFalse(isCancelUnconfirmed(run("r", outcome = "cancelled")))
        assertFalse(isCancelUnconfirmed(run("r", outcome = "failed", detail = "machine_offline")))
    }

    // --------------------------------------------------------------------- the view itself --

    private fun mount(onUnsupported: () -> Unit = {}, answer: suspend () -> TaskHistory) {
        compose.setContent {
            HapiTheme {
                Surface { TaskHistoryView(TaskHistorySource { answer() }, onUnsupported) }
            }
        }
        compose.waitForIdle()
    }

    private fun texts(tag: String) = compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes()
        .map { it.config.getOrNull(SemanticsProperties.Text)?.joinToString("|") { it.text }.orEmpty() }

    @Test
    fun `while the runs are asked for the view says it is loading`() {
        val held = CompletableDeferred<TaskHistory>()
        mount { held.await() }
        compose.onNodeWithTag("task-history-loading").assertIsDisplayed()
        assertEquals(listOf(said(R.string.app_loading)), texts("task-history-loading"))
        assertTrue(texts("task-run").isEmpty())
    }

    @Test
    fun `the runs are listed newest first with when, which task, its prompt and what became of it`() {
        val newest = run("b", SessionTask.KIND_QUEUE, 3, "sent", takenAt = at - 90_000, preview = "把结论写成一段话，发到 #daily-ci")
        val older = run("a", outcome = "failed", detail = "machine_offline", preview = null)
        val cancelled = run("c", SessionTask.KIND_QUEUE, 2, "cancelled", detail = "cancel_unconfirmed", preview = "看看失败的和昨天比有没有新的")
        mount { TaskHistory.Runs(listOf(newest, older, cancelled)) }

        assertEquals(3, texts("task-run-time").size)
        assertEquals(
            listOf(
                said(R.string.tasks_run_numbered, said(R.string.tasks_kind_queue), 3),
                said(R.string.tasks_kind_repeat),
                said(R.string.tasks_run_numbered, said(R.string.tasks_kind_queue), 2),
            ),
            texts("task-run-label"),
        )
        assertEquals(listOf("把结论写成一段话，发到 #daily-ci", "看看失败的和昨天比有没有新的"), texts("task-run-preview"))
        assertEquals(
            listOf(
                said(R.string.tasks_run_taken_at, app.hapi.companion.feature.chat.composer.ScheduleSend.formatScheduledTime(at - 90_000)),
                said(R.string.tasks_run_failed_with, said(R.string.tasks_run_failed_reason_machine_offline)),
                said(R.string.tasks_run_cancelled),
            ),
            texts("task-run-outcome"),
        )
        assertEquals(listOf(said(R.string.tasks_cancel_unconfirmed)), texts("task-run-unconfirmed"))
        // Newest first: the first card is the highest.
        val cards = compose.onAllNodesWithTag("task-run", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(3, cards.size)
        assertTrue(cards[0].positionInRoot.y < cards[1].positionInRoot.y && cards[1].positionInRoot.y < cards[2].positionInRoot.y)
        compose.onNodeWithTag("task-history-empty").assertDoesNotExist()
    }

    @Test
    fun `no runs is said`() {
        mount { TaskHistory.Runs(emptyList()) }
        compose.onNodeWithTag("task-history-empty").assertIsDisplayed()
        assertEquals(listOf(said(R.string.tasks_history_empty)), texts("task-history-empty"))
        assertTrue(texts("task-run").isEmpty())
    }

    @Test
    fun `a failed load says so, with a retry that asks again`() {
        var asks = 0
        mount { if (++asks == 1) TaskHistory.Failed(IllegalStateException("boom")) else TaskHistory.Runs(listOf(run("a", outcome = "sent"))) }
        compose.onNodeWithTag("task-history-failed").assertIsDisplayed()
        assertEquals(listOf(said(R.string.tasks_history_failed)), texts("task-history-failed"))
        assertTrue(texts("task-run").isEmpty())

        compose.onNodeWithTag("task-history-retry").assertIsDisplayed().performClick()
        compose.waitForIdle()

        assertEquals(2, asks)
        assertEquals(1, texts("task-run").size)
        compose.onNodeWithTag("task-history-failed").assertDoesNotExist()
        compose.onNodeWithTag("task-history-retry").assertDoesNotExist()
    }

    @Test
    fun `a hub that turns out not to have the route hands the panel back at once`() {
        var handed = 0
        mount(onUnsupported = { handed++ }) { TaskHistory.Unsupported }
        compose.waitForIdle()
        assertEquals(1, handed)
        assertTrue(texts("task-run").isEmpty())
        compose.onNodeWithTag("task-history-failed").assertDoesNotExist()
        compose.onNodeWithTag("task-history-loading").assertDoesNotExist()
    }

    // ---------------------------------------------------------------- the header's toggle --

    private val nothing = TaskMaker { _, _, onDone -> onDone(null) }

    private fun bridge(history: TaskHistorySource?) = TaskPickerBridge({ "" }, { null }, { null }, nothing, history)

    @Test
    fun `the header's History swaps the forms for the runs and back`() {
        compose.setContent {
            HapiTheme {
                Surface { ScheduleTimePicker(null, {}, tasks = bridge(TaskHistorySource { TaskHistory.Runs(listOf(run("a", outcome = "sent"))) })) }
            }
        }
        compose.onNodeWithTag("schedule-history").assertIsDisplayed()
        compose.onNodeWithTag("schedule-mode-send").assertIsDisplayed()
        compose.onNodeWithTag("task-history").assertDoesNotExist()

        compose.onNodeWithTag("schedule-history").performClick()
        compose.waitForIdle()

        compose.onNodeWithTag("task-history").assertIsDisplayed()
        compose.onNodeWithTag("schedule-mode-send").assertDoesNotExist()
        compose.onNodeWithTag("schedule-tab-relative").assertDoesNotExist()
        compose.onNodeWithTag("schedule-submit", useUnmergedTree = true).assertDoesNotExist()
        assertEquals(1, texts("task-run").size)

        compose.onNodeWithTag("schedule-history").performClick()
        compose.waitForIdle()

        compose.onNodeWithTag("schedule-mode-send").assertIsDisplayed()
        compose.onNodeWithTag("schedule-tab-relative").assertIsDisplayed()
        compose.onNodeWithTag("task-history").assertDoesNotExist()
    }

    @Test
    fun `where the hub has no history route the header has no History`() {
        compose.setContent {
            HapiTheme { Surface { ScheduleTimePicker(null, {}, tasks = bridge(null)) } }
        }
        compose.onNodeWithTag("schedule-mode-send").assertIsDisplayed()
        compose.onNodeWithTag("schedule-history").assertDoesNotExist()
    }

    @Test
    fun `a hub that says it has no route takes the History away and puts the forms back`() {
        var source by mutableStateOf<TaskHistorySource?>(TaskHistorySource { TaskHistory.Unsupported })
        compose.setContent {
            HapiTheme { Surface { ScheduleTimePicker(null, {}, tasks = bridge(source)) } }
        }
        compose.onNodeWithTag("schedule-history").assertIsDisplayed()

        compose.onNodeWithTag("schedule-history").performClick()
        compose.waitForIdle()
        // What the chat does on being handed back: no more source.
        source = null
        compose.waitForIdle()

        compose.onNodeWithTag("schedule-mode-send").assertIsDisplayed()
        compose.onNodeWithTag("schedule-history").assertDoesNotExist()
        compose.onNodeWithTag("task-history").assertDoesNotExist()
    }
}
