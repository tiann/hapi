package app.hapi.companion.specimens

import android.view.View
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.PendingPanelHost
import app.hapi.companion.feature.chat.SessionTasksUi
import app.hapi.companion.feature.chat.composer.ScheduleTimePicker
import app.hapi.companion.feature.chat.tasks.FirstRun
import app.hapi.companion.feature.chat.tasks.TaskDraftsHolder
import app.hapi.companion.feature.chat.tasks.TaskInterval
import app.hapi.companion.feature.chat.tasks.TaskMaker
import app.hapi.companion.feature.chat.tasks.TaskUnit
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.store.SessionTasksState
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskItem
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
 * The forms that make a task and the task row's editor as Android draws them next to the web client's own shots
 * (`_style-parity/web-ref-usage/zh-CN-{light,dark}/taskforms-*.png`, 2026-12-06, `webref/taskforms-shoot.cjs`): the
 * clock panel's Repeat and Queue modes, and the editor open under a task in the pending panel. The same 412 × 915 viewport
 * and the same typed values, in Chinese as on the web; the web's measurements asserted where the two are laid out alike.
 *
 * The clock panel is drawn at the foot of the canvas with 12 around it, where the web's sheet stands (on the app it sits
 * above the composer card); the web's sheet has the History button in its header, which makes that header 4 taller.
 * The web's first run is one date-and-time box; the app's is a date and a time field.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class TaskFormsSpecimenTest {
    @get:Rule val compose = createComposeRule()
    private var view: View? = null
    private val now = 1_797_000_000_000L
    private val minute = 60_000L

    private val nothing = TaskMaker { _, _, onDone -> onDone(null) }

    /** Web `repeat-filled`: a message, every 30 minutes, a first run at a set time, a limit of 5. */
    private val filled = TaskDraftsHolder().apply {
        repeat = app.hapi.companion.feature.chat.tasks.RepeatTaskDraft(
            text = "每天早上看一下 CI 有没有红的，有的话把失败的测试名列出来",
            interval = TaskInterval("30", TaskUnit.HOUR),
            firstRun = FirstRun.At("2026-12-06", "00:02"),
            stopAfterRuns = "5",
        )
    }

    /** Web `queue`: three messages, ten minutes apart. */
    private val three = TaskDraftsHolder().apply {
        queue = app.hapi.companion.feature.chat.tasks.QueueTaskDraft(items = listOf("先跑一遍测试，把失败的记下来", "看看失败的和昨天比有没有新的", "把结论写成一段话"))
    }

    /** What the editor cases list: one repeat task with a limit, and a queue that has sent one of three (web `EDIT_TASKS`). */
    private val repeat = task("t-repeat", kind = SessionTask.KIND_REPEAT, intervalMs = 30 * minute, maxRuns = 5, runCount = 2,
        items = listOf("每天早上看一下 CI 有没有红的，有的话把失败的测试名列出来"))
    private val queue = task("t-queue", kind = SessionTask.KIND_QUEUE, intervalMs = 15 * minute, runCount = 1, totalRuns = 3,
        items = listOf("先跑一遍测试，把失败的记下来", "看看失败的和昨天比有没有新的", "把结论写成一段话"))

    private fun task(id: String, kind: String, intervalMs: Long, maxRuns: Int? = null, runCount: Int = 0, totalRuns: Int? = null, items: List<String>) = SessionTask(
        id = id, sessionId = "s", kind = kind, state = SessionTask.STATE_ACTIVE, items = items.map { SessionTaskItem(it) }, intervalMs = intervalMs,
        maxRuns = maxRuns, runCount = runCount, totalRuns = totalRuns, nextRunAt = now + 2 * minute, startAt = now, lastRunAt = now - 8 * minute,
        createdAt = now, updatedAt = now,
    )

    @Test fun repeatLight() = sheet("taskforms-repeat", SpecimenTheme.Light, repeat = true)
    @Test fun repeatDark() = sheet("taskforms-repeat", SpecimenTheme.Dark, repeat = true)
    @Test fun queueLight() = sheet("taskforms-queue", SpecimenTheme.Light, repeat = false)
    @Test fun queueDark() = sheet("taskforms-queue", SpecimenTheme.Dark, repeat = false)
    @Test fun editorRepeatLight() = panel("tasks-editor-repeat", SpecimenTheme.Light, 0)
    @Test fun editorRepeatDark() = panel("tasks-editor-repeat", SpecimenTheme.Dark, 0)
    @Test fun editorQueueLight() = panel("tasks-editor-queue", SpecimenTheme.Light, 1)

    /** Web `repeat-filled`, read from the mode's name down: every field 38, 8 between, 14 after the prompt's, the button 36. */
    @Test
    fun `the repeat form is the web's measurements from its name down`() {
        sheet("none", SpecimenTheme.Light, repeat = true, capture = false)
        val title = text("循环")
        assertEquals(16f.dp, title.bottom - title.top, "the mode's name: 12/16")
        val pills = all("schedule-mode-send") + all("schedule-mode-repeat") + all("schedule-mode-queue")
        assertEquals(3, pills.size)
        pills.forEach { node ->
            val r = boxOf(node)
            assertClose(title.top + 24.dp, r.top, "the mode switch 8 under the name (the web has no History button yet to make it 28)")
            assertEquals(24.dp, r.bottom - r.top, "a pill: 24 tall")
        }
        assertEquals(4.dp, boxOf(all("schedule-mode-repeat")[0]).left - boxOf(all("schedule-mode-send")[0]).right, "4 between the pills")
        val label = text("内容")
        assertClose(pills[0].let { boxOf(it).bottom } + 8.dp, label.top, "the first label 8 under the pills")
        val message = box("repeat-task-message-box")
        assertEquals(76.dp, message.bottom - message.top, "three rows of 20 in the prompt's field, 16 inside, 38 for one")
        assertClose(label.bottom + 4.dp, message.top, "4 between a label and its field")
        assertClose(25f.dp, message.left, "12 inside the sheet, which stands 12 from the edge")
        assertClose(387f.dp, message.right, "…and so does its field end 12 inside")
        // After a prompt's field the web leaves 14, where other fields leave 8.
        val intervalLabel = text("间隔")
        assertClose(message.bottom + 14.dp, intervalLabel.top, "14 under the prompt's field")
        val number = box("repeat-task-interval-value-box")
        assertClose(intervalLabel.bottom + 4.dp, number.top, "the number 4 under its label")
        assertEquals(38.dp, number.bottom - number.top, "the number's field: 38")
        assertEquals(96.dp, number.right - number.left, "the number's field: 96 wide (`w-24`)")
        val unit = box("repeat-task-interval-unit-box")
        assertClose(number.right + 8.dp, unit.left, "the unit 8 after")
        assertClose(number.top, unit.top, "on the same line")
        assertEquals(38.dp, unit.bottom - unit.top, "the unit: 38")
        val hint = text("如果到点时代理仍在忙，该次执行会被跳过。")
        assertClose(number.bottom + 8.dp, hint.top, "the rule 8 under")
        val firstLabel = text("首次执行")
        assertClose(hint.bottom + 8.dp, firstLabel.top)
        val now = all("repeat-task-first-run-now")[0].let { boxOf(it) }
        val at = all("repeat-task-first-run-at")[0].let { boxOf(it) }
        assertClose(firstLabel.bottom + 4.dp, now.top, "the two pills 4 under the label")
        assertEquals(24.dp, at.bottom - at.top)
        assertEquals(4.dp, at.left - now.right)
        val date = box("repeat-task-first-run-date-box")
        assertClose(at.bottom + 8.dp, date.top, "the time's box 8 under the pills")
        assertEquals(38.dp, date.bottom - date.top)
        val runsLabel = text("执行次数")
        assertClose(date.bottom + 8.dp, runsLabel.top)
        val runs = box("repeat-task-runs-box")
        assertClose(runsLabel.bottom + 4.dp, runs.top)
        val runsHint = text("次，留空则一直循环到手动停止。")
        assertClose(runs.top + 12.dp, runsHint.top, "on the number's baseline")
        assertClose(runs.right + 8.dp, runsHint.left)
        val button = box("repeat-task-create")
        assertClose(runs.bottom + 8.dp, button.top)
        assertEquals(36.dp, button.bottom - button.top, "the button that does the thing: 36")
        assertEquals(message.left, button.left)
        assertEquals(message.right, button.right)
        // The sheet ends 12 under it.
        assertClose(890f.dp, button.bottom, "the button ends 12 and a hairline over the foot of the window, as the web's (890)")
    }

    /** Web `editor-repeat` (the web's shots have its 44px notice above the sheet; here the sheet starts 44 higher): the editor under the row. */
    @Test
    fun `the editor under a repeat task's row is the web's`() {
        panel("none", SpecimenTheme.Light, 0, capture = false)
        // The row as it is without the editor: 100 tall; with it the card is 429.
        val card = box("task-row", 0)
        assertBox(card, left = 60f, top = 159f, width = 340f, height = 429f, what = "the card with its editor")
        val status = text("下次 2分钟后")
        assertClose(235f.dp, status.top, "the row as it was")
        // `mt-2 border-t pt-2`: 8, a hairline, 8 — then the form's 8 between its parts.
        val label = text("内容")
        assertClose(status.bottom + 4.dp + 8.dp + 1.dp + 8.dp, label.top, "8, the hairline and 8 under the status line")
        val message = box("task-edit-message-box")
        assertBox(message, left = 72f, width = 316f, height = 56f, what = "two rows in the prompt's field")
        assertClose(label.bottom + 4.dp, message.top)
        val number = box("task-edit-interval-value-box")
        assertClose(message.bottom + 14.dp, text("间隔").top, "14 under the prompt's field")
        assertClose(text("间隔").bottom + 4.dp, number.top)
        assertEquals(38.dp, number.bottom - number.top)
        val unit = box("task-edit-interval-unit-box")
        assertClose(176f.dp, unit.left, "the unit 8 after the 96-wide number")
        assertClose(388f.dp, unit.right, "ending 12 inside the card")
        val runs = box("task-edit-runs-box")
        assertClose(text("执行次数").bottom + 4.dp, runs.top)
        val save = box("task-save")
        // The web's flex splits 316 − 8 into 153 and 155 (a rounding of its own); half each here.
        assertBox(save, left = 72f, width = 153.5f, height = 38f, what = "save", slack = 1.5f)
        assertClose(text("如果会话未在运行，hub 会先把它恢复。").bottom + 8.dp, save.top)
        val cancel = box("task-cancel")
        assertBox(cancel, left = 233f, width = 154.5f, height = 38f, what = "cancel, 8 after, half the rest", slack = 1.5f)
        assertClose(save.top, cancel.top)
        // 4 between the row and its editor (the card's `gap-1`), and the card ends 8 under the buttons.
        assertClose(cancel.bottom + 8.dp, card.bottom)
        compose.onNodeWithTag("task-save").assertIsNotEnabled()
    }

    /** Web `queue`: the rows with their three buttons, the count and the way to add one, then the rest of the form. */
    @Test
    fun `the queue form is the web's`() {
        sheet("none", SpecimenTheme.Light, repeat = false, capture = false)
        assertEquals(3, all("queue-task-prompt-row").size)
        val first = box("queue-task-prompt-prompt-box", 0)
        assertEquals(56.dp, first.bottom - first.top, "two rows to begin with, as the web's box: a hairline short of its text")
        assertClose(25f.dp, first.left)
        // 32px squares, 2 apart, at the row's top; the last ends 12 inside the sheet.
        val up = box("queue-task-prompt-up", 0)
        val down = box("queue-task-prompt-down", 0)
        val remove = box("queue-task-prompt-remove", 0)
        assertClose(first.top, up.top)
        assertClose(387f.dp, remove.right, "the buttons end 12 inside")
        assertEquals(32.dp, remove.bottom - remove.top)
        assertClose(up.bottom + 2.dp, down.top)
        assertClose(down.bottom + 2.dp, remove.top)
        assertClose(remove.left - 4.dp, first.right, "4 between the prompt and its buttons")
        // A row is as tall as the three buttons: 100; the next stands 8 under.
        val second = box("queue-task-prompt-prompt-box", 1)
        assertClose(first.top + 100.dp + 8.dp, second.top)
        compose.onAllNodesWithTag("queue-task-prompt-up", useUnmergedTree = true)[0].assertIsNotEnabled()
        text("共 3 条，按此顺序发送")
        text("每条消息在代理接走上一条后 10分钟 发送。")
        val add = box("queue-task-prompt-add")
        // The third row's field ends 42 above its row's end (the three buttons are the taller); the way to add one stands 8 under.
        assertClose(box("queue-task-prompt-prompt-box", 2).bottom + 44.dp + 8.dp, add.top, "8 under the rows: the way to add one")
        assertClose(387f.dp, add.right)
    }

    // ------------------------------------------------------------------ helpers --

    private class Stage(tasks: List<SessionTask>) {
        var state by mutableStateOf(SessionTasksState(tasks = tasks, loaded = true))
    }

    private fun sheet(name: String, theme: SpecimenTheme, repeat: Boolean, capture: Boolean = true) {
        compose.setContent {
            Page(theme) {
                Box(Modifier.fillMaxSize()) {
                    ScheduleTimePicker(
                        pendingSchedule = null, onSchedule = {}, now = { now }, tasks = bridge(if (repeat) filled else three),
                        drafts = if (repeat) filled else three,
                        modifier = Modifier.align(Alignment.BottomCenter).padding(12.dp),
                    )
                }
            }
        }
        // The panel opens on the scheduled send: the shot's mode is one tap away.
        compose.onNodeWithTag(if (repeat) "schedule-mode-repeat" else "schedule-mode-queue").performClick()
        compose.waitForIdle()
        if (capture) compose.captureSpecimen(name, theme)
    }

    private fun bridge(drafts: TaskDraftsHolder) = app.hapi.companion.feature.chat.tasks.TaskPickerBridge({ "" }, { null }, { null }, nothing)

    private fun panel(name: String, theme: SpecimenTheme, editIndex: Int, capture: Boolean = true) {
        val stage = Stage(listOf(repeat, queue))
        compose.setContent { Page(theme) { Panel(stage) } }
        compose.onAllNodesWithTag("task-edit")[editIndex].performClick()
        compose.waitForIdle()
        if (capture) compose.captureSpecimen(name, theme)
    }

    private fun all(tag: String): List<SemanticsNode> = compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes()

    /** A text's box in the page's dp. */
    private fun text(t: String): DpRect = boxOf(compose.onAllNodesWithText(t, useUnmergedTree = true)[0].fetchSemanticsNode())

    private fun assertClose(expected: Dp, actual: Dp, what: String = "", slack: Float = 0.8f) {
        assertTrue(abs(expected.value - actual.value) <= slack, "$what: expected $expected, was $actual")
    }

    private fun assertBox(rect: DpRect, left: Float? = null, top: Float? = null, width: Float? = null, height: Float? = null, what: String, slack: Float = 0.8f) {
        left?.let { assertClose(it.dp, rect.left, "$what left", slack) }
        top?.let { assertClose(it.dp, rect.top, "$what top", slack) }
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
        view = LocalView.current
        HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
            Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                Box(Modifier.fillMaxSize()) { content() }
            }
        }
    }

    /** The conversation page as the web reference has it, without its notice: the header 64 tall, the panel over the rest. */
    @Composable
    private fun Panel(stage: Stage) {
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.fillMaxWidth().height(64.dp).background(MaterialTheme.hapiTokens.secondaryBg))
            Box(Modifier.fillMaxWidth().weight(1f)) {
                PendingPanelHost(
                    rows = emptyList(),
                    tasks = SessionTasksUi(stage.state, { _, _ -> }, {}, {}, {}, onSave = app.hapi.companion.feature.chat.tasks.TaskSaver { _, _, onDone -> onDone(null) }),
                    open = true,
                    onOpenChange = {},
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
