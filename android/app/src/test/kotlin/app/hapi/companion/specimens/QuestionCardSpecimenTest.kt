package app.hapi.companion.specimens

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ChatInteractions
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.PermissionAction
import app.hapi.companion.feature.chat.PermissionRowOverride
import app.hapi.companion.feature.chat.blocks.ToolCallBlockView
import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.wire.HapiJson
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
 * A question waiting for its answer (web `ToolCard.tsx` over `AskUserQuestionFooter.tsx` /
 * `RequestUserInputFooter.tsx`): specimens paired with the web's shots in
 * `web-ref-usage/<language>-<theme>/q-*.png` — the same five questions, in the states the
 * web's were shot in — and the boxes of the cards, measured as the web's were (412 wide; the
 * tool card at 12, 388 wide; every number here is the web's own, from the shots' `rects.json`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class QuestionCardSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private val single = """{"questions":[{"header":"Deploy target","question":"Where should this ship first?","options":[
        {"label":"Staging (Recommended)","description":"Safe for testing"},
        {"label":"Production","description":"Live traffic"},
        {"label":"Canary","description":"5% of traffic"},
        {"label":"Hold","description":"Do not deploy now"}]}]}"""
    private val multi = """{"questions":[
        {"header":"Database","question":"Which **database** should we use?","options":[{"label":"Postgres","description":"Managed, proven"},{"label":"SQLite","description":"File based"}]},
        {"header":"Features","question":"Which features matter most?","multiSelect":true,"options":[{"label":"Speed"},{"label":"Safety"},{"label":"Simplicity"}]},
        {"header":"Region","question":"Which region?","allowFreeText":false,"options":[{"label":"EU","description":"Frankfurt"},{"label":"US","description":"Oregon"}]}]}"""
    private val ruiother = """{"questions":[{"id":"store","question":"Which store should the setting live in?","isOther":true,
        "options":[{"label":"Local storage","description":"Simple, no sync"},{"label":"IndexedDB","description":"Larger, async"}]}]}"""
    private val ruinode = """{"questions":[
        {"id":"name","question":"What should the project be called?","placeholder":"my-project"},
        {"id":"langs","question":"Which languages? (choose several)","multiple":true,"isOther":true,"prefill":"TypeScript","options":[{"label":"TypeScript"},{"label":"Kotlin"},{"label":"Swift"}]}]}"""
    private val ruiasync = """{"isBlocking":false,"questions":[{"id":"theme","question":"Which theme?","options":[{"label":"Light"},{"label":"Dark"}]}]}"""

    @Test fun singleLight() = show("q-single", SpecimenTheme.Light, "AskUserQuestion", single)
    @Test fun singleDark() = show("q-single", SpecimenTheme.Dark, "AskUserQuestion", single)
    @Test fun singleSelectedLight() = show("q-single-selected", SpecimenTheme.Light, "AskUserQuestion", single) { tap("question-0-choice-0") }
    @Test fun singleSubmittingLight() = show("q-single-submitting", SpecimenTheme.Light, "AskUserQuestion", single, then = { choose("question-0-choice-0", PermissionRowOverride.Resolving()) })
    @Test fun singleOtherLight() = show("q-single-other", SpecimenTheme.Light, "AskUserQuestion", single) { tap("question-0-other") }
    @Test fun multiLight() = show("q-multi", SpecimenTheme.Light, "AskUserQuestion", multi)
    @Test fun multiErrorLight() = show("q-multi-error", SpecimenTheme.Light, "AskUserQuestion", multi) { tap("question-next") }
    @Test fun multiStep2Light() = show("q-multi-step2", SpecimenTheme.Light, "AskUserQuestion", multi) { tap("question-0-choice-0"); tap("question-next") }
    @Test fun ruiotherLight() = show("q-ruiother", SpecimenTheme.Light, "request_user_input", ruiother)
    @Test fun ruiotherDark() = show("q-ruiother", SpecimenTheme.Dark, "request_user_input", ruiother)
    @Test fun ruiotherSelectedLight() = show("q-ruiother-selected", SpecimenTheme.Light, "request_user_input", ruiother) { tap("question-0-choice-0") }
    @Test fun ruiotherNoteLight() = show("q-ruiother-note", SpecimenTheme.Light, "request_user_input", ruiother) {
        tap("question-0-choice-0"); tap("question-add-note")
    }
    @Test fun ruiotherOtherLight() = show("q-ruiother-other", SpecimenTheme.Light, "request_user_input", ruiother) { tap("question-0-choice-2") }
    @Test fun ruinodeLight() = show("q-ruinode", SpecimenTheme.Light, "request_user_input", ruinode)
    @Test fun ruiasyncLight() = show("q-ruiasync", SpecimenTheme.Light, "request_user_input", ruiasync)

    /** The single `AskUserQuestion` as the web draws it (`q-single.rects.json`, the tool card at 310.5 on that page). */
    @Test
    fun `the single question is the web's box`() {
        mount(SpecimenTheme.Light, "AskUserQuestion", single)
        val card = tag("question-tool-card")
        assertClose(12.dp, card.left, "the tool card 12 in")
        assertClose(388.dp, card.width(), "388 wide")
        assertClose(46.dp, text("Deploy target").left, "the title past the glyph and its gap, as on the web")
        val inner = tag("question-form-card")
        assertClose(24.dp, inner.left, "the answer area 12 inside the tool card")
        assertClose(364.dp, inner.width(), "as wide as the tool card less 12 at either side")
        assertClose(45.5f.dp, inner.top - card.top, "4 under the header (12 + 17.5 + 12 + 4)")
        val waiting = text("等待你的回复")
        assertClose(37.dp, waiting.left, "the words 13 in")
        assertClose(13.dp, waiting.top - inner.top, "13 under the area's top (12 and the border)")
        assertClose(16.dp, waiting.height(), "a 12/16 line, whole")
        val badges = tag("question-badges")
        assertClose(8.dp, badges.top - waiting.bottom, "mb-2")
        assertClose(22.5f.dp, badges.height(), "the step pill is the taller: 2 + 16.5 + 2 + the border")
        val badge = text("问题")
        assertClose(37.dp, badge.left - 11.dp, "the badge's edge: 10 of padding and the border before its words")
        val step = tag("question-progress")
        // The box is the pill's: 2 + 16.5 + 2, and the border.
        assertClose(22.5f.dp, step.height(), "mono at 11/16.5 in a pill")
        // The pill's edge (where the web's is, at 91): 11 past its words, 8 from the badge.
        assertClose(91.dp, step.left, "the step pill where the web's is")
        assertClose(19.dp, step.left - badge.right, "11 past the badge's words, then the 8 between")
        val quote = tag("question-prompt-0")
        assertClose(37.dp, quote.left, "as wide as the area's content")
        assertClose(338.dp, quote.width(), "330 … 338: the area less its padding at either side")
        assertClose(20.dp, quote.top - badges.bottom, "mt-3, and mt-2: the question has a header")
        assertClose(48.dp, quote.height(), "12 + 24 + 12")
        val first = tag("question-0-choice-0")
        assertClose(40.dp, first.left, "the choice's ground 3 inside its frame (12 + 1 + 13 + 1.5 + 1.5)")
        assertClose(332.dp, first.width(), "338 less the frame at either side")
        assertClose(15.dp, first.top - quote.bottom, "mt-3, and the frame's 3")
        assertClose(53.5f.dp, first.height(), "8 + 17.5 + 4 + 16 + 8")
        val second = tag("question-0-choice-1")
        assertClose(12.dp, second.top - first.bottom, "gap-1.5 between two choices, and the two frames' 3")
        val title = text("Staging (Recommended)")
        assertClose(80.dp, title.left, "the label 12 past the 16px circle, which is 12 in")
        assertClose(8.dp, title.top - first.top, "8 under the ground's top")
        assertClose(17.5f.dp, title.height(), "a 14/17.5 line")
        val description = text("Safe for testing")
        assertClose(80.dp, description.left, "under the label")
        assertClose(4.dp, description.top - title.bottom, "mt-1")
        assertClose(16.dp, description.height(), "mono at 12/16")
        assertEquals(4, count("question-0-choice-"), "the four choices")
        val other = tag("question-0-other")
        assertClose(12.dp, other.top - tag("question-0-choice-3").bottom, "“Other” follows the choices: gap-1.5, and the two frames' 3")
        assertClose(53.5f.dp, other.height(), "as tall as they are")
        val rule = tag("question-rule")
        assertClose(15.dp, rule.top - other.bottom, "mt-3, and the frame's 3")
        assertClose(1.dp, rule.height(), "the rule is a hair")
        val submit = tag("question-submit")
        assertClose(12.dp, submit.top - rule.bottom, "pt-3")
        assertClose(32.dp, submit.height(), "h-8")
        assertClose(375.dp, submit.right, "at the content's right edge")
        val skip = tag("question-skip")
        assertClose(32.dp, skip.height(), "h-8")
        assertClose(8.dp, submit.left - skip.right, "gap-2")
        text("提交"); text("跳过")
        assertClose(13.dp, inner.bottom - submit.bottom, "12 and the border")
        assertClose(12.dp, card.bottom - inner.bottom, "pb-3")
        // Within a pixel and a half: each of the five labels rounds 17.5dp up to 53px.
        assertTrue(abs(588.5f.dp.value - card.height().value) <= 1.5f, "the whole card: the web's 588.5, was ${card.height()}")
        compose.onAllNodesWithTag("question-previous", useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun `a choice made is marked, and the answer on its way dims every choice and turns the submit`() {
        mount(SpecimenTheme.Light, "AskUserQuestion", single)
        tap("question-0-choice-0")
        interact("question-0-choice-0").assertIsSelected()
        override.value = PermissionRowOverride.Resolving()
        compose.waitForIdle()
        interact("question-submit").assertIsNotEnabled()
        node("提交中…").assertIsDisplayed()
        interact("question-skip").assertIsNotEnabled()
        interact("question-0-choice-1").assertIsNotEnabled()
        // The choice made keeps its mark while its answer is on its wire.
        interact("question-0-choice-0").assertIsSelected()
    }

    @Test
    fun `several questions show their header, and nothing chosen is said when Next is touched`() {
        mount(SpecimenTheme.Light, "AskUserQuestion", multi)
        compose.onNodeWithText("3 Questions", useUnmergedTree = true).assertIsDisplayed()
        val badges = tag("question-badges")
        // The words are 3 inside their badge (its padding): 12 + 3 above, 8 + 3 under.
        assertClose(15.dp, text("Database").top - badges.bottom, "the step's header as a badge, mt-3")
        val quote = tag("question-prompt-0")
        assertClose(11.dp, quote.top - text("Database").bottom, "the question mt-2 under it")
        assertClose(53.5f.dp, tag("question-0-choice-0").height(), "a choice with a description")
        val prev = tag("question-previous")
        assertClose(0.dp, prev.left - 37.dp, "“← 上一个” at the left")
        interact("question-previous").assertIsNotEnabled()
        val next = tag("question-next")
        assertClose(375.dp, next.right, "“下一个 →” at the right")
        tag("question-skip")
        compose.onAllNodesWithTag("question-submit", useUnmergedTree = true).assertCountEquals(0)
        compose.onAllNodesWithTag("question-error", useUnmergedTree = true).assertCountEquals(0)

        tap("question-next")
        compose.onNodeWithText("请至少选择一个选项或输入答案。", useUnmergedTree = true).assertIsDisplayed()
        assertClose(8.dp, tag("question-error").top - badges.bottom, "mt-2 under the badge row")

        tap("question-0-choice-0")
        compose.onNodeWithTag("question-0-choice-0", useUnmergedTree = true).assertIsSelected()
        compose.onNodeWithTag("question-0-choice-1", useUnmergedTree = true).assertIsNotSelected()
        compose.onAllNodesWithTag("question-error", useUnmergedTree = true).assertCountEquals(0)
        tap("question-next")
        // The step reads as a sentence, not as "[2/3]".
        compose.onNodeWithContentDescription("第 2 题，共 3 题", useUnmergedTree = true).assertIsDisplayed()
        interact("question-previous").assertIsEnabled()
        // Several choices: boxes, not circles; no description, so a lower choice.
        assertClose(33.5f.dp, tag("question-1-choice-0").height(), "8 + 17.5 + 8")
        assertEquals(3, count("question-1-choice-"), "the three choices")
        interact("question-1-other").assertIsDisplayed()
        compose.onAllNodesWithText("Speed", useUnmergedTree = true).assertCountEquals(1)
    }

    @Test
    fun `“Other” sets a single choice aside and opens a field to type in`() {
        mount(SpecimenTheme.Light, "AskUserQuestion", single)
        compose.onAllNodesWithTag("question-0-text", useUnmergedTree = true).assertCountEquals(0)
        tap("question-0-choice-0")
        tap("question-0-other")
        compose.onNodeWithTag("question-0-other", useUnmergedTree = true).assertIsSelected()
        compose.onNodeWithTag("question-0-choice-0", useUnmergedTree = true).assertIsNotSelected()
        val field = tag("question-0-text-box")
        assertClose(37.dp, field.left, "as wide as the content")
        assertClose(88.dp, field.height(), "min-h-[88px]")
        assertClose(17.dp, field.top - tag("question-0-other").bottom, "gap-1.5, mt-2, and the frame's 3")
    }

    /** `request_user_input`: `q-ruiother*.rects.json` and `q-ruinode.rects.json`. */
    @Test
    fun `a request_user_input is the web's other card`() {
        mount(SpecimenTheme.Light, "request_user_input", ruiother)
        val card = tag("question-tool-card")
        compose.onNodeWithText("Question", useUnmergedTree = true).assertIsDisplayed()
        val inner = tag("question-form-card")
        assertClose(57.5f.dp, inner.top - card.top, "the footer's own mt-3 over the 4: 45.5 + 12")
        val badges = tag("question-badges")
        assertClose(22.dp, badges.height(), "a badge 22 tall, the step in plain type")
        assertClose(16.dp, tag("question-progress").height(), "mono at 12/16, no pill")
        val prompt = tag("question-prompt-0")
        assertClose(12.dp, prompt.top - badges.bottom, "mt-3")
        assertClose(28.dp, prompt.height(), "a paragraph at 15/28")
        val first = tag("question-0-choice-0")
        assertClose(12.dp, first.top - prompt.bottom - 3.dp, "mt-3, and the frame's 3")
        assertClose(68.dp, first.height(), "8 + 24 + 4 + 24 + 8: markdown keeps 24px lines")
        assertClose(10.dp, tag("question-0-choice-1").top - first.bottom, "gap-1, and the two frames' 3")
        assertEquals(3, count("question-0-choice-"), "two choices and “以上都不是”")
        compose.onAllNodesWithTag("question-0-other", useUnmergedTree = true).assertCountEquals(0)
        compose.onAllNodesWithTag("question-0-text", useUnmergedTree = true).assertCountEquals(0)
        compose.onAllNodesWithTag("question-skip", useUnmergedTree = true).assertCountEquals(0)
        val submit = tag("question-submit")
        interact("question-submit").assertIsEnabled()
        assertClose(375.dp, submit.right, "Submit at the right, alone")

        tap("question-0-choice-0")
        val note = tag("question-add-note")
        assertClose(37.dp, note.left, "“添加备注” at the left once a choice is made")
        assertClose(submit.top, note.top, "on the same line")

        tap("question-add-note")
        assertClose(16.dp, tag("question-note-label").height(), "the note's label, 12/16")
        val field = tag("question-0-text-box")
        assertClose(60.dp, field.height(), "min-h-[60px]")
        // The last choice's frame (3), mt-3, the 16px label and its 4 under.
        assertClose(35.dp, field.top - tag("question-0-choice-2").bottom, "mt-3 under the label, which is mt-3 under the last choice")
        compose.onAllNodesWithTag("question-add-note", useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun `a request_user_input with nothing to choose is typed and runs over steps`() {
        mount(SpecimenTheme.Light, "request_user_input", ruinode)
        compose.onNodeWithText("2 Questions", useUnmergedTree = true).assertIsDisplayed()
        val field = tag("question-0-text-box")
        assertClose(88.dp, field.height(), "min-h-[88px]")
        assertClose(12.dp, field.top - tag("question-prompt-0").bottom, "mt-3")
        assertClose(32.dp, tag("question-next").height(), "h-8")
        interact("question-previous").assertIsNotEnabled()
        compose.onAllNodesWithTag("question-dismiss", useUnmergedTree = true).assertCountEquals(0)
    }

    /** Web `isAsyncRequestUserInput`: "Dismiss" only when the request says `isBlocking: false`. */
    @Test
    fun `a request_user_input that does not block may be dismissed`() {
        mount(SpecimenTheme.Light, "request_user_input", ruiasync)
        compose.onNodeWithText("忽略", useUnmergedTree = true).assertIsDisplayed()
        interact("question-submit").assertIsEnabled()
        compose.onAllNodesWithTag("question-add-note", useUnmergedTree = true).assertCountEquals(0)
        compose.onAllNodesWithTag("question-skip", useUnmergedTree = true).assertCountEquals(0)
    }

    /**
     * Web `skip`/`submit` on a native DSH question card: Skip answers just
     * this step and moves on — the whole card is NOT denied — and Submit
     * carries the reserved key's single JSON string beside the flat map.
     */
    @Test
    fun `a native dsh card skips one question and submits the structured batch`() {
        val submitted = mutableStateOf<List<PermissionAction>>(emptyList())
        val dsh = """{"hapiDshQuestionVersion":1,"questions":[
            {"question":"First?","options":[{"label":"Alpha"},{"label":"Beta"}]},
            {"question":"Second?","options":[{"label":" Gamma "},{"label":"Delta"}]}]}"""
        mount(SpecimenTheme.Light, "ask_user_question", dsh) { _, action -> submitted.value = submitted.value + action }

        tap("question-skip") // skips question 1, moves to question 2
        compose.onNodeWithContentDescription("第 2 题，共 2 题", useUnmergedTree = true).assertIsDisplayed()
        compose.onAllNodesWithTag("question-error", useUnmergedTree = true).assertCountEquals(0)
        tap("question-1-choice-0") // Gamma answers question 2
        tap("question-submit")

        assertEquals(
            listOf(
                PermissionAction.FlatAnswers(
                    linkedMapOf(
                        "0" to emptyList(),
                        "1" to listOf("Gamma"),
                        "__hapi_dsh_ask_user_v1" to listOf("""{"0":{"selected":[]},"1":{"selected":[" Gamma "]}}"""),
                    ),
                ),
            ),
            submitted.value,
        )
    }

    // ---------------------------------------------------------------- help --

    private fun show(
        name: String, theme: SpecimenTheme, tool: String, input: String,
        override: PermissionRowOverride? = null, then: () -> Unit = {},
    ) {
        mount(theme, tool, input, override)
        then()
        compose.waitForIdle()
        compose.captureSpecimen(name, theme)
    }

    /** The answer's state, as the view-model would change it once a choice is touched and the answer sent. */
    private val override = mutableStateOf<PermissionRowOverride?>(null)

    private fun mount(theme: SpecimenTheme, tool: String, input: String, state: PermissionRowOverride? = null, resolve: (String, PermissionAction) -> Unit = { _, _ -> }) {
        override.value = state
        val block = previewToolCall(
            // As the hub's reducer leaves a tool whose permission waits: pending.
            "q1", tool, ToolState.PENDING,
            permission = ToolPermission(id = "q1", status = "pending", presence = setOf("id", "status")),
        )
        block.tool = block.tool.copy(input = HapiJson.parseToJsonElement(input))
        compose.setContent {
            val stateNow by override
            val interactions = ChatInteractions(
                flavor = "claude", permissionOverrides = stateNow?.let { mapOf("q1" to it) } ?: emptyMap(),
                resolvePermission = resolve, retryFailedMessage = {},
            )
            Specimen(theme, margins = 12.dp) {
                CompositionLocalProvider(LocalChatInteractions provides interactions) {
                    ToolCallBlockView(block, basePath = null, modifier = Modifier.testTag("question-tool-card"))
                }
            }
        }
    }

    /** Touches a choice, then has the hub take its time with the answer: as it is while the answer is on its wire. */
    private fun choose(tag: String, sending: PermissionRowOverride) {
        tap(tag)
        override.value = sending
    }

    private fun tap(tag: String) {
        compose.waitForIdle()
        compose.onNodeWithTag(tag, useUnmergedTree = true).performClick()
    }

    private fun count(prefix: String) = compose.onAllNodes(
        SemanticsMatcher("testTag starts with $prefix") {
            it.config.contains(androidx.compose.ui.semantics.SemanticsProperties.TestTag) &&
                it.config[androidx.compose.ui.semantics.SemanticsProperties.TestTag].startsWith(prefix)
        },
        useUnmergedTree = true,
    ).fetchSemanticsNodes().size

    private fun tag(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun node(text: String) = compose.onNodeWithText(text, useUnmergedTree = true)

    private fun interact(tag: String) = compose.onNodeWithTag(tag, useUnmergedTree = true)

    private fun text(text: String): DpRect = node(text).fetchSemanticsNode().rect()


    private fun assertClose(expected: Dp, actual: Dp, message: String) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.width() = right - left

    private fun DpRect.height() = bottom - top

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    private val Float.dp get() = Dp(this)
}
