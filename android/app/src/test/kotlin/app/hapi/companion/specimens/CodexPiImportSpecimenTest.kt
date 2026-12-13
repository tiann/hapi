package app.hapi.companion.specimens

import android.view.View
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.newsession.CodexImportLogic
import app.hapi.companion.feature.newsession.CodexImportUiState
import app.hapi.companion.feature.newsession.CodexSessionSyncDialog
import app.hapi.companion.feature.newsession.PiImportLogic
import app.hapi.companion.feature.newsession.PiImportUiState
import app.hapi.companion.feature.newsession.PiSessionImportDialog
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.CodexLocalSessionSummary
import app.hapi.protocol.wire.PiLocalSessionSummary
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
 * Pi's and Codex's history-import dialogs on the create page, as Android draws them next to the web client's own
 * shots (`_style-parity/web-ref-usage/zh-CN-light/import-dialog-pi*.png` and `codex-dialog-codex*.png`,
 * 2026-12-05, `webref/codex-pi-shoot.cjs`): Pi's is the shared import dialog in Pi's words; Codex's is its own —
 * the restart button in its header, labelled controls 32 tall, pills on the rows, Import as a secondary button.
 * The same 412×915 viewport, with the web's measurements asserted. Fake data, no hub; see `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class CodexPiImportSpecimenTest {
    @get:Rule val compose = createComposeRule()
    private var view: android.view.View? = null

    @Test fun piLight() = show("import-dialog-pi", SpecimenTheme.Light) { PiSessionImportDialog(piDialog(), {}, {}, {}, {}, {}, {}, {}) }
    @Test fun piDark() = show("import-dialog-pi", SpecimenTheme.Dark) { PiSessionImportDialog(piDialog(), {}, {}, {}, {}, {}, {}, {}) }
    @Test fun codexLight() = show("codex-import-dialog", SpecimenTheme.Light) { CodexSessionSyncDialog(codexDialog(), {}, {}, {}, {}, {}, {}, {}, {}, {}) }
    @Test fun codexDark() = show("codex-import-dialog", SpecimenTheme.Dark) { CodexSessionSyncDialog(codexDialog(), {}, {}, {}, {}, {}, {}, {}, {}, {}) }
    @Test fun codexEmptyLight() = show("codex-import-dialog-empty", SpecimenTheme.Light) { CodexSessionSyncDialog(CodexImportUiState(open = true), {}, {}, {}, {}, {}, {}, {}, {}, {}) }

    /**
     * Pi's dialog, every directory, the first row ticked (web `import-dialog-pi-all`, Chinese, light; the boxes are
     * the dialog's own — 388 × 573): the header at the left; 12 under it the amber warning (66 tall); the count
     * row with Clear all and Select all; the bare directory and the search; the box of three 71px rows; Cancel and
     * Import. Pi's own two: the third row's red "Needs attention" 8 after its Imported pill, and the message count
     * after the date where one came (the third history brought none, so its date stands alone).
     */
    @Test
    fun pisDialogIsTheSharedOneInItsWords() {
        show(SpecimenTheme.Light) { PiSessionImportDialog(piDialog(), {}, {}, {}, {}, {}, {}, {}) }
        val dialog = box(tag("hapi-dialog"))
        assertDialog(dialog, 388f, 573f)
        fun rel(node: SemanticsNode): DpRect = node.rect().let { DpRect(it.left - dialog.left, it.top - dialog.top, it.right - dialog.left, it.bottom - dialog.top) }
        fun rel(node: SemanticsNodeInteraction): DpRect = rel(node.fetchSemanticsNode())
        fun line(node: SemanticsNodeInteraction): DpRect = rel(node).let { DpRect(it.left, it.top, it.left + 16.dp, it.bottom) }
        assertBox(line(tag("local-import-title")), left = 16f, top = 16f, width = 16f, height = 16f, "the title: a 16px line at 16 and 16")
        val description = rel(tag("local-import-description"))
        assertBox(description, left = 16f, top = 38f, width = description.width().value, height = 40f, "the description: 6 under the title, two lines")
        assertTrue(description.right <= 324.8.dp && description.right >= 296.dp, "and it stops 48 short of the dialog's edge, where the close button stands: its far edge at ${description.right}, 324 at most")
        assertBox(rel(tag("local-import-warning")), left = 16f, top = 90f, width = 356f, height = 66f, "the amber warning: three lines of 16 with 8 above and under")
        val count = box(text("已选择 1 个"))
        assertClose(16.dp, count.left - dialog.left, "the count reads from the left")
        assertClose(176.dp, count.top - dialog.top, "the count: the middle line of the 32px row at 168")
        assertBox(rel(tag("local-import-clear-all")), left = 204f, top = 168f, width = 80f, height = 32f, "Clear all")
        assertBox(rel(tag("local-import-select-all")), left = 292f, top = 168f, width = 80f, height = 32f, "Select all")
        assertBox(rel(tag("local-import-directory")), left = 16f, top = 212f, width = 356f, height = 24f, "the directory: a bare 24px select")
        assertBox(rel(tag("local-import-search")), left = 16f, top = 244f, width = 356f, height = 36f, "the search")
        assertBox(rel(tag("local-import-list")), left = 16f, top = 292f, width = 356f, height = 217f, "the box of rows")
        val rows = compose.onAllNodesWithTag("local-import-row", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(3, rows.size)
        assertBox(rel(rows[2]), left = 17f, top = 437f, width = 354f, height = 71f, "the third row: 17 + 71 + 1 + 71 + 1 under the box's top")
        // The third history: imported, and diverged since.
        val pills = compose.onAllNodesWithTag("local-import-imported", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(2, pills.size, "Imported on the second and the third row")
        val attention = rel(tag("local-import-needs-attention"))
        // Both are as wide as their words in this font: the gap between them is the web's.
        assertClose(8.dp, attention.left - rel(pills[1]).right, "Needs attention: 8 after the Imported pill")
        assertClose(448.dp, attention.top, "its line 3 under the title's")
        assertClose(14.dp, attention.height(), "a 10px line in the medium row")
        val dates = compose.onAllNodesWithTag("local-import-date", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(3, dates.size)
        assertClose(413.dp, rel(dates[1]).top, "the second row's date: 2 under its last message")
        assertClose(485.dp, rel(dates[2]).top, "the third row's date: 2 under its cwd")
        // The moment in the device's own zone, as the dialog writes it (15:40 where the reference was shot, 07:40 on a UTC runner).
        val clock = java.text.SimpleDateFormat(android.text.format.DateFormat.getBestDateTimePattern(java.util.Locale.CHINA, "yMdHms"), java.util.Locale.CHINA)
        assertEquals(clock.format(java.util.Date(1796370000000L)) + " · 7 条消息", words(dates[1]), "the message count after the date")
        assertEquals(clock.format(java.util.Date(1796360000000L)), words(dates[2]), "and none where the scanner counted none")
        assertBox(rel(tag("local-import-cancel")), left = 244f, top = 521f, width = 60f, height = 36f, "Cancel")
        assertBox(rel(tag("local-import-confirm")), left = 312f, top = 521f, width = 60f, height = 36f, "Import: filled, as the shared dialog's is")
        assertClose(372.dp, rel(tag("local-import-confirm")).right, "the last ends 16 inside")
    }

    /**
     * Codex's dialog, every work directory, the first row ticked (web `codex-dialog-codex-all`, Chinese, light; the
     * boxes are the dialog's own — 388 × 619): the title at 16 and 16 with the description 14 under it in a column
     * 170 wide, and the 32px "Restart Codex client" at the right of the title's line, 40 kept for the close button;
     * 16 under the header the count row (the two small buttons at its end); the work directory's name 4 over its
     * 32px select, and 12 under that the search's name 4 over its 32px box; 12 under that the box of rows — three
     * rows of 92 with a hairline between —: the checkbox 4 down at 13, the title line at 20 with its pills after it
     * in the web's order (Original, Fork, Imported), the last message 2 under, then the working directory and the
     * time 2 apart; and 16 under the box Cancel and Import — Import secondary here — 36 tall.
     */
    @Test
    fun codexsDialogIsTheWebDialog() {
        show(SpecimenTheme.Light) {
            // A dialog is its own window: its pixels are read from its own view.
            view = LocalView.current
            CodexSessionSyncDialog(codexDialog(), {}, {}, {}, {}, {}, {}, {}, {}, {})
        }
        val dialog = box(tag("hapi-dialog"))
        assertDialog(dialog, 388f, 619f, slack = 1.5f)
        fun rel(node: SemanticsNode): DpRect = node.rect().let { DpRect(it.left - dialog.left, it.top - dialog.top, it.right - dialog.left, it.bottom - dialog.top) }
        fun rel(node: SemanticsNodeInteraction): DpRect = rel(node.fetchSemanticsNode())
        fun leftTopHeight(node: SemanticsNodeInteraction): DpRect = rel(node).let { DpRect(it.left, it.top, it.left + 16.dp, it.bottom) }
        assertBox(leftTopHeight(tag("codex-import-title")), left = 16f, top = 16f, width = 16f, height = 16f, "the title: a 16px line at 16 and 16")
        assertBox(rel(tag("codex-import-description")), left = 16f, top = 46f, width = 170f, height = 40f, "the description: 14 under the title, in the column the restart button leaves (170)", slack = 2.5f)
        assertBox(rel(tag("codex-import-restart")), left = 198f, top = 16f, width = 134f, height = 32f, "the restart button: 32 tall on the title's line, 40 kept for the close button (its width is its words')", slack = 2.5f)
        val count = box(text("已选择 1 个会话"))
        assertClose(16.dp, count.left - dialog.left, "the count reads from the left")
        assertClose(110.dp, count.top - dialog.top, "the count: the middle line of the 32px row at 102")
        assertBox(rel(tag("codex-import-clear-all")), left = 246f, top = 102f, width = 66f, height = 32f, "Clear all")
        assertBox(rel(tag("codex-import-select-all")), left = 320f, top = 102f, width = 52f, height = 32f, "Select all")
        fun line(word: String, index: Int = 0): DpRect = leftTopHeight(compose.onAllNodesWithText(word, useUnmergedTree = true)[index])
        assertBox(line("工作目录"), left = 16f, top = 146f, width = 16f, height = 16f, "the work directory's name: 12 under the count row")
        assertBox(rel(tag("codex-import-workdir")), left = 16f, top = 166f, width = 356f, height = 32f, "its select: 4 under the name, 32 tall")
        assertBox(line("搜索"), left = 16f, top = 210f, width = 16f, height = 16f, "the search's name: 12 under the select")
        assertBox(rel(tag("codex-import-search")), left = 16f, top = 230f, width = 356f, height = 32f, "the search: 4 under its name")
        assertBox(rel(tag("codex-import-list")), left = 16f, top = 274f, width = 356f, height = 277f, "the box of rows: 12 under the search (each row a third of a pixel taller: its 11px lines round up)", slack = 1.5f)
        val rows = compose.onAllNodesWithTag("codex-import-row", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(3, rows.size)
        assertBox(rel(rows[0]), left = 17f, top = 275f, width = 354f, height = 92f, "the first row: inside the box's hairline, 92 tall")
        assertBox(rel(rows[2]), left = 17f, top = 459f, width = 354f, height = 91f, "the third: 92 + 1 and 92 + 1 under the first, a hairline short of the box's bottom")
        assertBox(rel(compose.onAllNodesWithTag("local-import-checkbox", useUnmergedTree = true)[0]), left = 29f, top = 287f, width = 16f, height = 16f, "the checkbox: 4 down")
        assertBox(leftTopHeight(tag("codex-import-row-title-0")), left = 57f, top = 283f, width = 16f, height = 20f, "the title line: 12 after the checkbox")
        // A pill is read by its words — the paragraph's own box — grown by the pill's 8px at the sides and 2 above and under.
        // Where the first one begins depends on how wide the title's words are in this font; the last ones end at the row's
        // edge, as on the web.
        fun pill(word: String, index: Int = 0): DpRect = rel(compose.onAllNodesWithText(word, useUnmergedTree = true)[index])
            .let { DpRect(it.left - 8.dp, it.top - 2.dp, it.right + 8.dp, it.bottom + 2.dp) }
        val first = pill("原会话", 0)
        assertClose(284.dp, first.top, "the first row's Original pill: 19 tall, 1 down the title's line", slack = 1.5f)
        assertClose(19.dp, first.height(), "19 tall")
        assertClose(8.dp, first.left - rel(tag("codex-import-row-title-0")).right, "8 after the title")
        assertBox(leftTopHeight(tag("codex-import-row-preview-0")), left = 57f, top = 305f, width = 16f, height = 16f, "the last message: 2 under the title")
        assertBox(leftTopHeight(tag("codex-import-row-cwd-0")), left = 105f, top = 323f, width = 16f, height = 16f, "the path: 4 after its 44px name, 2 under the message")
        assertBox(leftTopHeight(tag("codex-import-row-time-0")), left = 57f, top = 342f, width = 16f, height = 16.5f, "the time: 2 under that")
        // The pills stand after their row's title, in the web's order: Original, Fork, Imported on the second row.
        val original = pill("原会话", 1)
        val fork = pill("fork会话")
        val imported = pill("已导入")
        assertBox(imported, left = 313f, top = 376f, width = 46f, height = 19f, "the second row's Imported pill: the last, ending at the row's edge")
        assertTrue(original.left < fork.left && fork.left < imported.left, "Original, then Fork, then Imported (${original.left}, ${fork.left}, ${imported.left})")
        assertClose(8.dp, fork.left - (original.left + original.width()), "8 apart")
        assertEquals(3, compose.onAllNodesWithText("原会话", useUnmergedTree = true).fetchSemanticsNodes().size, "every history is an original here, as on the web")
        assertBox(rel(tag("codex-import-cancel")), left = 244f, top = 567f, width = 60f, height = 36f, "Cancel: 16 under the box", slack = 1.5f)
        assertBox(rel(tag("codex-import-confirm")), left = 312f, top = 567f, width = 60f, height = 36f, "Import", slack = 1.5f)
        assertClose(16.dp, dialog.bottom - rel(tag("codex-import-confirm")).bottom, "16 above the bottom")
        // `variant="secondary"`: the secondary ground, where the shared dialog's Import is the filled one.
        // That Import is the secondary button here is read on the emulator, from the walk's shots: a plain test run captures
        // nothing, and a dialog's view does not draw into a canvas.
    }

    /** With nothing listed there is no select and no search, and the box says so in one 20px line with 32 above and under. */
    @Test
    fun theEmptyCodexDialogHasNoControls() {
        show(SpecimenTheme.Light) { CodexSessionSyncDialog(CodexImportUiState(open = true), {}, {}, {}, {}, {}, {}, {}, {}, {}) }
        val dialog = box(tag("hapi-dialog"))
        fun rel(node: SemanticsNodeInteraction): DpRect = node.fetchSemanticsNode().rect().let { DpRect(it.left - dialog.left, it.top - dialog.top, it.right - dialog.left, it.bottom - dialog.top) }
        assertEquals(0, compose.onAllNodes(hasTestTag("codex-import-workdir") or hasTestTag("codex-import-search"), useUnmergedTree = true).fetchSemanticsNodes().size, "no select and no search without a list")
        assertEquals("未找到本地 Codex 会话", words(tag("codex-import-empty")))
        assertClose(86.dp, rel(tag("codex-import-list")).height(), "the box: 32 + 20 + 32 and its hairline")
        assertEquals(0, compose.onAllNodesWithTag("codex-import-row", useUnmergedTree = true).fetchSemanticsNodes().size)
        // Both stay drawn — at half strength, since nothing can be cleared or chosen.
        assertTrue(tag("codex-import-clear-all").fetchSemanticsNode().config.contains(androidx.compose.ui.semantics.SemanticsProperties.Disabled), "Clear all takes no press")
        assertTrue(tag("codex-import-confirm").fetchSemanticsNode().config.contains(androidx.compose.ui.semantics.SemanticsProperties.Disabled), "Import takes no press")
    }

    /** A long press opens the archive menu over the row's top right corner; Cancel closes it. */
    @Test
    fun aLongPressOpensTheArchiveMenuOverTheRowsCorner() {
        var opened = ""
        var archived = ""
        val state = codexDialog()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                view = LocalView.current
                Box(Modifier.size(412.dp, 915.dp)) {
                    CodexSessionSyncDialog(
                        state = state,
                        onDismiss = {}, onToggleSession = {}, onSelectAll = {}, onClearSelection = {}, onWorkdirFilterChange = {}, onSearchQueryChange = {},
                        onConfirm = {},
                        onArchive = { archived = it },
                        onRestart = { opened = "restart" },
                    )
                }
            }
        }
        compose.waitForIdle()
        val row = compose.onAllNodesWithTag("codex-import-row", useUnmergedTree = true)[1]
        row.performTouchInput { longClick() }
        compose.waitForIdle()
        val menu = box(tag("codex-import-archive-menu"))
        val rowBox = box(row)
        assertClose(12.dp, rowBox.right - menu.right, "the menu's right edge 12 inside the row's")
        assertClose(12.dp, menu.top - rowBox.top, "its top 12 under the row's")
        assertEquals("", opened, "a long press is not the restart button")
        compose.onAllNodesWithText("在 Codex 侧归档", useUnmergedTree = true)[0].performClick()
        compose.waitForIdle()
        assertEquals("codex-2", archived, "Archive runs the parent action")
        assertEquals(0, compose.onAllNodesWithTag("codex-import-archive-menu", useUnmergedTree = true).fetchSemanticsNodes().size, "and closes the menu")
    }

    // ------------------------------------------------------------------ the data --

    /** The web reference's three histories (`webref/codex-pi-shoot.cjs`): every directory, the first ticked. */
    private fun piDialog(): PiImportUiState {
        val sessions = listOf(
            PiLocalSessionSummary(id = "pi-1", title = "Refactor auth middleware", lastUserMessage = "Split JWT verification into a separate module and add tests.", cwd = "/data/github/hapi", file = "/tmp/pi-1.jsonl", modifiedAt = 1796380000000L, messageCount = 18),
            PiLocalSessionSummary(id = "pi-2", title = "Fix SSE reconnect timeout", lastUserMessage = "Check idleTimeout on Bun.serve and compare with client heartbeat.", cwd = "/data/github/hapi", file = "/tmp/pi-2.jsonl", modifiedAt = 1796370000000L, messageCount = 7, hapiSessionId = "hapi-existing-2", importState = "complete"),
            PiLocalSessionSummary(id = "pi-3", title = "Notes sync cleanup", lastUserMessage = null, cwd = "/data/github/notes", file = "/tmp/pi-3.jsonl", modifiedAt = 1796360000000L, hapiSessionId = "hapi-existing-3", importState = "diverged"),
        )
        return PiImportUiState(open = true, sessions = sessions, dialogSelection = setOf("pi-1"), directoryFilter = PiImportLogic.ALL_DIRECTORIES)
    }

    private fun codexDialog(): CodexImportUiState {
        val sessions = listOf(
            CodexLocalSessionSummary(id = "codex-1", title = "Refactor auth middleware", lastUserMessage = "Split JWT verification into a separate module and add tests.", cwd = "/data/github/hapi", file = "/tmp/codex-1.jsonl", modifiedAt = 1796380000000L, originator = "codex_cli_rs", cliVersion = "0.42.0", source = "cli", threadSource = "user", forkedFromId = null),
            CodexLocalSessionSummary(id = "codex-2", title = "Fix SSE reconnect timeout", lastUserMessage = "Check idleTimeout on Bun.serve and compare with client heartbeat.", cwd = "/data/github/hapi", file = "/tmp/codex-2.jsonl", modifiedAt = 1796370000000L, originator = "codex_cli_rs", cliVersion = "0.42.0", source = "cli", threadSource = "user", forkedFromId = "codex-1"),
            CodexLocalSessionSummary(id = "codex-3", title = "Notes sync cleanup", lastUserMessage = null, cwd = "/data/github/notes", file = "/tmp/codex-3.jsonl", modifiedAt = 1796360000000L, originator = "Codex Desktop", cliVersion = null, source = "vscode", threadSource = "user", forkedFromId = null),
        )
        return CodexImportUiState(
            open = true,
            sessions = sessions,
            dialogSelection = setOf("codex-1"),
            workdirFilter = CodexImportLogic.ALL_WORKDIR_FILTER,
            importedMarkers = mapOf("codex-2" to 1796370000000L),
        )
    }

    // ------------------------------------------------------------------ showing --

    /** Measured only: nothing is written. */
    private fun show(theme: SpecimenTheme, content: @Composable () -> Unit) = show(null, theme, content)

    private fun show(name: String?, theme: SpecimenTheme, content: @Composable () -> Unit) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                view = LocalView.current
                Surface(color = MaterialTheme.colorScheme.background) { Box(Modifier.size(412.dp, 915.dp)) }
                content()
            }
        }
        compose.waitForIdle()
        if (name != null) captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    // -------------------------------------------------------------- measuring --

    private fun tag(name: String) = compose.onNodeWithTag(name, useUnmergedTree = true)

    private fun text(word: String, substring: Boolean = false): SemanticsNodeInteraction =
        if (substring) compose.onAllNodesWithText(word, substring = true, useUnmergedTree = true).onFirst()
        else compose.onNodeWithText(word, useUnmergedTree = true)

    private fun words(node: SemanticsNodeInteraction): String = words(node.fetchSemanticsNode())

    private fun words(node: SemanticsNode): String =
        node.config[androidx.compose.ui.semantics.SemanticsProperties.Text].joinToString("") { it.text }

    private fun box(node: SemanticsNodeInteraction): DpRect = node.fetchSemanticsNode().rect()

    /** A dialog is its own window, laid out from its top edge: where it stands on the screen is not what its nodes say. */
    private fun assertDialog(dialog: DpRect, width: Float, height: Float, slack: Float = 0.8f) {
        assertClose(12.dp, dialog.left, "the dialog: 12px from the screen's edge")
        assertClose(width.dp, dialog.width(), "its width")
        assertClose(height.dp, dialog.height(), "its height", slack)
    }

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

    private fun SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    private fun assertNotNull(v: View?): View = requireNotNull(v)
}
