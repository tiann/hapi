package app.hapi.companion.specimens

import android.content.Context
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.newsession.LocalImportSectionUi
import app.hapi.companion.feature.newsession.LocalImportLogic
import app.hapi.companion.feature.newsession.LocalImportUiState
import app.hapi.companion.feature.newsession.LocalSessionImportDialog
import app.hapi.companion.feature.newsession.MachineOptionUi
import app.hapi.companion.feature.newsession.NewSessionCatalogs
import app.hapi.companion.feature.newsession.NewSessionContent
import app.hapi.companion.feature.newsession.NewSessionForm
import app.hapi.companion.feature.newsession.NewSessionPage
import app.hapi.companion.feature.newsession.NewSessionUiState
import app.hapi.companion.feature.newsession.OpencodeUi
import app.hapi.companion.feature.newsession.OptionItem
import app.hapi.companion.feature.newsession.PermissionUi
import app.hapi.companion.feature.newsession.localImportStrings
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.wire.LocalSessionItem
import app.hapi.protocol.wire.LocalImportFlavor
import com.github.takahirom.roborazzi.captureRoboImage
import com.github.takahirom.roborazzi.captureScreenRoboImage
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
 * The history import of Claude, Cursor, OpenCode and DSH on the create page, as Android draws it next to the web
 * client's own shots (`_style-parity/web-ref-usage/<language>-<theme>/newsession-{opencode,dsh}.*` and
 * `import-dialog-*.png`, 2026-12-04): the strip under the agents on the OpenCode and DSH pages, and the one list
 * dialog — with Claude's amber warning and three rows, with DSH's no warning, and empty. The same 412×915 viewport,
 * with the web's measurements asserted. Fake data, no hub; see `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class LocalImportSpecimenTest {
    @get:Rule val compose = createComposeRule()
    private val context: Context = ApplicationProvider.getApplicationContext()
    private var view: android.view.View? = null

    @Test fun opencodeLight() = page("new-session-opencode", SpecimenTheme.Light, flavorState(LocalImportFlavor.Opencode))
    @Test fun dshLight() = page("new-session-dsh", SpecimenTheme.Light, flavorState(LocalImportFlavor.Dsh))
    @Test fun claudeChosenLight() = page("new-session-claude-chosen", SpecimenTheme.Light, claudeState().copy(
        localImport = LocalImportSectionUi(selectedTitle = "Refactor auth middleware", words = wordsOf(LocalImportFlavor.Claude)),
    ))
    @Test fun dialogClaudeLight() = dialog("import-dialog-claude", SpecimenTheme.Light, LocalImportFlavor.Claude, claudeDialog())
    @Test fun dialogClaudeDark() = dialog("import-dialog-claude", SpecimenTheme.Dark, LocalImportFlavor.Claude, claudeDialog())
    @Test fun dialogDshLight() = dialog("import-dialog-dsh", SpecimenTheme.Light, LocalImportFlavor.Dsh, dshDialog())
    @Test fun dialogEmptyLight() = dialog("import-dialog-empty", SpecimenTheme.Light, LocalImportFlavor.Claude, LocalImportUiState(open = true, machineId = REF))

    @Test
    @Config(qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
    fun dialogClaudeEnglishLight() = dialog("import-dialog-claude-en", SpecimenTheme.Light, LocalImportFlavor.Claude, claudeDialog())

    /**
     * The strip on the DSH and OpenCode pages (web `newsession-dsh` / `newsession-opencode`, Chinese, light): five
     * agents on two lines make the agents' row 101 tall (408 → 509); the strip under it is 57.5 — its title at 12
     * and 12 under the row's top, a 16px line in the medium weight; the description a 16.5px line under it; the
     * button 66×30, 1.3px under the title, ending 10px from the edge — and the model's label 12 under the strip:
     * 模型 at 578.5.
     */
    @Test
    fun theStripIsTheWebStrip() {
        showPage(SpecimenTheme.Light, flavorState(LocalImportFlavor.Dsh))
        val agents = box(tag("new-session-agent"))
        assertClose(408.dp, agents.top, "the agents' row top")
        assertClose(101.dp, agents.height(), "five agents on two lines: 101", slack = 1.5f)
        val strip = box(tag("new-session-import"))
        assertBox(strip, left = 0f, top = 509f, width = 412f, height = 57.5f, "the history strip")
        val title = box(text("导入 DSH 历史"))
        // Fonts differ (the test's is the narrower): where a text starts and how tall its line is, not how wide.
        assertBox(title, left = 12f, top = 521f, width = 96f, height = 16f, "the title", slack = 20f)
        assertClose(537.dp, box(text("可选：选择本机已有的 DeepSeek Harness 会话", substring = true)).top, "the description: 16 under the title")
        val choose = box(tag("new-session-choose-history"))
        assertBox(choose, left = 336f, top = 522.3f, width = 66f, height = 30f, "Choose history")
        assertClose(1.3.dp, choose.top - title.top, "the button's top is 1.3px under the title's", slack = 1.5f)
        assertClose(578.5.dp, box(text("模型")).top, "the model's label 12 under the strip", slack = 1.5f)
    }

    /** The strip with a history chosen (web: the session's title for the description, and 清除 before the button). */
    @Test
    fun aChosenHistoryIsOnTheStripWithClear() {
        showPage(SpecimenTheme.Light, claudeState().copy(
            localImport = LocalImportSectionUi(selectedTitle = "Refactor auth middleware", words = wordsOf(LocalImportFlavor.Claude)),
        ))
        val title = box(text("导入 Claude 历史"))
        assertClose(493.dp, title.top, "the title stands where it does on the web's page")
        assertTrue(compose.onAllNodesWithText("Refactor auth middleware", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty(), "the chosen session's title")
        val clear = box(text("清除"))
        val choose = box(tag("new-session-choose-history"))
        assertClose(8.dp, choose.left - clear.right, "Clear 8px before the button")
        assertClose(choose.midY(), clear.midY(), "on the button's middle", slack = 1.5f)
    }

    /**
     * The dialog with Claude's history (web `import-dialog-claude`, Chinese, light; the boxes are the dialog's
     * own — 573 tall): the header at the left — the title at 16 and 16, a 16px line; the description 6 under it,
     * two lines of 20 —; 12 under the header the amber warning (66 tall: three lines of 16 with 8 above and under
     * and its hairline); the count on the left of a 32px row with Clear all and Select all at its end, 8 apart;
     * the directory — 24 tall — and 8 under it the search, 36 tall; 12 under that the box of rows (8px corners, a
     * hairline), three rows of 71 with a hairline between; and Cancel and Import 12 under the box, 36 tall, 8
     * apart, the last ending 16 inside.
     *
     * The dialog is 388 wide, 12 from each edge, as the web's: `w-[calc(100vw-24px)]`, which `max-w-xl` does not
     * cap on a 412 phone. (The web's `max-w-sm` dialogs — the rename one, the confirmations — are 384, 14 from
     * each edge, and that is how every dialog of the app was drawn until 2026-12-05.)
     */
    @Test
    fun theDialogIsTheWebDialog() {
        showDialog(SpecimenTheme.Light, LocalImportFlavor.Claude, claudeDialog())
        val dialog = box(tag("hapi-dialog"))
        assertClose(12.dp, dialog.left, "the web's place: 12px from the screen's edge")
        assertClose(388.dp, dialog.width(), "the screen less 24")
        assertClose(573.dp, dialog.height(), "its height: 16 + 62 + 12 + 467 + 16")
        fun rel(node: SemanticsNode): DpRect = node.rect().let { DpRect(it.left - dialog.left, it.top - dialog.top, it.right - dialog.left, it.bottom - dialog.top) }
        fun rel(node: androidx.compose.ui.test.SemanticsNodeInteraction): DpRect = rel(node.fetchSemanticsNode())

        val title = rel(tag("local-import-title"))
        assertBox(title, left = 16f, top = 16f, width = 147f, height = 16f, "the title: a 16px line at 16 and 16 (its width is its words')", slack = 60f)
        assertClose(16.dp, box(text("导入 Claude sessions")).left - dialog.left, "the title reads from the left")
        assertBox(rel(tag("local-import-description")), left = 16f, top = 38f, width = 308f, height = 40f, "the description: 6 under the title, two lines, 48 kept for the close button")
        assertBox(rel(tag("local-import-warning")), left = 16f, top = 90f, width = 356f, height = 66f, "the amber warning")

        val count = box(text("已选择 1 个"))
        assertClose(16.dp, count.left - dialog.left, "the count reads from the left")
        assertClose(16.dp, count.height(), "a 12/16 line")
        val clearAll = rel(tag("local-import-clear-all"))
        val selectAll = rel(tag("local-import-select-all"))
        assertBox(clearAll, left = 204f, top = 168f, width = 80f, height = 32f, "Clear all: a small secondary button")
        assertBox(selectAll, left = 292f, top = 168f, width = 80f, height = 32f, "Select all")
        assertClose(8.dp, selectAll.left - clearAll.right, "8 apart")
        assertClose(372.dp, selectAll.right, "the last ends 16 inside")
        assertClose(clearAll.midY(), count.midY(), "the count is on the buttons' middle")

        assertBox(rel(tag("local-import-directory")), left = 16f, top = 212f, width = 356f, height = 24f, "the directory: a bare 24px select")
        assertClose(16.dp, box(text("全部目录")).left - dialog.left, "its text reads from the left")
        assertBox(rel(tag("local-import-search")), left = 16f, top = 244f, width = 356f, height = 36f, "the search: 8 under the directory")

        assertBox(rel(tag("local-import-list")), left = 16f, top = 292f, width = 356f, height = 217f, "the box of rows: 12 under the search")
        val rows = compose.onAllNodesWithTag("local-import-row", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(3, rows.size)
        assertBox(rel(rows[0]), left = 17f, top = 293f, width = 354f, height = 71f, "the first row: inside the box's hairline")
        assertClose(72.dp, rel(rows[1]).top - rel(rows[0]).top, "the second row: 72 under the first, the hairline included")
        assertClose(215.dp, rel(rows[2]).bottom - rel(rows[0]).top, "the last row ends a hairline short of the box's bottom: 71 + 1 + 71 + 1 + 71")
        assertBox(rel(compose.onAllNodesWithTag("local-import-checkbox", useUnmergedTree = true)[0]), left = 29f, top = 305f, width = 16f, height = 16f, "the checkbox: 12 in, 4 down")
        val first = box(text("Refactor auth middleware"))
        assertClose(57.dp, first.left - dialog.left, "the title: 12 after the checkbox")
        assertClose(301.dp, first.top - dialog.top, "8 under the row's top")
        assertClose(20.dp, first.height(), "14/20")
        val preview = box(text("Split JWT verification into a separate module and add tests.", substring = true))
        assertClose(323.dp, preview.top - dialog.top, "the last message: 2 under the title")
        assertClose(16.dp, preview.height(), "12/16")
        // Found by its tag: the date is the moment in the device's own zone (18:26 where the reference was shot, 10:26 on a UTC runner).
        val date = box(compose.onAllNodesWithTag("local-import-date", useUnmergedTree = true)[0])
        assertClose(341.dp, date.top - dialog.top, "the date: 2 under that")
        assertClose(15.dp, date.height(), "10/15")
        assertBox(rel(compose.onAllNodesWithTag("local-import-imported", useUnmergedTree = true)[0]), left = 238.6f, top = 373.9f, width = 42f, height = 18.3f, "the Imported pill: 8 after the title", slack = 20f)

        val cancel = rel(tag("local-import-cancel"))
        val confirm = rel(tag("local-import-confirm"))
        assertBox(cancel, left = 244f, top = 521f, width = 60f, height = 36f, "Cancel: 12 under the box")
        assertBox(confirm, left = 312f, top = 521f, width = 60f, height = 36f, "Import")
        assertClose(8.dp, confirm.left - cancel.right, "8 apart")
        assertClose(372.dp, confirm.right, "the last ends 16 inside")
        assertClose(16.dp, dialog.bottom - confirm.bottom, "and 16 above the bottom")
        val close = rel(tag("hapi-dialog-close"))
        assertBox(close, left = 344f, top = 12f, width = 32f, height = 32f, "the close button: 12 inside the edge")
    }

    /**
     * DSH's dialog has no warning and narrows to the form's directory (its sessions live there): the count row 12
     * under the header, and the box two rows tall (web `import-dialog-dsh`: 388 × 423, in the middle of the window).
     */
    @Test
    fun dshsDialogHasNoWarningAndTwoRows() {
        showDialog(SpecimenTheme.Light, LocalImportFlavor.Dsh, dshDialog())
        val dialog = box(tag("hapi-dialog"))
        assertEquals(0, compose.onAllNodesWithTag("local-import-warning", useUnmergedTree = true).fetchSemanticsNodes().size, "DSH has no warning")
        assertClose(423.dp, dialog.height(), "16 + 62 + 12 + 317 + 16")
        fun rel(node: SemanticsNode): DpRect = node.rect().let { DpRect(it.left - dialog.left, it.top - dialog.top, it.right - dialog.left, it.bottom - dialog.top) }
        fun rel(node: androidx.compose.ui.test.SemanticsNodeInteraction): DpRect = rel(node.fetchSemanticsNode())
        assertBox(rel(tag("local-import-select-all")), left = 292f, top = 90f, width = 80f, height = 32f, "the count row 12 under the header")
        // The page's directory field behind the dialog says the same: the dialog's is the last one.
        assertEquals("/data/github/hapi", compose.onAllNodesWithText("/data/github/hapi", useUnmergedTree = true).onLast().fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text].first().text, "the filter is the form's directory")
        assertBox(rel(tag("local-import-list")), left = 16f, top = 214f, width = 356f, height = 145f, "two rows and the hairline between")
        assertEquals(2, compose.onAllNodesWithTag("local-import-row", useUnmergedTree = true).fetchSemanticsNodes().size)
        assertEquals("已选择 0 个", text("已选择 0 个").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text].first().text)
    }

    /** Nothing to import: the box says so in one 20px line with 32 above and under, and the buttons follow (web `import-dialog-empty`: 388 × 362). */
    @Test
    fun theEmptyDialogSaysSo() {
        showDialog(SpecimenTheme.Light, LocalImportFlavor.Claude, LocalImportUiState(open = true, machineId = REF))
        val dialog = box(tag("hapi-dialog"))
        assertClose(362.dp, dialog.height(), "16 + 62 + 12 + 256 + 16")
        fun rel(node: SemanticsNode): DpRect = node.rect().let { DpRect(it.left - dialog.left, it.top - dialog.top, it.right - dialog.left, it.bottom - dialog.top) }
        fun rel(node: androidx.compose.ui.test.SemanticsNodeInteraction): DpRect = rel(node.fetchSemanticsNode())
        assertBox(rel(tag("local-import-list")), left = 16f, top = 212f, width = 356f, height = 86f, "the box: 32 + 20 + 32 and its hairline")
        assertEquals("没有找到可导入的 Claude session。", text("没有找到可导入的 Claude session。").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text].first().text)
        assertEquals(0, compose.onAllNodesWithTag("local-import-directory", useUnmergedTree = true).fetchSemanticsNodes().size, "no directory and no search without a list")
        assertBox(rel(tag("local-import-confirm")), left = 312f, top = 310f, width = 60f, height = 36f, "Import: 12 under the box")
        assertEquals(0, compose.onAllNodesWithTag("local-import-select-all", useUnmergedTree = true).fetchSemanticsNodes().count { !it.config.contains(SemanticsProperties.Disabled) }, "Select all takes no press with nothing to select")
    }

    // ------------------------------------------------------------------ the data --

    /** The web reference's three local sessions (`import-dialog-shoot.cjs`). */
    private fun session(id: String, title: String, last: String?, cwd: String, modifiedAt: Long, hapi: String? = null, state: String? = null) = LocalSessionItem(
        id = id, title = title, lastUserMessage = last, cwd = cwd, file = "/tmp/$id.jsonl", modifiedAt = modifiedAt, messageCount = 18,
        hapiSessionId = hapi, importState = state,
    )

    private val sessions = listOf(
        session("sess-1", "Refactor auth middleware", "Split JWT verification into a separate module and add tests.", "/data/github/hapi", 1_796_380_000_000L),
        session("sess-2", "Fix SSE reconnect timeout", "Check idleTimeout on Bun.serve and compare with client heartbeat.", "/data/github/hapi", 1_796_370_000_000L, hapi = "hapi-existing-2", state = "complete"),
        session("sess-3", "Notes sync cleanup", null, "/data/github/notes", 1_796_360_000_000L, hapi = "hapi-existing-3", state = "diverged"),
    )

    private fun claudeDialog() = LocalImportUiState(
        open = true,
        sessions = sessions,
        machineId = REF,
        dialogSelection = setOf("sess-1"),
        directory = LocalImportLogic.ALL_DIRECTORIES,
    )

    private fun dshDialog() = LocalImportUiState(
        open = true,
        sessions = sessions.take(2),
        machineId = REF,
        directory = "/data/github/hapi",
    )

    private fun wordsOf(flavor: LocalImportFlavor) = localImportStrings(context, flavor)

    /** The web reference's form: the Ref Mac, two recent paths — and the five agents its OpenCode and DSH pages list. */
    private fun claudeState(): NewSessionUiState = NewSessionUiState(
        form = NewSessionForm(machineId = REF, directory = "/data/github/hapi", agent = "claude"),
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
        localImport = LocalImportSectionUi(words = wordsOf(LocalImportFlavor.Claude)),
    )

    /**
     * The OpenCode or DSH page of the web reference (`newsession-shoot.cjs`: Claude, Codex, Cursor, DSH and OpenCode
     * installed; the model catalogs are not stubbed, so the model row shows its "could not load" state).
     */
    private fun flavorState(flavor: LocalImportFlavor): NewSessionUiState {
        val base = claudeState().copy(
            form = NewSessionForm(machineId = REF, directory = "/data/github/hapi", agent = flavor.route, permissionMode = "yolo"),
            agents = listOf("claude", "codex", "dsh", "cursor", "opencode").map { OptionItem(it, agentLabel(it)) },
            effortOptions = null,
            permission = PermissionUi.NativeSelect(PermissionModes.forFlavor(flavor.route).map { OptionItem(it.wireId, it.label) }),
            localImport = LocalImportSectionUi(words = wordsOf(flavor)),
        )
        return when (flavor) {
            LocalImportFlavor.Dsh -> base.copy(
                modelOptions = listOf(OptionItem("auto", "Default")),
                modelsError = "加载模型失败: HTTP 503 Service Unavailable: " +
                    "{\"success\":false,\"error\":\"RPC handler not registered: ref-machine:listDshModelsForMachine\",\"code\":\"rpc_target_missing\"}",
            )
            LocalImportFlavor.Opencode -> base.copy(
                modelOptions = null,
                opencode = OpencodeUi.Error("HTTP 500 Internal Server Error: " +
                    "{\"success\":false,\"error\":\"RPC handler not registered: ref-machine:listOpencodeModelsForCwd\"}"),
            )
            else -> base
        }
    }

    private fun agentLabel(agent: String) = when (agent) {
        "dsh" -> "DeepSeek Harness"
        "opencode" -> "OpenCode"
        "codex" -> "Codex"
        "cursor" -> "Cursor"
        else -> "Claude"
    }

    // ------------------------------------------------------------------ showing --

    private fun page(name: String, theme: SpecimenTheme, state: NewSessionUiState) {
        showPage(theme, state)
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    /** The dialog is its own window: the whole screen is what is shot, as the web's shot has the page under it. */
    private fun dialog(name: String, theme: SpecimenTheme, flavor: LocalImportFlavor, dialog: LocalImportUiState) {
        showDialog(theme, flavor, dialog)
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun showPage(theme: SpecimenTheme, state: NewSessionUiState) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                view = LocalView.current
                Box(Modifier.size(412.dp, 915.dp)) {
                    NewSessionPage(title = stringResource(R.string.new_session_title), onBack = {}) {
                        NewSessionContent(
                            state = state,
                            onMachineSelected = {},
                            onDirectoryChange = {},
                            onSuggestionPicked = {},
                            onRecentPathPicked = {},
                            onSessionTypeChange = {},
                            onWorktreeNameChange = {},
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
    }

    /** The page as the web's shot has it under the dialog, and the dialog over it. */
    private fun showDialog(theme: SpecimenTheme, flavor: LocalImportFlavor, dialog: LocalImportUiState) {
        val words = wordsOf(flavor)
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                view = LocalView.current
                Box(Modifier.size(412.dp, 915.dp)) {
                    NewSessionPage(title = stringResource(R.string.new_session_title), onBack = {}) {
                        NewSessionContent(
                            state = claudeState(),
                            onMachineSelected = {},
                            onDirectoryChange = {},
                            onSuggestionPicked = {},
                            onRecentPathPicked = {},
                            onSessionTypeChange = {},
                            onWorktreeNameChange = {},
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
                    LocalSessionImportDialog(
                        dialog = dialog,
                        words = words,
                        onDismiss = {},
                        onToggle = {},
                        onSelectAll = {},
                        onClearSelection = {},
                        onDirectoryChange = {},
                        onQueryChange = {},
                        onConfirm = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    // -------------------------------------------------------------- measuring --

    private fun tag(name: String) = compose.onNodeWithTag(name, useUnmergedTree = true)

    private fun text(word: String, substring: Boolean = false) =
        if (substring) compose.onAllNodesWithText(word, substring = true, useUnmergedTree = true).onFirst()
        else compose.onNodeWithText(word, useUnmergedTree = true)

    private fun box(node: androidx.compose.ui.test.SemanticsNodeInteraction): DpRect = node.fetchSemanticsNode().rect()

    private fun box(word: String, substring: Boolean = false): DpRect = text(word, substring).fetchSemanticsNode().rect()

    private fun assertBox(rect: DpRect, left: Float, top: Float, width: Float, height: Float, what: String, slack: Float = 0.8f) {
        assertClose(left.dp, rect.left, "$what left", slack)
        assertClose(top.dp, rect.top, "$what top", slack)
        assertClose(width.dp, rect.width(), "$what width", slack)
        assertClose(height.dp, rect.height(), "$what height", slack)
    }

    private fun assertClose(expected: Dp, actual: Dp, what: String, slack: Float = 0.8f) {
        assertTrue(abs(expected.value - actual.value) <= slack, "$what: expected $expected, was $actual")
    }

    private fun DpRect.height() = bottom - top

    private fun DpRect.width() = right - left

    private fun DpRect.midY() = (top + bottom) / 2

    private fun SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    private companion object {
        const val REF = "ref-machine"
    }
}
