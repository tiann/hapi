package app.hapi.companion.feature.chat.tasks

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.hasText
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.chat.PendingPanelHost
import app.hapi.companion.feature.chat.SessionTasksUi
import app.hapi.companion.feature.chat.composer.ScheduleTimePicker
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ApiError
import app.hapi.data.store.SessionTasksState
import app.hapi.protocol.wire.CreateSessionTaskRequest
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskItem
import app.hapi.protocol.wire.UpdateSessionTaskRequest
import app.hapi.protocol.wire.toJson
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Making a task from the clock panel (its Repeat and Queue forms) and changing
 * one in the editor under its row: what is typed, what is checked, what the hub
 * is asked, and what is said of a refusal — as the web's forms do it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class TaskFormsTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val now = 1_797_000_000_000L
    private val minute = 60_000L

    private fun said(res: Int, vararg args: Any) = context.getString(res, *args)

    /** What the chat was asked, and what it answered. */
    private class Chat {
        val made = mutableListOf<CreateSessionTaskRequest>()
        val consumed = mutableListOf<String?>()
        val saved = mutableListOf<Pair<String, String>>()
        var answer: Throwable? = null
        /** When set the hub's answer is withheld: [pending] holds the form's callback, as a request in flight. */
        var hold = false
        var pending: ((Throwable?) -> Unit)? = null
        val maker = TaskMaker { request, text, onDone ->
            made += request
            consumed += text
            if (hold) pending = onDone else onDone(answer)
        }

        /** Answers the request the form is waiting on. */
        fun complete(error: Throwable? = null) {
            val done = checkNotNull(pending) { "no request in flight" }
            pending = null
            done(error)
        }
        val saver = TaskSaver { taskId, request, onDone ->
            saved += taskId to request.toJson().toString()
            onDone(answer)
        }
    }

    private fun panel(composer: String = "", mode: String? = null, chat: Chat = Chat()): TaskPickerBridge = TaskPickerBridge(
        composerText = { composer }, permissionMode = { mode }, modeLabel = { mode?.replaceFirstChar { it.uppercase() } }, make = chat.maker,
    )

    private class Stage(val tasks: TaskPickerBridge?, val drafts: TaskDraftsHolder = TaskDraftsHolder()) {
        var open by mutableStateOf(true)
    }

    private fun mountPicker(stage: Stage) {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    Column(Modifier.fillMaxSize()) {
                        if (stage.open) {
                            ScheduleTimePicker(pendingSchedule = null, onSchedule = {}, now = { now }, tasks = stage.tasks, drafts = stage.drafts)
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun toRepeat() {
        compose.onNodeWithTag("schedule-mode-repeat").performClick()
        compose.waitForIdle()
    }

    private fun toQueue() {
        compose.onNodeWithTag("schedule-mode-queue").performClick()
        compose.waitForIdle()
    }

    @Test
    fun `where the hub has the task routes the panel has three modes and starts on the scheduled send`() {
        mountPicker(Stage(panel()))
        compose.onNodeWithTag("schedule-mode-send").assertIsDisplayed()
        compose.onNodeWithTag("schedule-mode-repeat").assertIsDisplayed()
        compose.onNodeWithTag("schedule-mode-queue").assertIsDisplayed()
        compose.onNodeWithTag("schedule-preset-+5m").assertIsDisplayed()
        compose.onAllNodesWithTag("repeat-task-message").assertCountEquals(0)

        toRepeat()
        compose.onNodeWithTag("repeat-task-message").assertIsDisplayed()
        compose.onNodeWithTag("repeat-task-create").assertIsDisplayed()
        compose.onAllNodesWithTag("schedule-preset-+5m").assertCountEquals(0)
        // The tabs of the scheduled send are the send's only.
        compose.onAllNodesWithTag("schedule-tab-relative").assertCountEquals(0)
    }

    @Test
    fun `without the task routes the panel is the scheduled send alone`() {
        mountPicker(Stage(null))
        compose.onNodeWithText(said(R.string.chat_schedule_send)).assertIsDisplayed()
        compose.onAllNodesWithTag("schedule-mode-send").assertCountEquals(0)
        compose.onAllNodesWithTag("schedule-mode-repeat").assertCountEquals(0)
    }

    @Test
    fun `a repeat task is made of what was typed with the interval that stood`() {
        val chat = Chat()
        mountPicker(Stage(panel(chat = chat)))
        toRepeat()
        compose.onNodeWithTag("repeat-task-message").performTextReplacement("check the dependencies")
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.waitForIdle()
        assertEquals(listOf(CreateSessionTaskRequest(kind = "repeat", text = "check the dependencies", intervalMs = 10 * minute)), chat.made)
        assertEquals(listOf<String?>(null), chat.consumed, "the composer's text was not the message: it is left alone")
    }

    @Test
    fun `the composer's text is the message until one is typed`() {
        val chat = Chat()
        mountPicker(Stage(panel(composer = "from the composer", chat = chat)))
        toRepeat()
        compose.onNodeWithText("from the composer").assertIsDisplayed()
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.waitForIdle()
        assertEquals("from the composer", chat.made.single().text)
        assertEquals(listOf<String?>("from the composer"), chat.consumed, "once the task exists the composer is cleared of it")
        // The form is emptied with the task made of it.
        compose.onNodeWithTag("repeat-task-message")
            .assert(androidx.compose.ui.test.SemanticsMatcher.expectValue(androidx.compose.ui.semantics.SemanticsProperties.EditableText, androidx.compose.ui.text.AnnotatedString("")))
    }

    @Test
    fun `a mistake is said under the fields and nothing is sent`() {
        val chat = Chat()
        mountPicker(Stage(panel(chat = chat)))
        toRepeat()
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(said(R.string.tasks_error_message)).assertIsDisplayed()

        compose.onNodeWithTag("repeat-task-message").performTextReplacement("look")
        compose.onNodeWithTag("repeat-task-interval-value").performTextReplacement("0")
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(said(R.string.tasks_error_interval)).assertIsDisplayed()
        compose.onNodeWithText(said(R.string.tasks_error_message)).assertDoesNotExist()
        assertTrue(chat.made.isEmpty())

        compose.onNodeWithTag("repeat-task-runs").performTextReplacement("0")
        compose.onNodeWithTag("repeat-task-interval-value").performTextReplacement("10")
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(said(R.string.tasks_error_runs)).assertIsDisplayed()
        assertTrue(chat.made.isEmpty())
    }

    @Test
    fun `a refusal from the hub is said the web's way and the form stays`() {
        val chat = Chat().apply { answer = ApiError(status = 400, code = "too_many_tasks", body = """{"error":"too many","code":"too_many_tasks"}""") }
        mountPicker(Stage(panel(chat = chat)))
        toRepeat()
        compose.onNodeWithTag("repeat-task-message").performTextReplacement("look")
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(said(R.string.tasks_too_many_active, 20)).assertIsDisplayed()
        compose.onNodeWithTag("repeat-task-create").assertIsEnabled()
        assertEquals(1, chat.made.size)
    }

    @Test
    fun `a create in flight locks the panel and two taps ask the hub once`() {
        val chat = Chat().apply { hold = true }
        mountPicker(Stage(panel(chat = chat)))
        toRepeat()
        compose.onNodeWithTag("repeat-task-message").performTextReplacement("check the dependencies")

        // The clock stands still: the second tap lands before the disabled button recomposes —
        // the form's own guard is what keeps it to one request (web `creating`).
        compose.mainClock.autoAdvance = false
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()

        assertEquals(1, chat.made.size, "two taps, one request")
        // While the request is out the button waits and the form says what it is doing.
        compose.onNodeWithTag("repeat-task-create").assertIsNotEnabled()
        compose.onNodeWithText(said(R.string.tasks_creating)).assertIsDisplayed()
        // The panel's own ways out are locked too (web `disabled={creating > 0}` at 474 and 496).
        compose.onNodeWithTag("schedule-mode-send").assertIsNotEnabled()
        compose.onNodeWithTag("schedule-mode-repeat").assertIsNotEnabled()
        compose.onNodeWithTag("schedule-mode-queue").assertIsNotEnabled()

        // The hub answers: the lock clears and the form is the person's again.
        chat.complete(null)
        compose.waitForIdle()
        assertEquals(1, chat.made.size)
    }

    @Test
    fun `a refused create gives the button back and keeps what was typed`() {
        val chat = Chat().apply { hold = true }
        mountPicker(Stage(panel(chat = chat)))
        toRepeat()
        compose.onNodeWithTag("repeat-task-message").performTextReplacement("look at the logs")
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("repeat-task-create").assertIsNotEnabled()
        compose.onAllNodesWithTag("repeat-task-creating").assertCountEquals(1)

        chat.complete(ApiError(status = 500, body = "hub fell over"))
        compose.waitForIdle()

        // The failure is said the web's way, the button is clickable again, the message is still typed
        // and the mode switch is unlocked: a second attempt sends the same message once.
        compose.onNodeWithText(said(R.string.tasks_create_failed)).assertIsDisplayed()
        compose.onNodeWithTag("repeat-task-create").assertIsEnabled()
        compose.onAllNodesWithTag("repeat-task-creating").assertCountEquals(0)
        compose.onNodeWithTag("schedule-mode-send").assertIsEnabled()
        compose.onNodeWithTag("repeat-task-message")
            .assert(
                androidx.compose.ui.test.SemanticsMatcher.expectValue(
                    androidx.compose.ui.semantics.SemanticsProperties.EditableText,
                    androidx.compose.ui.text.AnnotatedString("look at the logs"),
                ),
            )

        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.waitForIdle()
        assertEquals(2, chat.made.size, "the retry is a request of its own")
        assertEquals("look at the logs", chat.made.last().text)
    }

    @Test
    fun `a queue sends its rows in their order`() {
        val chat = Chat()
        mountPicker(Stage(panel(chat = chat)))
        toQueue()
        compose.onAllNodesWithTag("queue-task-prompt-row").assertCountEquals(1)
        // The gap's field is named "Gap", as the web's is (`composer.taskGap`) — not the sentence that carries its value.
        compose.onNodeWithText(said(R.string.tasks_gap_label)).assertIsDisplayed()
        compose.onAllNodesWithText(said(R.string.tasks_gap, "10 minutes")).assertCountEquals(0)
        compose.onNodeWithTag("queue-task-prompt-prompt").performTextReplacement("first")
        compose.onNodeWithTag("queue-task-prompt-add").performClick()
        compose.onAllNodesWithTag("queue-task-prompt-prompt")[1].performTextReplacement("second")
        compose.onNodeWithTag("queue-task-prompt-add").performClick()
        compose.onAllNodesWithTag("queue-task-prompt-prompt")[2].performTextReplacement("third")
        compose.onNodeWithText(said(R.string.tasks_queue_count, 3)).assertIsDisplayed()
        // Up: the second row goes first. Remove: the last row goes.
        compose.onAllNodesWithTag("queue-task-prompt-up")[1].performClick()
        compose.onAllNodesWithTag("queue-task-prompt-remove")[2].performClick()
        compose.onNodeWithText(said(R.string.tasks_queue_count, 2)).assertIsDisplayed()
        compose.onNodeWithTag("queue-task-start").performClick()
        compose.waitForIdle()
        assertEquals(listOf("second", "first"), chat.made.single().items?.map { it.text })
        assertEquals("queue", chat.made.single().kind)
        // The first row's up and the last row's down wait.
        compose.onAllNodesWithTag("queue-task-prompt-up")[0].assertIsNotEnabled()
    }

    @Test
    fun `the composer's text is a queue's first prompt while its first row is blank`() {
        val chat = Chat()
        mountPicker(Stage(panel(composer = "from the composer", chat = chat)))
        toQueue()
        compose.onNodeWithText("from the composer").assertIsDisplayed()
        compose.onNodeWithTag("queue-task-start").performClick()
        compose.waitForIdle()
        assertEquals(listOf("from the composer"), chat.made.single().items?.map { it.text })
        assertEquals(listOf<String?>("from the composer"), chat.consumed)
    }

    @Test
    fun `the first run can be a set time`() {
        val chat = Chat()
        mountPicker(Stage(panel(chat = chat)))
        toRepeat()
        compose.onAllNodesWithTag("repeat-task-first-run-fields").assertCountEquals(0)
        compose.onNodeWithTag("repeat-task-first-run-at").performClick()
        compose.onNodeWithTag("repeat-task-first-run-fields").assertIsDisplayed()
        compose.onNodeWithTag("repeat-task-message").performTextReplacement("look")
        // Within the year the hub accepts (a first run further out is refused: 56.1 above).
        compose.onNodeWithTag("repeat-task-first-run-date").performTextReplacement("2027-11-25")
        compose.onNodeWithTag("repeat-task-first-run-time").performTextReplacement("09:30")
        compose.onNodeWithTag("repeat-task-create").performClick()
        compose.waitForIdle()
        val at = java.time.LocalDateTime.of(2027, java.time.Month.NOVEMBER, 25, 9, 30).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        assertEquals(at, chat.made.single().startAt)
    }

    @Test
    fun `what was typed stays while the panel is closed and opened again`() {
        val stage = Stage(panel())
        mountPicker(stage)
        toRepeat()
        compose.onNodeWithTag("repeat-task-message").performTextReplacement("half typed")
        stage.open = false
        compose.waitForIdle()
        compose.onAllNodesWithTag("repeat-task-message").assertCountEquals(0)
        stage.open = true
        compose.waitForIdle()
        toRepeat()
        compose.onNodeWithText("half typed").assertIsDisplayed()
    }

    @Test
    fun `a permission mode that acts without asking is said and another is not`() {
        mountPicker(Stage(panel(mode = "yolo")))
        toRepeat()
        compose.onNodeWithText(said(R.string.tasks_hint_permission_mode, "Yolo")).assertIsDisplayed()
    }

    @Test
    fun `a permission mode that asks is not spoken of`() {
        mountPicker(Stage(panel(mode = "default")))
        toRepeat()
        compose.onAllNodesWithText(said(R.string.tasks_hint_permission_mode, "Default"), substring = true).assertCountEquals(0)
    }

    // ---------------------------------------------------------------- the editor --

    private class Panel(initial: SessionTasksState) {
        var state by mutableStateOf(initial)
        var open by mutableStateOf(true)
    }

    private fun task(
        id: String,
        kind: String = SessionTask.KIND_REPEAT,
        runCount: Int = 0,
        items: List<String> = listOf("check the dependencies for security updates"),
        intervalMs: Long = 10 * minute,
        maxRuns: Int? = null,
        nextRunAt: Long? = now + 2 * minute,
    ) = SessionTask(
        id = id, sessionId = "s", kind = kind, state = SessionTask.STATE_ACTIVE, items = items.map { SessionTaskItem(it) }, intervalMs = intervalMs,
        maxRuns = maxRuns, runCount = runCount, nextRunAt = nextRunAt, startAt = now, createdAt = now, updatedAt = now,
    )

    private fun mountPanel(panel: Panel, chat: Chat) {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    androidx.compose.foundation.layout.Box(Modifier.fillMaxSize()) {
                        PendingPanelHost(
                            rows = emptyList(),
                            tasks = SessionTasksUi(
                                panel.state, { _, _ -> }, {}, {}, {},
                                onSave = chat.saver,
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

    @Test
    fun `the edit button opens the editor under its row with nothing to save yet`() {
        val chat = Chat()
        mountPanel(Panel(SessionTasksState(tasks = listOf(task("a"), task("b")), loaded = true)), chat)
        compose.onAllNodesWithTag("task-editor").assertCountEquals(0)
        compose.onNodeWithText(said(R.string.tasks_hint_skip)).assertIsDisplayed()
        compose.onAllNodesWithTag("task-edit")[0].performClick()
        compose.waitForIdle()
        compose.onAllNodesWithTag("task-editor").assertCountEquals(1)
        // The list's own rules are gone while the editor is open: the one that is said is the editor's own.
        compose.onAllNodesWithText(said(R.string.tasks_hint_skip), substring = true).assertCountEquals(1)
        compose.onNodeWithTag("task-edit-message").assertIsDisplayed()
        compose.onNodeWithTag("task-edit-message").performTextReplacement("new words")
        compose.onNodeWithTag("task-save").assertIsEnabled()
        compose.onNodeWithTag("task-save").performClick()
        compose.waitForIdle()
        assertEquals(listOf("a" to """{"text":"new words"}"""), chat.saved)
        compose.onAllNodesWithTag("task-editor").assertCountEquals(0)
    }

    @Test
    fun `cancel closes the editor without asking and only one is open at a time`() {
        val chat = Chat()
        mountPanel(Panel(SessionTasksState(tasks = listOf(task("a"), task("b")), loaded = true)), chat)
        compose.onAllNodesWithTag("task-edit")[0].performClick()
        compose.onAllNodesWithTag("task-edit")[1].performClick()
        compose.waitForIdle()
        compose.onAllNodesWithTag("task-editor").assertCountEquals(1)
        compose.onNodeWithTag("task-cancel").performClick()
        compose.waitForIdle()
        compose.onAllNodesWithTag("task-editor").assertCountEquals(0)
        compose.onNodeWithText(said(R.string.tasks_hint_skip)).assertIsDisplayed()
        assertTrue(chat.saved.isEmpty())
    }

    @Test
    fun `a refused save keeps the editor open and says why`() {
        val chat = Chat().apply { answer = ApiError(status = 400, code = "wrong_task_kind", body = """{"error":"no","code":"wrong_task_kind"}""") }
        mountPanel(Panel(SessionTasksState(tasks = listOf(task("a")), loaded = true)), chat)
        compose.onAllNodesWithTag("task-edit")[0].performClick()
        compose.onNodeWithTag("task-edit-message").performTextReplacement("new words")
        compose.onNodeWithTag("task-save").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(said(R.string.tasks_wrong_kind)).assertIsDisplayed()
        compose.onAllNodesWithTag("task-editor").assertCountEquals(1)
    }

    @Test
    fun `a queue's editor shows what it has not sent and saves only that`() {
        val chat = Chat()
        mountPanel(
            Panel(
                SessionTasksState(
                    tasks = listOf(task("q", kind = SessionTask.KIND_QUEUE, runCount = 1, items = listOf("sent", "left one", "left two"), nextRunAt = null)),
                    loaded = true,
                ),
            ),
            chat,
        )
        compose.onAllNodesWithTag("task-edit")[0].performClick()
        compose.waitForIdle()
        compose.onAllNodesWithTag("task-edit-queue-prompt").assertCountEquals(2)
        compose.onAllNodesWithTag("task-edit-queue-prompt")[0].assert(hasText("left one"))
        compose.onAllNodesWithTag("task-edit-queue-prompt")[1].assert(hasText("left two"))
        compose.onAllNodesWithText("sent").assertCountEquals(0)
        compose.onNodeWithTag("task-save").assertIsNotEnabled()
        compose.onNodeWithTag("task-edit-interval-value").performTextReplacement("20")
        compose.onNodeWithTag("task-save").performClick()
        compose.waitForIdle()
        assertEquals(listOf("q" to """{"intervalMs":1200000}"""), chat.saved, "the rows are as they were: only the gap is sent")
    }

    @Test
    fun `a limit emptied removes it and a limit below what went out is refused`() {
        val chat = Chat()
        mountPanel(Panel(SessionTasksState(tasks = listOf(task("a", runCount = 3, maxRuns = 5)), loaded = true)), chat)
        compose.onAllNodesWithTag("task-edit")[0].performClick()
        compose.onNodeWithText("5").assertIsDisplayed()
        compose.onNodeWithTag("task-edit-runs").performTextReplacement("2")
        compose.onNodeWithTag("task-save").performClick()
        compose.waitForIdle()
        assertTrue(chat.saved.isEmpty())
        compose.onNodeWithText(said(R.string.tasks_error_runs_below_sent, 3)).assertIsDisplayed()

        compose.onNodeWithTag("task-edit-runs").performTextReplacement("")
        compose.onNodeWithTag("task-save").performClick()
        compose.waitForIdle()
        assertEquals(listOf("a" to """{"maxRuns":null}"""), chat.saved)
    }

    @Test
    fun `a queue that sent a prompt meanwhile asks to look again`() {
        val panel = Panel(
            SessionTasksState(
                tasks = listOf(task("q", kind = SessionTask.KIND_QUEUE, runCount = 1, items = listOf("sent", "left one", "left two"), nextRunAt = null)),
                loaded = true,
            ),
        )
        val chat = Chat()
        mountPanel(panel, chat)
        compose.onAllNodesWithTag("task-edit")[0].performClick()
        compose.onAllNodesWithTag("task-edit-queue-prompt")[0].performTextReplacement("changed")
        // Meanwhile the hub sent one more of the queue's prompts.
        panel.state = panel.state.copy(tasks = listOf(panel.state.tasks.single().copy(runCount = 2)))
        compose.waitForIdle()
        compose.onNodeWithTag("task-save").performClick()
        compose.waitForIdle()
        assertTrue(chat.saved.isEmpty(), "nothing is sent")
        compose.onNodeWithText(said(R.string.tasks_error_queue_stale)).assertIsDisplayed()
        // The rows are what the queue has left.
        compose.onAllNodesWithTag("task-edit-queue-prompt").assertCountEquals(1)
    }
}
