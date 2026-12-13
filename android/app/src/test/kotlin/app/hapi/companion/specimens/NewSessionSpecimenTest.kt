package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.newsession.AgyUi
import app.hapi.companion.feature.newsession.CodexImportSectionUi
import app.hapi.companion.feature.newsession.CursorModels
import app.hapi.companion.feature.newsession.CursorUi
import app.hapi.companion.feature.newsession.DirectoryStatusUi
import app.hapi.companion.feature.newsession.FlavorModelOptions
import app.hapi.companion.feature.newsession.LocalImportSectionUi
import app.hapi.companion.feature.newsession.MachineOptionUi
import app.hapi.companion.feature.newsession.localImportStrings
import app.hapi.protocol.wire.LocalImportFlavor
import app.hapi.companion.feature.newsession.NewSessionCatalogs
import app.hapi.companion.feature.newsession.NewSessionContent
import app.hapi.companion.feature.newsession.NewSessionForm
import app.hapi.companion.feature.newsession.NewSessionPage
import app.hapi.companion.feature.newsession.NewSessionUiState
import app.hapi.companion.feature.newsession.OptionItem
import app.hapi.companion.feature.newsession.PiImportSectionUi
import app.hapi.companion.feature.newsession.PermissionUi
import app.hapi.companion.feature.newsession.SESSION_TYPE_SIMPLE
import app.hapi.companion.feature.newsession.SESSION_TYPE_WORKTREE
import app.hapi.companion.feature.newsession.UnavailableAgentUi
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.catalog.PermissionModes
import com.github.takahirom.roborazzi.captureRoboImage
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The create form as Android draws it next to the web client's own shots of
 * the same form (`_style-parity/web-ref-usage/<language>-<theme>/newsession-*`: a machine
 * online, Claude chosen, two recent paths), with the web's measurements
 * asserted — the same 412×915 viewport, so every row lines up. The web shows
 * an import strip for Claude too; since batch 45 (2026-12-04) the app has the strip, and
 * the pages and the tests that measure against the web show it (`claudePageState`); the
 * other tests show the form without it (`mainState`) and keep their own numbers. Fake
 * data, no hub; see `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class NewSessionSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun pageLight() = page("new-session", SpecimenTheme.Light, claudePageState())
    @Test fun pageDark() = page("new-session", SpecimenTheme.Dark, claudePageState())
    @Test fun codexLight() = page("new-session-codex", SpecimenTheme.Light, codexState())
    @Test fun worktreeLight() = page("new-session-worktree", SpecimenTheme.Light, worktreeState())

    @Test
    @Config(qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
    fun pageEnglishLight() = page("new-session-en", SpecimenTheme.Light, claudePageState())

    /**
     * The web's rows (`newsession-main.styles.json`, Chinese, light): the header 57 with its hairline; a machine
     * row 85 tall, a directory row 139 (two recent paths), the session type 127, the agents 73, the history-import
     * strip 57.5 (batch 45: Claude's, as the web's page has it), then a select row of 85 for the model, the effort
     * and the permission, and the buttons' 64 at the end. Every row starts where the one before ended and its
     * hairline.
     */
    @Test
    fun theRowsAreTheWebRows() {
        show(SpecimenTheme.Light, claudePageState())
        val header = box(tag("new-session-header"))
        assertClose(57.dp, header.height(), "the header: 56 over a hairline")
        assertClose(52.dp, box(text("创建会话")).left, "the title 8px after the 32px back button")
        assertClose(24.dp, box(text("创建会话")).height(), "16/24")
        assertRow("new-session-machine", top = 57f, height = 85f)
        assertRow("new-session-directory", top = 142f, height = 139f)
        assertRow("new-session-type", top = 281f, height = 127f)
        assertRow("new-session-agent", top = 408f, height = 73f)
        assertRow("new-session-import", top = 481f, height = 57.5f)
        assertRow("new-session-model", top = 538.5f, height = 85f)
        assertRow("new-session-effort", top = 623.5f, height = 85f)
        assertRow("new-session-permission", top = 708.5f, height = 85f)
        assertRow("new-session-actions", top = 793.5f, height = 64f)
    }

    /** Every label: 12 in, 12 under its row's top, a whole 16px line in the medium weight. */
    @Test
    fun theLabelsAreTheWebLabels() {
        show(SpecimenTheme.Light, claudePageState())
        for ((word, top) in listOf("机器" to 69f, "目录" to 154f, "会话类型" to 293f, "代理" to 420f, "模型" to 550.5f, "权限模式" to 720.5f)) {
            val label = box(text(word))
            assertClose(12.dp, label.left, "\"$word\" left")
            assertClose(top.dp, label.top, "\"$word\" top")
            assertClose(16.dp, label.height(), "\"$word\" is one 16px line")
        }
        // "(optional)" is a span of its own to the semantics tree: the effort's label is found by the tag every select row's label has (the second one).
        val effort = compose.onAllNodesWithTag("new-session-label", useUnmergedTree = true)[1].fetchSemanticsNode().rect()
        assertClose(12.dp, effort.left, "the effort's label left")
        assertClose(635.5.dp, effort.top, "the effort's label top")
        assertClose(16.dp, effort.height(), "the effort's label is one 16px line")
    }

    /**
     * The controls: the machine's select `[12, 91, 390, 38]` with its text 9 in; the directory field
     * `[12, 176, 322, 38]` and Browse 38 tall ending at 402; the caption and the chips; the selects of the
     * model, effort and permission `[12, …, 390, 38]` with their text 13 in; Cancel and Create 36 tall, 8 apart,
     * the last ending at 402.
     */
    @Test
    fun theControlsAreTheWebBoxes() {
        show(SpecimenTheme.Light, claudePageState())
        val selects = compose.onAllNodesWithTag("new-session-select", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(4, selects.size, "machine, model, effort, permission")
        fun rectOf(index: Int) = compose.onAllNodesWithTag("new-session-select", useUnmergedTree = true)[index].fetchSemanticsNode().rect()
        assertBox(rectOf(0), left = 12f, top = 91f, width = 390f, height = 38f, "the machine's select")
        assertBox(rectOf(1), left = 12f, top = 572.5f, width = 390f, height = 38f, "the model's select")
        assertBox(rectOf(2), left = 12f, top = 657.5f, width = 390f, height = 38f, "the effort's select")
        assertBox(rectOf(3), left = 12f, top = 742.5f, width = 390f, height = 38f, "the permission's select")
        assertClose(21.dp, box(text("Ref Mac (darwin) · CLI 0.36.5")).left, "the machine's text: pl-2")
        assertClose(25.dp, compose.onAllNodesWithText("Default", useUnmergedTree = true)[0].fetchSemanticsNode().rect().left, "a select's text: pl-3")
        for (chevron in compose.onAllNodesWithTag("new-session-chevron", useUnmergedTree = true).fetchSemanticsNodes()) {
            val rect = chevron.rect()
            assertClose(16.dp, rect.height(), "the chevron is 16px")
            assertClose(16.dp, rect.width(), "the chevron is 16px")
            assertClose(390.dp, rect.right, "the chevron ends 12px before the select does")
        }

        val field = box(tag("new-session-directory-field"))
        assertBox(field, left = 12f, top = 176f, width = 322f, height = 38f, "the directory field")
        val browse = box(tag("new-session-browse"))
        assertBox(browse, left = 342f, top = 176f, width = 60f, height = 38f, "Browse", slack = 3f)
        val caption = box(text("最近路径:"))
        assertClose(12.dp, caption.left, "the caption left")
        assertClose(224.dp, caption.top, "the caption top")
        assertClose(16.dp, caption.height(), "the caption is one 16px line")
        // The chip is 8px round its words: `[12, 244, 79.7, 24]` on the web, the words a whole 16px line 4 inside it.
        val firstChip = box(text("github/hapi"))
        assertClose(20.dp, firstChip.left, "the first chip's words left", 3f)
        assertClose(248.dp, firstChip.top, "the first chip's words top", 3f)
        assertClose(16.dp, firstChip.height(), "the first chip's words are one 16px line")
        assertClose(248.dp, box(text("github/notes")).top, "the chips are on one line")

        val cancel = compose.onAllNodesWithTag("hapi-button", useUnmergedTree = true)[0].fetchSemanticsNode().rect()
        val create = compose.onAllNodesWithTag("hapi-button", useUnmergedTree = true)[1].fetchSemanticsNode().rect()
        assertBox(cancel, left = 274f, top = 805.5f, width = 60f, height = 36f, "Cancel", slack = 3f)
        assertBox(create, left = 342f, top = 805.5f, width = 60f, height = 36f, "Create", slack = 3f)
        assertClose(8.dp, create.left - cancel.right, "the buttons are 8px apart")
    }

    /**
     * The session type and the agents as the web draws them: a 13px radio 13px in, centred in its 34px row
     * (`[12, 325.5, 13, 13]`); "简单" at 33 and its description at 69, both centred on the radio; the worktree's
     * name broken over two 20px lines beside a description of two 16px ones — it is how the web's flex line
     * shares 369px — and the radio centred on their 40px; the agents 12 apart with "Claude" at 53.
     */
    @Test
    fun theTypeAndTheAgentsAreTheWebOnes() {
        show(SpecimenTheme.Light, mainState())
        fun radio(index: Int): DpRect = compose.onAllNodesWithTag("new-session-radio", useUnmergedTree = true)[index].fetchSemanticsNode().rect()
        assertEquals(5, compose.onAllNodesWithTag("new-session-radio", useUnmergedTree = true).fetchSemanticsNodes().size, "two types, three agents")
        assertBox(radio(0), left = 12f, top = 325.5f, width = 13f, height = 13f, "Simple's radio")
        assertBox(radio(1), left = 12f, top = 368.5f, width = 13f, height = 13f, "Worktree's radio")
        val simple = box(text("简单"))
        assertBox(simple, left = 33f, top = 322f, width = 28f, height = 20f, "Simple", slack = 2f)
        assertClose(69.dp, box(text("直接使用选定的目录")).left, "Simple's description: 8px after the name", slack = 2f)
        assertClose(324.dp, box(text("直接使用选定的目录")).top, "the description's line is centred on the name's")
        val worktree = box(text("工作树"))
        assertClose(33.dp, worktree.left, "Worktree left")
        assertClose(40.dp, worktree.height(), "the three-character name over two lines", slack = 1.5f)
        assertClose(355.dp, worktree.top, "Worktree's line starts at the row's top", slack = 1f)
        assertClose(80.dp, box(text("在仓库旁创建新工作树（Cursor 使用原生 ~/.cursor/worktrees）")).left, "its description: the name's share of the line and 8", slack = 3f)

        // Where a name starts is after the widths of the names before it, and fonts differ a little: 3px of slack.
        for ((index, name, left) in listOf(Triple(2, "Claude", 53f), Triple(3, "Codex", 151.2f), Triple(4, "Cursor", 245.4f))) {
            assertClose(left.dp, box(text(name)).left, "$name: after its radio, a 16px icon and 6px twice", slack = 5f)
            assertClose(445.dp, box(text(name)).top, "$name is centred in a 26px line")
            assertClose(448.5.dp, radio(index).top, "$name's radio")
        }
        assertBox(box(tag("new-session-more-agents")), left = 300.8f, top = 442f, width = 96.6f, height = 26f, "More Agents", slack = 8f)
    }

    /** In English the More Agents button does not fit the agents' line: it stands 8px under it, and the rows below move down by 6. */
    @Test
    @Config(qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
    fun englishBreaksTheLinesAsTheWebDoes() {
        show(SpecimenTheme.Light, mainState())
        assertRow("new-session-type", top = 281f, height = 121f, slack = 1.5f)
        // On the web the three names and More Agents are 396.6px, four too many for the line: the button stands 8px
        // under it and every item of the line is 20px. The test's Roboto is a little narrower than the web's font,
        // so which of the two happens here is read off the button, and what follows it is checked either way.
        val more = box(tag("new-session-more-agents"))
        val claude = box(text("Claude"))
        val onItsOwnLine = more.top > claude.bottom
        if (onItsOwnLine) {
            assertRow("new-session-agent", top = 402f, height = 101f, slack = 1.5f)
            assertBox(more, left = 12f, top = 464f, width = 107.6f, height = 26f, "More Agents on its own line", slack = 2f)
            assertClose(20.dp, claude.height(), "the agents' line is 20px with nothing taller on it")
            assertRow("new-session-model", top = 503f, height = 85f, slack = 1.5f)
            assertRow("new-session-actions", top = 758f, height = 64f, slack = 1.5f)
        } else {
            assertClose(439.dp, claude.top, "centred in the line the 26px button makes: 436 + 3")
            assertRow("new-session-agent", top = 402f, height = 73f, slack = 1.5f)
        }
        val worktree = box(text("Worktree"))
        assertClose(20.dp, worktree.height(), "the English name keeps one line")
        assertClose(32.dp, box(text("Create a new worktree next to repo (Cursor uses native ~/.cursor/worktrees)")).height(), "and its description takes two", slack = 1f)
    }

    /** Codex: the history strip stands where the web's does — `[0, 481, 412, 57.5]`, its button 30 tall at the end — and collaboration mode follows the permission. */
    @Test
    fun theCodexFormIsTheWebForm() {
        show(SpecimenTheme.Light, codexState())
        assertRow("new-session-agent", top = 408f, height = 73f)
        val title = box(text("导入 Codex 历史"))
        assertBox(title, left = 12f, top = 493f, width = 88f, height = 16f, "the strip's title", slack = 3f)
        assertClose(509.dp, box(text("可选：先单选一个本机 Codex 会话，再选择模型/推理强度，点创建时导入。")).top, "the description 16px under it")
        assertClose(16.5.dp, box(text("可选：先单选一个本机 Codex 会话，再选择模型/推理强度，点创建时导入。")).height(), "an 11px line in a 16.5px box", slack = 1f)
        assertBox(box(tag("new-session-choose-history")), left = 336f, top = 494.3f, width = 66f, height = 30f, "Choose history", slack = 3f)
        assertRow("new-session-model", top = 538.5f, height = 85f)
        assertClose(572.5.dp, select(1).fetchSemanticsNode().rect().top, "the model's select")
        assertRow("new-session-reasoning-effort", top = 623.5f, height = 85f)
        assertRow("new-session-permission", top = 708.5f, height = 85f)
        assertRow("new-session-collaboration", top = 793.5f, height = 85f)
        assertRow("new-session-actions", top = 878.5f, height = 64f)
    }

    /** Worktree chosen: the directory row grows by the 24px status box (4 above it), and the name's field is `[33, 391, 369, 30]`. */
    @Test
    fun worktreeChosenIsTheWebWorktree() {
        show(SpecimenTheme.Light, worktreeState())
        assertRow("new-session-directory", top = 142f, height = 173f)
        val status = box(text("worktree 需要已存在的仓库目录。"))
        assertClose(282.dp, status.top, "the status's words: 4 inside the box, which is 6 + 4 under the chips")
        assertBox(box(tag("new-session-worktree-name")), left = 33f, top = 391f, width = 369f, height = 30f, "the name's field")
        assertRow("new-session-type", top = 315f, height = 121f, slack = 1.5f)
        // The box: 4 + a 16px line + 4 tall, its ground the web's red-50 in a light theme.
        assertBox(box(tag("new-session-directory-status")), left = 12f, top = 278f, width = 390f, height = 24f, "the status box")
        val corner = compose.pixelsOf(assertNotNull(view), "new-session-directory-status").getPixel(18, 18)
        assertEquals("fef2f2", String.format("%06x", 0xFFFFFF and corner), "red-50")
    }

    /** In a dark theme the same box is the web's `red-900` at a fifth over the canvas, its words in `red-400`. */
    @Test
    fun theStatusBoxIsDarkerInADarkTheme() {
        show(SpecimenTheme.Dark, worktreeState())
        val corner = compose.pixelsOf(assertNotNull(view), "new-session-directory-status").getPixel(18, 18)
        // red-900 (130, 24, 26) at a fifth over the dark canvas (28, 28, 30): 48, 27, 29.
        assertTrue(abs(48 - android.graphics.Color.red(corner)) <= 1, "red: ${android.graphics.Color.red(corner)}")
        assertTrue(abs(27 - android.graphics.Color.green(corner)) <= 1, "green: ${android.graphics.Color.green(corner)}")
        assertTrue(abs(29 - android.graphics.Color.blue(corner)) <= 1, "blue: ${android.graphics.Color.blue(corner)}")
    }

    /** More Agents shows what the machine lacks — at 70%, each with why — and says Hide other Agents; a touch on one of them picks nothing. */
    @Test
    fun moreAgentsShowsTheRest() {
        val calls = Calls()
        show(SpecimenTheme.Light, mainState(), calls, animate = true)
        assertEquals(5, compose.onAllNodesWithTag("new-session-radio", useUnmergedTree = true).fetchSemanticsNodes().size)
        compose.onNodeWithTag("new-session-more-agents").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("收起其他 Agent").assertIsDisplayed()
        assertEquals(15, compose.onAllNodesWithTag("new-session-radio", useUnmergedTree = true).fetchSemanticsNodes().size, "three installed and ten not")
        assertEquals(9, compose.onAllNodesWithText("(未安装或不在 PATH 中)", useUnmergedTree = true).fetchSemanticsNodes().size, "each with why")
        assertEquals(1, compose.onAllNodesWithText("(Runner 配置无效)", useUnmergedTree = true).fetchSemanticsNodes().size, "the one refused for its configuration")
        compose.onNodeWithText("Antigravity", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertNull(calls.agent, "an agent the machine lacks cannot be picked")
        compose.onNodeWithText("Codex").performClick()
        compose.waitForIdle()
        assertEquals("codex", calls.agent)
        compose.onNodeWithText("收起其他 Agent").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("更多 Agent").assertIsDisplayed()
        assertEquals(5, compose.onAllNodesWithTag("new-session-radio", useUnmergedTree = true).fetchSemanticsNodes().size)
    }

    /** A select opens its rows in a centred dialog (P7c), the chosen one marked; a row's touch picks it. Browse, Cancel and Create each do their one thing. */
    @Test
    fun theControlsAnswer() {
        val calls = Calls()
        show(
            SpecimenTheme.Light,
            mainState().copy(machines = listOf(MachineOptionUi("ref-machine", "Ref Mac (darwin) · CLI 0.36.5"), MachineOptionUi("studio", "Studio Mac (darwin) · CLI 0.36.7"))),
            calls,
            animate = true,
        )
        select(0).performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("new-session-select-menu", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("Studio Mac (darwin) · CLI 0.36.7").performClick()
        compose.waitForIdle()
        assertEquals("studio", calls.machine)
        select(3).performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Plan Mode").performClick()
        compose.waitForIdle()
        assertEquals("plan", calls.permission)
        compose.onNodeWithTag("new-session-browse").performClick()
        compose.onNodeWithText("取消").performClick()
        compose.onNodeWithText("创建").performClick()
        compose.waitForIdle()
        assertEquals(1, calls.browse)
        assertEquals(1, calls.cancel)
        assertEquals(1, calls.create)
    }

    /** Create cannot be pressed while the form cannot create; what is typed as the worktree's name is the form's. */
    @Test
    fun createWaitsAndTheNameIsTyped() {
        val calls = Calls()
        show(SpecimenTheme.Light, worktreeState().copy(canCreate = false), calls, animate = true)
        compose.onNodeWithText("创建").performClick()
        compose.waitForIdle()
        assertEquals(0, calls.create)
        compose.onNodeWithTag("new-session-worktree-name-input").performTextInput("feature-y")
        compose.waitForIdle()
        assertEquals("feature-y", calls.worktreeName)
    }

    /**
     * The web's YOLO toggle — Berry's, the one flavor still on it (★ batch 43: this test had Cursor here, which is
     * on the mode select on the web): a 36×20 track that is the border colour until it is on; its thumb 16px, 2px in.
     * Web `newsession-berry` (zh-CN, 412 wide): Berry Agent, Claude and Codex on the agents' first line, Cursor and
     * More Agents on the second; the row at 509, its label at 521, three lines at 543 / 563 / 579 (20 + 16 + 16),
     * the switch `[366, 559, 36, 20]` centred on them.
     */
    @Test
    fun theYoloToggleIsTheWebToggle() {
        val calls = Calls()
        val toggle = mainState().copy(
            form = NewSessionForm(machineId = REF, directory = "/data/github/hapi", agent = "berry"),
            agents = listOf(OptionItem("berry", "Berry Agent"), OptionItem("claude", "Claude"), OptionItem("codex", "Codex"), OptionItem("cursor", "Cursor")),
            modelOptions = null,
            effortOptions = null,
            permission = PermissionUi.YoloToggle("Yolo"),
        )
        show(SpecimenTheme.Light, toggle, calls, animate = true)
        assertRow("new-session-agent", 408f, 101f)
        assertBox(box(text("Berry Agent")), 53f, 442f, 76.8f, 20f, "Berry Agent, first in the catalog's order", slack = 5f)
        // (Its x is where the test's font ends "Cursor": the web's 108.4, less under Roboto.)
        assertClose(473.dp, box(text("Cursor")).top, "Cursor on the second line (its text 3 into the 26px line)")
        val more = box(tag("new-session-more-agents"))
        assertClose(470.dp, more.top, "More Agents on the same line, 26 high")
        assertClose(26.dp, more.height(), "More Agents: 26 high")
        assertRow("new-session-permission", 509f, 99f)
        val yoloLabel = box(text("YOLO 模式"))
        assertClose(12.dp, yoloLabel.left, "the label starts at 12")
        assertClose(521.dp, yoloLabel.top, "the label at 521")
        assertClose(16.dp, yoloLabel.height(), "the label: one line of 16")
        // Three lines at 12: what it does (14/20), then two of the hint's 12/16 — the second says the native mode.
        val whatItDoes = box(text("跳过审批和沙箱"))
        assertClose(12.dp, whatItDoes.left, "what it does starts at 12")
        assertClose(543.dp, whatItDoes.top, "what it does at 543")
        assertClose(20.dp, whatItDoes.height(), "what it does: 14/20")
        val underIt = box(text("启动时使用危险的代理标志。"))
        assertClose(12.dp, underIt.left, "the line under it starts at 12")
        assertClose(whatItDoes.bottom, underIt.top, "the line under it right below")
        assertClose(16.dp, underIt.height(), "the line under it: 12/16")
        val native = box(text("将应用原生的 Yolo 模式。"))
        assertClose(12.dp, native.left, "the native-mode line starts at 12")
        assertClose(underIt.bottom, native.top, "the native-mode line right below")
        assertClose(16.dp, native.height(), "the native-mode line: 12/16")
        // The switch is centred on the three lines (543 .. 595: 559).
        val track = box(tag("new-session-toggle"))
        assertClose((whatItDoes.top + native.bottom) / 2, (track.top + track.bottom) / 2, "the switch centred on the lines", slack = 1.5f)
        assertBox(box(tag("new-session-toggle")), 366f, 559f, 36f, 20f, "the toggle", slack = 1.5f)
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/new-session-yolo-light.png")
        compose.onNodeWithTag("new-session-toggle").performClick()
        compose.waitForIdle()
        assertEquals(true, calls.yolo)
    }

    /**
     * ★ Cursor is on the web's mode select (batch 43: the app had the YOLO toggle here and sent `yolo`). Web
     * `newsession-cursor` (zh-CN, 412 wide): its model select reading "Auto", the line that says the list is empty
     * right under it, 权限模式 at 664.5 with its select `[12, 686.5, 390, 38]`, the buttons at 749.5. Since batch
     * 45 the page has the web's Cursor history strip under the agents too (`[0, 481, 412, 57.5]`), so the rows
     * stand where the web's do.
     */
    @Test
    fun cursorsPermissionIsTheWebsSelect() {
        val calls = Calls()
        val cursor = mainState().copy(
            form = NewSessionForm(machineId = REF, directory = "/data/github/hapi", agent = "cursor"),
            localImport = LocalImportSectionUi(words = wordsOf(LocalImportFlavor.Cursor)),
            modelOptions = null,
            effortOptions = null,
            permission = PermissionUi.NativeSelect(PermissionModes.forFlavor("cursor").map { OptionItem(it.wireId, it.label) }),
            cursor = CursorUi.Ready(
                mode = CursorModels.PickerMode.FLAT,
                modelOptions = listOf(OptionItem("auto", "Auto")),
                selectedModel = "auto",
                variantOptions = emptyList(),
                selectedVariant = "auto",
                showVariantPicker = false,
                unavailable = true,
            ),
        )
        show(SpecimenTheme.Light, cursor, calls, animate = true)
        assertRow("new-session-import", 481f, 57.5f)
        assertBox(box(text("导入 Cursor 历史")), 12f, 493f, 96f, 16f, "the strip's title", slack = 6f)
        assertRow("new-session-model", 538.5f, 85f)
        assertBox(box(select(1)), 12f, 572.5f, 390f, 38f, "the model select: the machine's has the tag too")
        assertBox(box(text("Auto")), 25f, 581.5f, 30f, 20f, "it reads Auto", slack = 6f)
        val empty = box(text("暂无 Cursor 模型列表。请先运行一次 Cursor 会话，或使用 Auto。"))
        assertClose(12.dp, empty.left, "the line under it starts at 12")
        assertClose(623.5.dp, empty.top, "the line under it: right under the select's row")
        assertClose(16.dp, empty.height(), "one line of 16")
        assertEquals(0, compose.onAllNodesWithTag("new-session-toggle", useUnmergedTree = true).fetchSemanticsNodes().size, "no toggle on the page")
        assertRow("new-session-permission", 652.5f, 85f)
        assertBox(box(text("权限模式")), 12f, 664.5f, 48f, 16f, "the label")
        assertBox(box(select(2)), 12f, 686.5f, 390f, 38f, "Cursor's permission select")
        assertBox(box(text("Default")), 25f, 695.5f, 44f, 20f, "it starts on Default", slack = 6f)
        assertRow("new-session-actions", 737.5f, 64f)
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/new-session-cursor-light.png")
        select(2).performClick()
        compose.waitForIdle()
        // (The select's own text is a node of the same name while its rows are open: the rows are the last ones.)
        for (word in listOf("Default", "Plan Mode", "Ask Mode", "Debug Mode", "Auto", "Yolo")) {
            assertTrue(compose.onAllNodesWithText(word).fetchSemanticsNodes().isNotEmpty(), "the menu offers $word")
        }
        compose.onAllNodesWithText("Plan Mode").onLast().assertIsDisplayed().performClick()
        compose.waitForIdle()
        assertEquals("plan", calls.permission)
    }

    /**
     * ★ Antigravity is on the web's mode select and starts on Request Review — it has no Default (batch 43: the app
     * had the YOLO toggle here). Web `newsession-agy` (zh-CN, 412 wide): the agents in the catalog's order, so
     * Antigravity is first and Cursor and More Agents take the second line; the model row with its sign-in wall —
     * the red line (three lines, 48), the hint, the outlined Retry 48×26; 权限模式 at 676 with its select
     * `[12, 698, 390, 38]`; the buttons at 761. (The wall's words are the app's own on purpose: the web has no
     * Chinese for them and shows English there.)
     */
    @Test
    fun antigravitysPermissionIsTheWebsSelect() {
        val calls = Calls()
        val agy = mainState().copy(
            form = NewSessionForm(machineId = REF, directory = "/data/github/hapi", agent = "agy", permissionMode = "request-review"),
            agents = listOf(OptionItem("agy", "Antigravity"), OptionItem("claude", "Claude"), OptionItem("codex", "Codex"), OptionItem("cursor", "Cursor")),
            modelOptions = null,
            effortOptions = null,
            permission = PermissionUi.NativeSelect(PermissionModes.forFlavor("agy").map { OptionItem(it.wireId, it.label) }),
            agy = AgyUi.Error(
                "HTTP 503 Service Unavailable: {\"success\":false,\"error\":\"RPC handler not registered: ref-machine:listAgyModels\",\"code\":\"rpc_target_missing\"}",
            ),
        )
        show(SpecimenTheme.Light, agy, calls, animate = true)
        assertRow("new-session-agent", 408f, 101f, slack = 27f)
        assertBox(box(text("Antigravity")), 53f, 442f, 69.5f, 20f, "Antigravity, first in the catalog's order", slack = 6f)
        // On the web Cursor does not fit the first line by 9px and takes the second with More Agents; the test's
        // font is that much narrower and keeps all four on one line. Everything below is measured from the row's end.
        val agentsBottom = box(tag("new-session-agent")).bottom
        val error = box(compose.onNode(hasText("需要身份验证", substring = true), useUnmergedTree = true))
        assertClose(12.dp, error.left, "the red line starts at 12")
        assertClose(agentsBottom + 36.dp, error.top, "the red line: the row's 12, the label's 16 and 8")
        // The test's font is a little narrower than the web's: three lines as on the web, or one more.
        assertTrue(error.height() == 48.dp || error.height() == 64.dp, "three or four lines of 16: ${error.height()}")
        val shift = error.height() - 48.dp
        assertClose(155.dp + shift, box(tag("new-session-model")).height(), "the model row: 12 + 16 + 8 + 48 + 8 + 16 + 8 + 26 + 12 + 1")
        val hint = box(text("请在终端运行 `agy` 以登录 Google。"))
        assertClose(error.bottom + 8.dp, hint.top, "the hint, 8 under the red line")
        assertClose(12.dp, hint.left, "the hint starts at 12")
        val retry = box(text("重试"))
        assertClose(hint.bottom + 13.dp, retry.top, "Retry (a 26px word: its text 5 in), 8 under the hint")
        assertClose(24f.dp, retry.width(), "Retry is its 24px word (the web's button is 48 with its 32px word)", slack = 4f)
        val permissionTop = box(tag("new-session-model")).bottom
        assertClose(agentsBottom + 155.dp + shift, permissionTop, "the permission row right under the model row (on the web: 509 + 155 = 664)")
        assertClose(85.dp, box(tag("new-session-permission")).height(), "12 + 16 + 6 + 38 + 12 + 1")
        assertBox(box(text("权限模式")), 12f, 676f + shift.value + (permissionTop - 664.dp).value, 48f, 16f, "the label")
        assertBox(box(select(1)), 12f, 698f + shift.value + (permissionTop - 664.dp).value, 390f, 38f, "Antigravity's permission select")
        assertBox(box(text("Request Review")), 25f, 707f + shift.value + (permissionTop - 664.dp).value, 92f, 20f, "it starts on Request Review", slack = 8f)
        assertClose(permissionTop + 85.dp, box(tag("new-session-actions")).top, "the buttons' row right under it (on the web: 664 + 85 = 749)")
        assertClose(64.dp, box(tag("new-session-actions")).height(), "12 + 36 + 16")
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/new-session-agy-light.png")
        select(1).performClick()
        compose.waitForIdle()
        for (word in listOf("Request Review", "Accept Edits", "Plan Mode", "Always Proceed")) {
            compose.onAllNodesWithText(word).onLast().assertIsDisplayed()
        }
        compose.onAllNodesWithText("Always Proceed").onLast().performClick()
        compose.waitForIdle()
        assertEquals("always-proceed", calls.permission)
    }

    /**
     * Pi's permission is managed: the web's note under the label, two lines (web `newsession-pi`, zh-CN, 412 wide:
     * 权限模式 at 802.5, "由代理管理" at 824.5 (14/20), the hint at 846.5 (12/16), the buttons at 887.5). Above it,
     * as on the web: Pi's history strip, the model select ("Default") with the failure's red line under it, and the
     * thinking level whose first row is the page's own word for it (默认 on the web; the app said "Default" until
     * batch 43).
     */
    @Test
    fun pisPermissionIsTheManagedNote() {
        val pi = mainState().copy(
            form = NewSessionForm(machineId = REF, directory = "/data/github/hapi", agent = "pi"),
            agents = listOf(OptionItem("claude", "Claude"), OptionItem("codex", "Codex"), OptionItem("cursor", "Cursor"), OptionItem("pi", "Pi")),
            modelOptions = FlavorModelOptions.piModelOptions(emptyList()),
            modelsError = "加载模型失败: HTTP 503 Service Unavailable: {\"success\":false,\"error\":\"RPC handler not registered: ref-machine:listPiModelsForMachine\",\"code\":\"rpc_target_missing\"}",
            effortOptions = listOf(OptionItem("auto", "默认")) + FlavorModelOptions.piThinkingLevelOptions(null, null),
            reasoningEffortOptions = null,
            permission = PermissionUi.Managed,
            piImport = PiImportSectionUi(),
        )
        show(SpecimenTheme.Light, pi)
        assertRow("new-session-agent", 408f, 101f)
        assertBox(box(text("Pi")), 341.8f, 442f, 12.1f, 20f, "Pi, fourth on the agents' first line", slack = 9f)
        assertBox(box(tag("new-session-choose-history")), 336f, 522.3f, 66f, 30f, "the strip's Choose history")
        val failure = box(compose.onNode(hasText("加载模型失败", substring = true), useUnmergedTree = true))
        assertClose(600.5f.dp, box(select(1)).top, "the model select", slack = 0.8f)
        assertClose(12.dp, failure.left, "the failure starts at 12")
        assertTrue(failure.height() == 48.dp || failure.height() == 64.dp, "three or four lines of 16: ${failure.height()}")
        val shift = failure.height() - 48.dp
        assertClose(box(select(1)).bottom + 6.dp, failure.top, "the failure, 6 under the select")
        val labels = compose.onAllNodesWithTag("new-session-label", useUnmergedTree = true)
        assertBox(box(labels[1]), 12f, 717.5f + shift.value, 82.3f, 16f, "the thinking level's label", slack = 4f)
        assertBox(box(select(2)), 12f, 739.5f + shift.value, 390f, 38f, "the thinking level's select")
        assertBox(box(text("默认")), 25f, 748.5f + shift.value, 24f, 20f, "its first row in the page's own words", slack = 4f)
        // (The half-pixel rows of the web — the strip is 57.5 — round to within a pixel.)
        assertRow("new-session-permission", 790.5f + shift.value, 85f, slack = 1.2f)
        assertBox(box(text("权限模式")), 12f, 802.5f + shift.value, 48f, 16f, "the label")
        assertBox(box(text("由代理管理")), 12f, 824.5f + shift.value, 70f, 20f, "the title", slack = 5f)
        assertBox(box(text("此代理自行管理权限，YOLO 模式不适用。")), 12f, 846.5f + shift.value, 221f, 16f, "the hint", slack = 8f)
        assertEquals(0, compose.onAllNodesWithTag("new-session-toggle", useUnmergedTree = true).fetchSemanticsNodes().size, "no toggle on the page")
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/new-session-pi-light.png")
    }

    /** Still checking: one line in the hint colour, in a row of 8 + 16 + 8 and its hairline. */
    @Test
    fun theAgentsAreStillBeingChecked() {
        // ★ With no agent to list the lines' layout has nothing to lay out: the first fix of this batch crashed here.
        show(SpecimenTheme.Light, checkingState().copy(agentAvailabilityLoading = true), animate = true)
        compose.onNodeWithText("正在检查已安装的 Agent…").assertIsDisplayed()
        assertClose(33.dp, box(tag("new-session-agent-note")).height(), "8 + 16 + 8 and the hairline")
        assertEquals(0, compose.onAllNodesWithText("重试").fetchSemanticsNodes().size)
    }

    /**
     * The check failed: red, with an underlined Retry that asks again — and where the web has them.
     * ★ Measured since 2026-12-04 13:14, on the emulator: Retry stood 12px off the screen's edge (the 12px of its
     * start padding were left out of its reported width), and the sentence was the hub's envelope where the web says
     * its own. Web `newsession-failed` (zh-CN, 412 wide): the sentence at 12, Retry 24 wide with its right edge at
     * 402, the two on one line, the row 33 high.
     */
    @Test
    fun aFailedCheckOffersRetry() {
        val calls = Calls()
        show(SpecimenTheme.Light, checkingState().copy(agentAvailabilityLoading = false, agentAvailabilityError = "无法检查已安装的 Agent。"), calls, animate = true)
        val sentence = box(text("无法检查已安装的 Agent。"))
        val retry = box(text("重试"))
        compose.onNodeWithText("无法检查已安装的 Agent。").assertIsDisplayed()
        assertClose(12.dp, sentence.left, "the sentence starts at the row's 12")
        assertClose(16.dp, sentence.height(), "one line of 16")
        // Retry's box, as the tree gives it, is its word, the 12 before it and the 2 above and below (the padded
        // node); in the row it lays out 16 tall.
        assertClose(24.dp, retry.width() - 12.dp, "Retry is a 24px word", slack = 3f)
        assertClose(402.dp, retry.right, "Retry ends 10 from the screen's edge (the row's `pr-[10px]`)", slack = 1f)
        assertClose(20.dp, retry.height(), "the word and the 2 above and below that make it touchable")
        assertClose(sentence.top, retry.top + 2.dp, "on the sentence's line")
        assertClose(sentence.right, retry.left, "the sentence's box ends where Retry's 12 begin (`gap-3`)")
        assertClose(33.dp, box(tag("new-session-agent-note")).height(), "8 + 16 + 8 and the hairline")
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/new-session-failed-light.png")
        compose.onNodeWithText("重试").performClick()
        compose.waitForIdle()
        assertEquals(1, calls.retry)
    }

    /**
     * ★ The same line with the sentence that wraps (the web's `runnerUpgradeRequired`, in English): the sentence two
     * lines (32), Retry a 16px word centred beside it, 12 after the sentence's box, ending at 402; the row 49 high.
     * Web `newsession-failedupgrade` (en, 412 wide): the sentence `[12, 457, 348, 32]`, Retry `[372, 465, 30, 16]`.
     */
    @Test
    @Config(qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
    fun aFailedCheckWithAWrappingSentenceLeavesRetryBesideIt() {
        val words = "Upgrade and restart this machine's HAPI runner before creating sessions."
        show(SpecimenTheme.Light, checkingState().copy(agentAvailabilityLoading = false, agentAvailabilityError = words), animate = true)
        val sentence = box(text(words))
        val retry = box(text("Retry"))
        compose.onNodeWithText(words).assertIsDisplayed()
        assertClose(12.dp, sentence.left, "the sentence starts at 12")
        assertClose(32.dp, sentence.height(), "two lines of 16")
        // The test's font is a little narrower than the web's: the word's width is given room.
        assertClose(348.dp, sentence.width(), "the sentence's box: what is left of 390 after Retry's 12 and its word (web: 348)", slack = 6f)
        assertClose(30.dp, retry.width() - 12.dp, "Retry is a 30px word in English (web: 30)", slack = 6f)
        assertClose(sentence.right, retry.left, "12 after the sentence's box: its end is where Retry's box begins")
        assertClose(402.dp, retry.right, "Retry ends at 402", slack = 1f)
        assertClose(sentence.top + 8.dp, retry.top + 2.dp, "centred beside the two lines: 8 down (the tree's box has the 2 above the word)")
        assertClose(49.dp, box(tag("new-session-agent-note")).height(), "8 + 32 + 8 and the hairline")
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/new-session-failed-upgrade-en-light.png")
    }

    /** None installed: red, and nothing to press. */
    @Test
    fun aMachineWithNoAgentSaysSo() {
        show(SpecimenTheme.Light, checkingState().copy(agentAvailabilityLoading = false, noAgentsAvailable = true, unavailableAgents = NewSessionUnavailability.ALL), animate = true)
        compose.onNodeWithText("此机器上没有安装受支持的 Agent。").assertIsDisplayed()
        assertEquals(0, compose.onAllNodesWithText("重试").fetchSemanticsNodes().size, "nothing to press when none is installed")
        compose.onNodeWithTag("new-session-more-agents").assertIsDisplayed()
    }

    /** No machine online: the select says so and cannot be opened. */
    @Test
    fun noMachineIsSaidInTheSelect() {
        show(SpecimenTheme.Light, mainState().copy(machines = emptyList(), form = NewSessionForm()), animate = true)
        compose.onNodeWithText("无可用机器").assertIsDisplayed()
        select(0).performClick()
        compose.waitForIdle()
        assertEquals(0, compose.onAllNodesWithTag("hapi-view-menu", useUnmergedTree = true).fetchSemanticsNodes().size)
    }

    /** While the machines load the select says that, as the web's one option does. */
    @Test
    fun loadingMachinesIsSaidInTheSelect() {
        show(SpecimenTheme.Light, mainState().copy(machines = emptyList(), form = NewSessionForm(), machinesLoading = true), animate = true)
        compose.onNodeWithText("加载机器…").assertIsDisplayed()
    }

    /**
     * ★ What the first signed build got wrong (seen on the emulator, 2026-12-04 10:08): Compose's `FlowRow` squeezes
     * an item into what is left of a line — a name broke over lines, a reason was cut to a narrow column — and a
     * line came out 150px tall. The lines are made as CSS `flex-wrap` makes them: every item at the width it asks
     * for, a new line when the next does not fit; a line is as tall as its tallest item and 8 is between lines.
     */
    @Test
    fun moreAgentsLaysItsLinesOutWithoutGaps() {
        show(SpecimenTheme.Light, mainState(), animate = true)
        compose.onNodeWithTag("new-session-more-agents").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("收起其他 Agent").assertIsDisplayed()
        val names = listOf("Antigravity", "Berry Agent", "DeepSeek Harness", "Copilot", "Grok Build", "Hermes", "Kimi", "OpenCode", "Pi", "ZCode")
        // Every name is whole on its line: as wide as it is with its radio, its icon and why, at the least.
        for (name in names) {
            assertTrue(box(text(name)).height() <= 20.8.dp, "$name keeps to one line: ${box(text(name)).height()}")
        }
        // One under another, each a line's height and 8 under the one before it: no blank band between them.
        val tops = names.map { box(text(it)).top.value }
        val steps = tops.zipWithNext { a, b -> b - a }
        assertTrue(steps.all { it in 20f..34f }, "the names follow 28 apart (20px lines, 8 between): $steps")
        val grok = box(text("(Runner 配置无效)"))
        assertTrue(grok.width() >= 80.dp && grok.height() <= 16.8.dp, "the reason is whole too: ${grok.width()} x ${grok.height()}")
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/new-session-more-agents-light.png")
    }

    /**
     * ★ What the first signed build got wrong too: only the 13px radio picked Worktree — a touch on its name did
     * nothing. The name stands for the row: a touch anywhere on it picks Worktree, as one anywhere on Simple's row
     * picks Simple, and the name's field takes the description's place.
     */
    @Test
    fun worktreeIsPickedByATouchOnItsName() {
        var state by mutableStateOf(mainState())
        compose.mainClock.autoAdvance = true
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                view = androidx.compose.ui.platform.LocalView.current
                Box(Modifier.size(412.dp, 915.dp)) {
                    NewSessionPage(title = stringResource(R.string.new_session_title), onBack = {}) {
                        NewSessionContent(
                            state = state,
                            onMachineSelected = {},
                            onDirectoryChange = {},
                            onSuggestionPicked = {},
                            onRecentPathPicked = {},
                            onSessionTypeChange = { state = state.copy(form = state.form.copy(sessionType = it)) },
                            onWorktreeNameChange = { state = state.copy(form = state.form.copy(worktreeName = it)) },
                            onAgentSelected = {},
                            onModelSelected = {},
                            onEffortSelected = {},
                            onReasoningEffortSelected = {},
                            onPermissionModeSelected = {},
                            onYoloToggle = {},
                            onCollaborationModeSelected = {},
                            onCopilotAgentModeSelected = {},
                            onServiceTierSelected = {},
                            onCreate = {},
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("工作树", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(SESSION_TYPE_WORKTREE, state.form.sessionType)
        // In this state the directory row has no status box: the type row starts at 281.
        assertBox(box(tag("new-session-worktree-name")), left = 33f, top = 357f, width = 369f, height = 30f, "the name's field where the description was")
        compose.onNodeWithTag("new-session-worktree-name-input").performTextInput("feature-y")
        compose.waitForIdle()
        assertEquals("feature-y", state.form.worktreeName)
        assertEquals(0, compose.onAllNodesWithText("在仓库旁创建新工作树（Cursor 使用原生 ~/.cursor/worktrees）", useUnmergedTree = true).fetchSemanticsNodes().size, "the description gave way")
        compose.onNodeWithText("简单", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(SESSION_TYPE_SIMPLE, state.form.sessionType)
        assertEquals(0, compose.onAllNodesWithTag("new-session-worktree-name", useUnmergedTree = true).fetchSemanticsNodes().size)
        compose.onNodeWithText("工作树", useUnmergedTree = true).assertIsDisplayed()
    }

    /**
     * ★ The third thing the emulator showed (2026-12-04 11:30, the signed build v29.124): the form keeps its values in
     * the view model and they come back a hop after each keystroke; the field, bound to that lagging value, was reset
     * to the older one in between — "/data/github/missing-repo" came out as "/data/githu/missing-repob". The field
     * keeps what is typed, the form's echo of it changes nothing, and a change made elsewhere is taken.
     */
    @Test
    fun aFieldKeepsWhatIsTypedWhileTheFormCatchesUp() {
        var form by mutableStateOf(NewSessionForm(machineId = REF, agent = "claude", sessionType = SESSION_TYPE_WORKTREE))
        val directorySent = ArrayList<String>()
        val nameSent = ArrayList<String>()
        compose.mainClock.autoAdvance = true
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                view = androidx.compose.ui.platform.LocalView.current
                Box(Modifier.size(412.dp, 915.dp)) {
                    NewSessionPage(title = stringResource(R.string.new_session_title), onBack = {}) {
                        NewSessionContent(
                            state = mainState().copy(form = form, recentPaths = emptyList()),
                            onMachineSelected = {},
                            onDirectoryChange = { directorySent += it },
                            onSuggestionPicked = {},
                            onRecentPathPicked = {},
                            onSessionTypeChange = {},
                            onWorktreeNameChange = { nameSent += it },
                            onAgentSelected = {},
                            onModelSelected = {},
                            onEffortSelected = {},
                            onReasoningEffortSelected = {},
                            onPermissionModeSelected = {},
                            onYoloToggle = {},
                            onCollaborationModeSelected = {},
                            onCopilotAgentModeSelected = {},
                            onServiceTierSelected = {},
                            onCreate = {},
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
        val directory = compose.onNodeWithTag("new-session-directory-field-input", useUnmergedTree = true)
        val name = compose.onNodeWithTag("new-session-worktree-name-input", useUnmergedTree = true)
        fun shows(word: String) = SemanticsMatcher("EditableText = '$word'") { it.config[SemanticsProperties.EditableText].text == word }

        // Every key lands while the form has echoed none yet.
        val path = "/data/github/missing-repo"
        for (key in path) {
            directory.performTextInput(key.toString())
            name.performTextInput(key.toString())
        }
        directory.assert(shows(path))
        name.assert(shows(path))
        assertEquals(List(path.length) { path.take(it + 1) }, directorySent, "every key was passed on, in order")
        assertEquals(directorySent, nameSent)

        // The form's echoes arrive late, one by one: none of them is a change.
        for (echo in directorySent.take(12)) {
            form = form.copy(directory = echo, worktreeName = echo)
            compose.waitForIdle()
        }
        directory.assert(shows(path))
        name.assert(shows(path))
        form = form.copy(directory = directorySent.last(), worktreeName = nameSent.last())
        compose.waitForIdle()
        directory.assert(shows(path))
        name.assert(shows(path))

        // A path picked, a draft restored: taken — and taking it is not typing it.
        form = form.copy(directory = "/picked/from/the/browser", worktreeName = "feature-from-before")
        compose.waitForIdle()
        directory.assert(shows("/picked/from/the/browser"))
        name.assert(shows("feature-from-before"))
        assertFalse(directorySent.contains("/picked/from/the/browser"), "taking it is not typing it")
    }

    // ----------------------------------------------------------------- pages --

    private fun page(name: String, theme: SpecimenTheme, state: NewSessionUiState) {
        show(theme, state)
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun show(theme: SpecimenTheme, state: NewSessionUiState, calls: Calls = Calls(), animate: Boolean = false) {
        compose.mainClock.autoAdvance = animate
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                view = androidx.compose.ui.platform.LocalView.current
                Box(Modifier.size(412.dp, 915.dp)) {
                    NewSessionPage(title = stringResource(R.string.new_session_title), onBack = { calls.back++ }) {
                        NewSessionContent(
                            state = state,
                            onMachineSelected = { calls.machine = it },
                            onDirectoryChange = {},
                            onSuggestionPicked = {},
                            onRecentPathPicked = {},
                            onBrowseDirectory = { calls.browse++ },
                            onSessionTypeChange = { calls.type = it },
                            onWorktreeNameChange = { calls.worktreeName = it },
                            onAgentSelected = { calls.agent = it },
                            onRetryAgentAvailability = { calls.retry++ },
                            onModelSelected = { calls.model = it },
                            onEffortSelected = { calls.effort = it },
                            onReasoningEffortSelected = {},
                            onPermissionModeSelected = { calls.permission = it },
                            onYoloToggle = { calls.yolo = it },
                            onCollaborationModeSelected = {},
                            onCopilotAgentModeSelected = {},
                            onServiceTierSelected = {},
                            onCreate = { calls.create++ },
                            onCancel = { calls.cancel++ },
                        )
                    }
                }
            }
        }
        if (!animate) {
            compose.mainClock.advanceTimeByFrame()
            compose.mainClock.advanceTimeByFrame()
        }
        compose.waitForIdle()
    }

    /** The web reference's form: the Ref Mac, Claude, two recent paths. */
    private fun mainState(): NewSessionUiState {
        val form = NewSessionForm(machineId = REF, directory = "/data/github/hapi", agent = "claude")
        return NewSessionUiState(
            form = form,
            machines = listOf(MachineOptionUi(REF, "Ref Mac (darwin) · CLI 0.36.5")),
            machinesLoading = false,
            runnerSpawnError = null,
            suggestions = emptyList(),
            recentPaths = listOf("/data/github/hapi", "/data/github/notes"),
            directoryStatus = null,
            agents = listOf(OptionItem("claude", "Claude"), OptionItem("codex", "Codex"), OptionItem("cursor", "Cursor")),
            agentAvailabilityLoading = false,
            agentAvailabilityError = null,
            unavailableAgents = NewSessionUnavailability.ALL,
            modelOptions = NewSessionCatalogs.CLAUDE_MODELS,
            modelsLoading = false,
            modelsError = null,
            effortOptions = NewSessionCatalogs.CLAUDE_EFFORTS,
            reasoningEffortOptions = null,
            permission = PermissionUi.NativeSelect(PermissionModes.forFlavor("claude").map { OptionItem(it.wireId, it.label) }),
            grokAutoUnavailable = false,
            showCollaborationMode = false,
            collaborationModeOptions = emptyList(),
            showFastMode = false,
            showCopilotAgentMode = false,
            copilotAgentModeOptions = emptyList(),
            worktreeNameError = null,
            isSpawning = false,
            spawnError = null,
            canCreate = true,
            confirmCreateDirectory = false,
        )
    }

    /**
     * The web reference's page as the app draws it since batch 45 — with the Claude history strip under the
     * agents (web `ClaudeImportActions`), in the test's own language. The tests that measure the page against the
     * web's numbers show this one; the others show [mainState], which has no strip, and keep their own numbers.
     */
    private fun claudePageState(): NewSessionUiState = mainState().copy(
        localImport = LocalImportSectionUi(words = localImportStrings(ApplicationProvider.getApplicationContext(), LocalImportFlavor.Claude)),
    )

    private fun wordsOf(flavor: LocalImportFlavor) = localImportStrings(ApplicationProvider.getApplicationContext(), flavor)

    private fun codexState(): NewSessionUiState = mainState().copy(
        form = NewSessionForm(machineId = REF, directory = "/data/github/hapi", agent = "codex"),
        modelOptions = listOf(OptionItem("auto", "Default")),
        effortOptions = null,
        reasoningEffortOptions = NewSessionCatalogs.CODEX_REASONING_EFFORTS,
        permission = PermissionUi.NativeSelect(PermissionModes.forFlavor("codex").map { OptionItem(it.wireId, it.label) }),
        showCollaborationMode = true,
        collaborationModeOptions = listOf(OptionItem("default", "Default"), OptionItem("plan", "Plan")),
        codexImport = CodexImportSectionUi(),
    )

    private fun worktreeState(): NewSessionUiState = claudePageState().copy(
        form = NewSessionForm(machineId = REF, directory = "/data/github/missing-repo", agent = "claude", sessionType = SESSION_TYPE_WORKTREE),
        directoryStatus = DirectoryStatusUi("worktree 需要已存在的仓库目录。", isError = true),
    )

    private var view: android.view.View? = null

    /** No agent spoken of yet: what the page shows while the check runs. */
    private fun checkingState(): NewSessionUiState = mainState().copy(
        agents = emptyList(),
        unavailableAgents = emptyList(),
        form = NewSessionForm(machineId = REF),
        canCreate = false,
    )

    private class Calls {
        var back = 0
        var cancel = 0
        var create = 0
        var browse = 0
        var retry = 0
        var machine: String? = null
        var agent: String? = null
        var type: String? = null
        var model: String? = null
        var effort: String? = null
        var permission: String? = null
        var worktreeName: String? = null
        var yolo: Boolean? = null
    }

    // -------------------------------------------------------------- measuring --

    private fun tag(name: String) = compose.onNodeWithTag(name, useUnmergedTree = true)

    // Unmerged: a radio's row merges its texts into itself, and the texts are what is measured here.
    private fun text(word: String) = compose.onNodeWithText(word, useUnmergedTree = true)

    private fun select(index: Int) = compose.onAllNodesWithTag("new-session-select", useUnmergedTree = true)[index]

    private fun box(node: androidx.compose.ui.test.SemanticsNodeInteraction): DpRect = node.fetchSemanticsNode().rect()

    private fun box(word: String): DpRect = text(word).fetchSemanticsNode().rect()

    private fun assertRow(name: String, top: Float, height: Float, slack: Float = 0.8f) {
        val row = box(tag(name))
        assertClose(top.dp, row.top, "$name top", slack)
        assertClose(height.dp, row.height(), "$name height", slack)
        assertClose(412.dp, row.width(), "$name is the page wide")
    }

    private fun assertBox(rect: DpRect, left: Float, top: Float, width: Float, height: Float, what: String, slack: Float = 0.8f) {
        assertClose(left.dp, rect.left, "$what left", slack)
        assertClose(top.dp, rect.top, "$what top", slack)
        assertClose(width.dp, rect.right - rect.left, "$what width", slack)
        assertClose(height.dp, rect.bottom - rect.top, "$what height", slack)
    }

    private fun DpRect.height() = bottom - top

    private fun DpRect.width() = right - left

    /** Web measurements are half-pixel values and layout rounds, so: within a pixel. */
    private fun assertClose(expected: Dp, actual: Dp, what: String, slack: Float = 0.8f) {
        assertTrue(abs(expected.value - actual.value) <= slack, "$what: expected $expected, was $actual")
    }

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    private companion object {
        const val REF = "ref-machine"
    }
}

/** The ten creatable agents the reference machine does not have, in the catalog's order (Grok: invalid configuration). */
internal object NewSessionUnavailability {
    val ALL: List<UnavailableAgentUi> = listOf(
        "agy" to "Antigravity",
        "berry" to "Berry Agent",
        "dsh" to "DeepSeek Harness",
        "copilot" to "Copilot",
        "grok" to "Grok Build",
        "hermes" to "Hermes",
        "kimi" to "Kimi",
        "opencode" to "OpenCode",
        "pi" to "Pi",
        "zcode" to "ZCode",
    ).map { UnavailableAgentUi(it.first, it.second, invalidConfiguration = it.first == "grok") }
}
