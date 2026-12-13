package app.hapi.companion.feature.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.sessions.DialogRefusal
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.AgentStateRequest
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The panel over the composer for questions the agent asked without waiting for them
 * ([AsyncQuestionsPanel]; web `AsyncQuestionsPanel.tsx`): which requests it lists, and as
 * drawn — the web's one line, its open part, a question's form, and what folding keeps. The
 * web's numbers are `webref/asyncq-shoot.cjs`'s (zh-CN and en, light, 412 × 915).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class AsyncQuestionsPanelTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val theme = """{"isBlocking":false,"questions":[{"id":"theme","question":"Which theme should the settings page use?","options":[{"label":"Light","description":"The one it has now"},{"label":"Dark","description":"Follows the system"}]}]}"""
    private val name = """{"isBlocking":false,"questions":[{"id":"name","question":"What should the project be called?","placeholder":"my-project"},{"id":"langs","question":"Which languages? (choose several)","multiple":true,"options":[{"label":"TypeScript"},{"label":"Kotlin"},{"label":"Swift"}]}]}"""
    private val blocking = """{"questions":[{"id":"db","question":"Which database?","options":[{"label":"Postgres"},{"label":"SQLite"}]}]}"""

    private fun request(tool: String, arguments: String, createdAt: Long? = null) =
        AgentStateRequest(tool = tool, arguments = HapiJson.parseToJsonElement(arguments), createdAt = createdAt)

    /** The panel where the composer strip is: 12 in at either side (web `px-3`), over the bottom of the screen. */
    private inner class Mount(questions: List<AsyncQuestion>, enabled: Boolean = true, initialTarget: String? = null) {
        var override by mutableStateOf<PermissionRowOverride?>(null)
        var targetId by mutableStateOf(initialTarget)
        var targetVersion by mutableStateOf(1)
        var targetsConsumed = 0
        val sent = mutableListOf<Pair<String, PermissionAction>>()
        /** The window's height, as the panel reads it for its cap. */
        var windowHeight = 0.dp
            private set

        init {
            compose.setContent {
                windowHeight = with(LocalDensity.current) {
                    LocalWindowInfo.current.containerSize.height.toDp()
                }
                HapiTheme(darkTheme = false, dynamicColor = false) {
                    Column(
                        Modifier
                            .fillMaxSize()
                            .padding(horizontal = 12.dp),
                        verticalArrangement = Arrangement.Bottom,
                    ) {
                        AsyncQuestionsPanel(
                            questions = questions,
                            enabled = enabled,
                            overrides = override?.let { mapOf(THEME to it) } ?: emptyMap(),
                            onAction = { id, action -> sent += id to action },
                            targetRequestId = targetId,
                            targetVersion = targetVersion,
                            onTargetConsumed = { targetsConsumed++ },
                        )
                    }
                }
            }
            compose.waitForIdle()
        }
    }

    private companion object {
        const val THEME = "req-async-theme"
        const val NAME = "req-async-name"
    }

    private val two = listOf(
        AsyncQuestion(THEME, request("request_user_input", theme, createdAt = 3_000)),
        AsyncQuestion(NAME, request("request_user_input", name, createdAt = 2_000)),
    )
    private val one = listOf(two.first())

    private fun DpRect.width() = right - left
    private fun DpRect.height() = bottom - top
    private fun node(tag: String): SemanticsNodeInteraction = compose.onNodeWithTag(tag, useUnmergedTree = true)
    private fun box(tag: String): DpRect = node(tag).getBoundsInRoot()
    private fun tap(tag: String) = node(tag).performClick()
    /** As [node] and [tap], in the merged tree — for a form's own parts, which no row folds in. */
    private fun merged(tag: String): SemanticsNodeInteraction = compose.onNodeWithTag(tag)
    private fun mergedBox(tag: String): DpRect = merged(tag).getBoundsInRoot()
    private fun tapMerged(tag: String) = merged(tag).performClick()
    private fun open() = compose.onNodeWithTag("async-questions-header").performClick().also { compose.waitForIdle() }
    private fun openQuestion(id: String = THEME) = tap("async-question-$id-summary")
    /** The form is taller than the panel's open part on this window (as on the web): its last line is scrolled to before it is touched. */
    private fun tapScrolled(tag: String) = merged(tag).performScrollTo().also { compose.waitForIdle() }.let { tapMerged(tag) }

    // ---------------------------------------------------------------- what it lists --

    @Test
    fun `it lists the questions the agent does not wait on - oldest first, ties by id, a missing time counting as none`() {
        val requests = linkedMapOf(
            NAME to request("request_user_input", name, createdAt = 20),
            THEME to request("request_user_input", theme, createdAt = 10),
            "req-blocking" to request("request_user_input", blocking, createdAt = 5),
            "req-bash" to request("Bash", """{"command":"ls"}""", createdAt = 1),
            "req-string" to request("request_user_input", """{"isBlocking":"false","questions":[]}""", createdAt = 2),
            "req-null" to request("request_user_input", "null", createdAt = 3),
            "req-none" to request("request_user_input", """{"questions":[]}""", createdAt = 4),
            "req-a" to request("request_user_input", theme),
            "req-b" to request("request_user_input", theme),
        )
        assertEquals(listOf("req-a", "req-b", THEME, NAME), asyncQuestions(requests).map { it.id })
        assertTrue(asyncQuestions(null).isEmpty())
        assertTrue(asyncQuestions(emptyMap()).isEmpty())
    }

    @Test
    fun `a listed question is the card its request would make - answered under the request's key`() {
        val question = AsyncQuestion(THEME, request("request_user_input", theme, createdAt = 42))
        val tool = asyncQuestionTool(question)
        assertEquals(THEME, tool.id)
        assertEquals("request_user_input", tool.name)
        assertEquals(question.request.arguments, tool.input)
        assertEquals("pending", tool.state)
        assertEquals(42L, tool.createdAt)
        assertEquals(THEME, tool.permission?.id)
        assertEquals("pending", tool.permission?.status)
        assertNull(tool.description)
        // No time given: none, as on the web.
        assertEquals(0L, asyncQuestionTool(AsyncQuestion("x", request("request_user_input", theme))).createdAt)
    }

    @Test
    fun `a targeted request opens only that question and consumes each version once`() {
        val panel = Mount(two, initialTarget = NAME)
        node("async-question-$THEME-marker").assertTextEquals("▸")
        node("async-question-$NAME-marker").assertTextEquals("▼")
        compose.runOnIdle {
            assertEquals(1, panel.targetsConsumed)
            assertTrue(panel.sent.isEmpty())
        }

        // The still-supplied request must not undo a manual fold.
        openQuestion(NAME)
        node("async-question-$NAME-marker").assertTextEquals("▸")
        compose.runOnIdle { assertEquals(1, panel.targetsConsumed) }
        compose.runOnIdle { panel.targetVersion++ }
        node("async-question-$NAME-marker").assertTextEquals("▼")
        compose.runOnIdle { assertEquals(2, panel.targetsConsumed) }
    }

    @Test
    fun `a stale request opens neither the panel nor another question`() {
        val panel = Mount(two, initialTarget = "missing")
        compose.onNodeWithTag("async-questions-header").assertTextContains("▸")
        compose.runOnIdle {
            assertEquals(0, panel.targetsConsumed)
            assertTrue(panel.sent.isEmpty())
        }
    }

    // ---------------------------------------------------------------- as drawn --

    @Test
    fun `nothing is drawn while there is no question`() {
        Mount(emptyList())
        compose.onNodeWithTag("async-questions").assertDoesNotExist()
    }

    @Test
    fun `folded it is the web's one line - 388 wide 12 in, 38 tall, 8 over what follows, the title beside a count`() {
        Mount(two)
        val section = compose.onNodeWithTag("async-questions").getBoundsInRoot()
        assertEquals(388.dp, section.width())
        assertEquals(12.dp, section.left)
        assertEquals(38.dp, section.height())
        // The strip stands on the screen's bottom: the box ends 8 above it (web `mb-2`).
        assertEquals(907.dp, section.bottom)

        val header = compose.onNodeWithTag("async-questions-header").getBoundsInRoot()
        assertEquals(36.dp, header.height())
        assertEquals(section.top + 1.dp, header.top)
        assertEquals(section.left + 1.dp, header.left)
        compose.onNodeWithTag("async-questions-header").assertTextEquals("▸", "Awaiting your reply", "2")

        val chevron = box("async-questions-chevron")
        val title = box("async-questions-title")
        assertEquals(20.dp, chevron.height())
        assertEquals(header.left + 12.dp, chevron.left)
        // `gap-2`: the title 8 past the mark.
        assertTrue(kotlin.math.abs((title.left - chevron.right).value - 8f) < 0.01f, "`gap-2`: the title ${title.left - chevron.right} past the mark (8)")
        assertEquals(20.dp, title.height())
        // The count: a 12/16 line in a round pill, 8 in at either side of its figures, ending 12 short of the line's end.
        val count = box("async-questions-count")
        assertEquals(16.dp, count.height())
        assertEquals(header.top + 10.dp, count.top)
        assertEquals(header.right - 12.dp, count.right)
        node("async-questions-count").assertTextEquals("2")

        // Folded: nothing of what it holds is to be seen.
        compose.onNodeWithTag("async-questions-hint").assertDoesNotExist()
        compose.onAllNodesWithTag("question-form-card").assertCountEquals(0)
    }

    @Test
    fun `open it shows the hint and each question as its own box, its form shut`() {
        Mount(two)
        open()
        compose.onNodeWithTag("async-questions-header").assertTextEquals("▾", "Awaiting your reply", "2")
        val section = compose.onNodeWithTag("async-questions").getBoundsInRoot()
        assertEquals(907.dp, section.bottom, "still 8 over what follows; it grows upward")

        val hint = box("async-questions-hint")
        assertEquals(section.left + 13.dp, hint.left, "12 in, past the border")
        assertEquals(section.right - 13.dp, hint.right)
        assertEquals(32.dp, hint.height(), "the hint is two 12/16 lines")
        node("async-questions-hint").assertTextEquals(
            "Optional questions. The agent can keep working. Reply here, or dismiss questions you no longer need.",
        )

        // The first question: 8 under the hint; a box of one 14/20 line with 8 at every side and a border.
        val first = box("async-question-$THEME")
        assertEquals(hint.left, first.left)
        assertEquals(hint.width(), first.width(), "as wide as the hint")
        assertEquals(hint.bottom + 8.dp, first.top)
        assertEquals(38.dp, first.height())
        compose.onNodeWithTag("async-question-$THEME-summary").assertTextEquals("▸", "Which theme should the settings page use?")
        val words = box("async-question-$THEME-text")
        assertTrue(kotlin.math.abs((words.left - (first.left + 9.dp)).value - 14.8f) < 0.5f, "past the disclosure mark, as on the web: ${words.left - (first.left + 9.dp)}")
        assertEquals(20.dp, words.height())

        // The second: 8 under the first; its two questions on one line, joined as on the web; it wraps to two lines.
        val second = box("async-question-$NAME")
        assertEquals(first.bottom + 8.dp, second.top)
        assertEquals(58.dp, second.height())
        compose.onNodeWithTag("async-question-$NAME-summary")
            .assertTextEquals("▸", "What should the project be called? · Which languages? (choose several)")

        // Neither form is to be seen, and the open part is as tall as what it holds (web 156: shorter than its cap).
        compose.onAllNodesWithTag("question-form-card").assertCountEquals(0)
        assertEquals(156.dp, box("async-questions-body").height())
    }

    @Test
    fun `a question's line opens the form the question cards use - 12 under the line, 8 inside the box`() {
        Mount(two)
        open()
        openQuestion()
        compose.onNodeWithTag("async-question-$THEME-summary").assertTextEquals("▼", "Which theme should the settings page use?")
        val item = box("async-question-$THEME")
        val summary = box("async-question-$THEME-summary")
        val form = mergedBox("question-form-card")
        assertEquals(summary.bottom + 12.dp, form.top)
        assertEquals(item.left + 9.dp, form.left)
        assertEquals(item.right - 9.dp, form.right)
        // Open, the line keeps its 8 over it and none under it: the form's 12 are all that lie between (web `mt-3`).
        assertEquals(28.dp, summary.height())
        compose.onAllNodesWithTag("question-form-card").assertCountEquals(1)
        compose.onNodeWithText("Waiting for your reply").assertExists()
        merged("question-0-choice-0").assertIsEnabled()
        // The question is open, and one step: the form does not offer Back.
        compose.onAllNodesWithTag("question-previous").assertCountEquals(0)
        // The other question's form is still shut.
        compose.onNodeWithTag("async-question-$NAME-summary").assertTextEquals("▸", "What should the project be called? · Which languages? (choose several)")
        assertEquals(907.dp, compose.onNodeWithTag("async-questions").getBoundsInRoot().bottom)
    }

    @Test
    fun `folding keeps what was half answered - in the panel, and in a question`() {
        Mount(one)
        open()
        openQuestion()
        tapMerged("question-0-choice-0")
        merged("question-0-choice-0").assertIsSelected()

        // The panel folded: its forms are gone from sight, not from memory.
        open()
        compose.onAllNodesWithTag("question-form-card").assertCountEquals(0)
        assertEquals(38.dp, compose.onNodeWithTag("async-questions").getBoundsInRoot().height())
        open()
        merged("question-0-choice-0").assertIsSelected()
        compose.onNodeWithText("Waiting for your reply").assertExists()

        // The question shut and opened again: the same.
        openQuestion()
        compose.onAllNodesWithTag("question-form-card").assertCountEquals(0)
        assertEquals(38.dp, box("async-question-$THEME").height())
        openQuestion()
        merged("question-0-choice-0").assertIsSelected()
    }

    @Test
    fun `folding, or shutting a question, lets go of the field that was being written in - and keeps what was written`() {
        Mount(listOf(two[1]))   // the second question: its form begins with a field to write in
        open()
        openQuestion(NAME)
        val field = node("question-0-text")
        field.performClick()
        field.assertIsFocused()
        field.performTextInput("my-app")
        node("question-0-text").assertTextContains("my-app")

        // The panel folded: the field is out of sight and no longer holds the focus (the keyboard would stay up over a form
        // that is not there); opened again, what was written still is.
        open()
        compose.waitForIdle()
        field.assertIsNotFocused()
        open()
        node("question-0-text").assertTextContains("my-app")
        node("question-0-text").assertIsNotFocused()

        // The question shut while its field is being written in: the same.
        node("question-0-text").performClick()
        node("question-0-text").assertIsFocused()
        openQuestion(NAME)
        compose.waitForIdle()
        field.assertIsNotFocused()
        openQuestion(NAME)
        node("question-0-text").assertTextContains("my-app")
    }

    @Test
    fun `an answer goes out under the request's key, and the form waits while it is on its wire`() {
        val mount = Mount(one)
        open()
        openQuestion()
        tapMerged("question-0-choice-0")
        tapScrolled("question-submit")
        compose.runOnIdle { assertEquals(1, mount.sent.size) }
        assertEquals(THEME, mount.sent.single().first)
        assertTrue(mount.sent.single().second is PermissionAction, "an answer, not an allow")

        mount.override = PermissionRowOverride.Resolving()
        compose.waitForIdle()
        merged("question-submit").assertIsNotEnabled()
        merged("question-0-choice-1").assertIsNotEnabled()
        // The choice made keeps its mark while its answer is on its wire.
        merged("question-0-choice-0").assertIsSelected()

        // The hub did not take it: said in the form, which asks again.
        mount.override = PermissionRowOverride.Failed(DialogRefusal.Said("The agent is no longer waiting for this one"))
        compose.waitForIdle()
        compose.onNodeWithText("The agent is no longer waiting for this one").assertExists()
        merged("question-submit").assertIsEnabled()
        merged("question-0-choice-1").assertIsEnabled()
    }

    @Test
    fun `a session that is not active shows the questions but takes no answer`() {
        val mount = Mount(one, enabled = false)
        open()
        openQuestion()
        compose.onNodeWithText("Waiting for your reply").assertExists()
        merged("question-0-choice-0").assertIsNotEnabled()
        merged("question-submit").assertIsNotEnabled()
        tapMerged("question-0-choice-0")
        tapScrolled("question-submit")
        compose.runOnIdle { assertTrue(mount.sent.isEmpty()) }
    }

    @Test
    fun `open, the list is no taller than 35 hundredths of the window and scrolls`() {
        val mount = Mount(List(8) { AsyncQuestion("req-$it", request("request_user_input", name, createdAt = it.toLong())) })
        assertTrue(mount.windowHeight > 0.dp, "the window's height was read")
        open()
        val body = box("async-questions-body")
        val cap = mount.windowHeight * 35f / 100f
        assertTrue(kotlin.math.abs(body.height().value - cap.value) < 0.5f, "the open part is ${body.height()}, its cap $cap")
        // The box still ends 8 over what follows, and grows upward (the web's is 358.3 tall here: 36 + 320.3 + 2); the
        // questions past the fold are not to be seen until the part is scrolled.
        assertEquals(907.dp, compose.onNodeWithTag("async-questions").getBoundsInRoot().bottom)
        compose.onNodeWithTag("async-question-req-0").assertIsDisplayed()
        compose.onNodeWithTag("async-question-req-7").assertIsNotDisplayed()
        compose.onNodeWithTag("async-question-req-7").performScrollTo()
        compose.onNodeWithTag("async-question-req-7").assertIsDisplayed()
        assertEquals(907.dp, compose.onNodeWithTag("async-questions").getBoundsInRoot().bottom, "still; it scrolls inside")
    }
}
