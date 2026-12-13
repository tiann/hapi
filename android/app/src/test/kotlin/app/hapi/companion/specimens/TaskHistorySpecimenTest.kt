package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.composer.ScheduleTimePicker
import app.hapi.companion.feature.chat.tasks.TaskHistorySource
import app.hapi.companion.feature.chat.tasks.TaskMaker
import app.hapi.companion.feature.chat.tasks.TaskPickerBridge
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.TaskHistory
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskRun
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The clock panel's History as Android draws it next to the web client's own shots
 * (`_style-parity/web-ref-usage/zh-CN-{light,dark}/taskhistory-*.png`, 2026-12-06, `webref/taskhistory-shoot.cjs`):
 * the runs of the session's tasks in place of the forms. The same 412 × 915 viewport and the same runs, in Chinese as on
 * the web; the web's measurements asserted where the two are laid out alike.
 *
 * The clock panel is drawn at the foot of the canvas with 12 around it, where the web's sheet stands (on the app it sits
 * above the composer card). The times are the moment of the run's: the shots hold whatever the clock says.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class TaskHistorySpecimenTest {
    @get:Rule val compose = createComposeRule()
    private val now = 1_797_000_000_000L
    private val minute = 60_000L

    /** Web `history`: six runs, newest first — every kind of outcome, a preview that runs to two lines. */
    private val six = listOf(
        run("r1", SessionTask.KIND_QUEUE, 3, "sent", ago = 2 * minute, takenAgo = 90_000, preview = "把结论写成一段话，发到 #daily-ci"),
        run("r2", SessionTask.KIND_REPEAT, null, "sent", ago = 9 * minute, preview = "每天早上看一下 CI 有没有红的，有的话把失败的测试名列出来，贴到 #daily-ci 里"),
        run("r3", SessionTask.KIND_REPEAT, null, "skipped", ago = 39 * minute, preview = "每天早上看一下 CI 有没有红的"),
        run("r4", SessionTask.KIND_REPEAT, null, "failed", ago = 26 * 60 * minute, detail = "machine_offline", preview = "每天早上看一下 CI 有没有红的"),
        run("r5", SessionTask.KIND_QUEUE, 2, "cancelled", ago = 27 * 60 * minute, detail = "cancel_unconfirmed", preview = "看看失败的和昨天比有没有新的"),
        run("r6", SessionTask.KIND_REPEAT, null, "failed", ago = 50 * 60 * minute, detail = "send_failed", preview = "先跑一遍测试，把失败的记下来"),
    )

    /** Web `history-long`: thirty runs, every third a queue's. */
    private val thirty = (0 until 30).map { i ->
        run(
            "r$i", if (i % 3 == 0) SessionTask.KIND_QUEUE else SessionTask.KIND_REPEAT, if (i % 3 == 0) i / 3 % 3 + 1 else null,
            listOf("sent", "skipped", "failed")[i % 3], ago = 5 * minute + i * 47 * minute,
            takenAgo = if (i % 3 == 0) 30_000 else null, detail = if (i % 3 == 2) "session_unavailable" else null,
            preview = if (i % 2 == 1) "每天早上看一下 CI 有没有红的" else "看看失败的和昨天比有没有新的",
        )
    }

    private fun run(
        id: String, kind: String, number: Int?, outcome: String, ago: Long, takenAgo: Long? = null, detail: String? = null, preview: String,
    ) = SessionTaskRun(
        id = id, sessionId = "s", taskId = "t-$kind", taskKind = kind, runNumber = number, outcome = outcome,
        scheduledFor = now - ago - minute, recordedAt = now - ago, takenAt = takenAgo?.let { now - it }, detail = detail, preview = preview,
    )

    @Test fun runsLight() = sheet("taskhistory-runs", SpecimenTheme.Light, six)
    @Test fun runsDark() = sheet("taskhistory-runs", SpecimenTheme.Dark, six)
    @Test fun failedLight() = sheet("taskhistory-failed", SpecimenTheme.Light, null)
    @Test fun longLight() = sheet("taskhistory-long", SpecimenTheme.Light, thirty)

    /** Web `history`, read from the header down: History 24 tall at the content's right edge, cards 76 and 100 tall, 6 apart. */
    @Test
    fun `the runs are the web's measurements from the header down`() {
        sheet("none", SpecimenTheme.Light, six, capture = false)
        val panel = box("schedule-panel")
        val history = box("schedule-history")
        // The panel's own box sits inside its hairline and the 1dp inside that; its content is 12 further in (25 from the canvas edge on the web).
        assertBox(history, top = panel.top.value + 12f, right = panel.right.value - 12f, height = 24f, what = "the History button")
        val cards = compose.onAllNodesWithTag("task-run", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(6, cards.size)
        val first = boxOf(cards[0])
        assertBox(first, top = panel.top.value + 12f + 24f + 8f, left = panel.left.value + 12f, width = (panel.right - panel.left).value - 24f, height = 76f, what = "the first card (one line of preview)")
        val second = boxOf(cards[1])
        assertBox(second, left = panel.left.value + 12f, width = (panel.right - panel.left).value - 24f, height = 100f, what = "the second card (two lines of preview)")
        assertClose(6.dp, second.top - first.bottom, "6 between cards")
        // Inside a card: 8 and 12; the line under the header 2 below it; the outcome 2 under the prompt; 8 under that.
        val time = box("task-run-time", 0)
        assertBox(time, left = first.left.value + 12f, top = first.top.value + 8f, height = 16f, what = "when it ran")
        val label = box("task-run-label", 0)
        assertClose(8.dp, label.left - time.right, "8 between the time and the task")
        val preview = box("task-run-preview", 0)
        assertBox(preview, left = first.left.value + 12f, top = first.top.value + 8f + 16f + 2f, height = 24f, what = "the prompt's first line")
        val outcome = box("task-run-outcome", 0)
        assertBox(outcome, top = preview.bottom.value + 2f, height = 16f, what = "what became of it")
        assertClose(first.bottom - 8.dp, outcome.bottom, "8 under the last line")
        // The second card's prompt takes two lines of 24, and its outcome follows.
        val preview2 = box("task-run-preview", 1)
        assertBox(preview2, height = 48f, what = "two lines of the prompt")
        // The cancelled run whose cancel was not confirmed has the note under its outcome.
        val notes = compose.onAllNodesWithTag("task-run-unconfirmed", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(1, notes.size)
        assertBox(boxOf(notes[0]), top = box("task-run-outcome", 4).bottom.value + 2f, height = 16f, what = "the unconfirmed-cancel note")
    }

    /** Web `history-long`: the view is 256 at its most and scrolls inside that, as `max-h-64 overflow-y-auto`. */
    @Test
    fun `a long history is 256 tall at the most and scrolls inside that`() {
        sheet("none", SpecimenTheme.Light, thirty, capture = false)
        assertBox(box("task-history"), height = 256f, what = "the view")
        assertEquals(30, compose.onAllNodesWithTag("task-run", useUnmergedTree = true).fetchSemanticsNodes().size)
    }

    /** Web `history-failed`: the sentence, then Retry 8 after it, their row 24 tall with 4 under it. */
    @Test
    fun `a failed load is the sentence and Retry on one line`() {
        sheet("none", SpecimenTheme.Light, null, capture = false)
        val panel = box("schedule-panel")
        val failed = box("task-history-failed")
        assertBox(failed, left = panel.left.value + 12f, top = panel.top.value + 12f + 24f + 8f + 4f, height = 16f, what = "the sentence")
        val retry = box("task-history-retry")
        assertBox(retry, top = panel.top.value + 12f + 24f + 8f, height = 24f, what = "Retry")
        assertClose(8.dp, retry.left - failed.right, "8 between the sentence and Retry")
        assertEquals(0, count("task-run"))
    }

    private fun sheet(name: String, theme: SpecimenTheme, runs: List<SessionTaskRun>?, capture: Boolean = true) {
        val answer = if (runs == null) TaskHistory.Failed(IllegalStateException("database is locked")) else TaskHistory.Runs(runs)
        val bridge = TaskPickerBridge({ "" }, { null }, { null }, TaskMaker { _, _, onDone -> onDone(null) }, TaskHistorySource { answer })
        compose.setContent {
            Page(theme) {
                Box(Modifier.fillMaxSize()) {
                    ScheduleTimePicker(
                        pendingSchedule = null, onSchedule = {}, now = { now }, tasks = bridge,
                        modifier = Modifier.align(Alignment.BottomCenter).padding(12.dp),
                    )
                }
            }
        }
        // History is the header's button: the runs take the forms' place.
        compose.onNodeWithTag("schedule-history").performClick()
        compose.waitForIdle()
        if (capture) compose.captureSpecimen(name, theme)
    }

    private fun count(tag: String) = compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().size

    private fun assertClose(expected: Dp, actual: Dp, what: String, slack: Float = 0.8f) {
        assertTrue(abs(expected.value - actual.value) <= slack, "$what: expected $expected, was $actual")
    }

    private fun assertBox(rect: DpRect, left: Float? = null, top: Float? = null, right: Float? = null, width: Float? = null, height: Float? = null, what: String, slack: Float = 0.8f) {
        left?.let { assertClose(it.dp, rect.left, "$what left", slack) }
        top?.let { assertClose(it.dp, rect.top, "$what top", slack) }
        right?.let { assertClose(it.dp, rect.right, "$what right", slack) }
        width?.let { assertClose(it.dp, rect.right - rect.left, "$what width", slack) }
        height?.let { assertClose(it.dp, rect.bottom - rect.top, "$what height", slack) }
    }

    private fun box(tag: String, index: Int = 0): DpRect = boxOf(compose.onAllNodesWithTag(tag, useUnmergedTree = true)[index].fetchSemanticsNode())

    private fun boxOf(node: SemanticsNode): DpRect = with(compose.density) {
        DpRect(
            node.positionInRoot.x.toDp(), node.positionInRoot.y.toDp(),
            (node.positionInRoot.x + node.size.width).toDp(), (node.positionInRoot.y + node.size.height).toDp(),
        )
    }

    @Composable
    private fun Page(theme: SpecimenTheme, content: @Composable () -> Unit) {
        LocalView.current
        HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
            Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                Box(Modifier.fillMaxSize()) { content() }
            }
        }
    }
}
