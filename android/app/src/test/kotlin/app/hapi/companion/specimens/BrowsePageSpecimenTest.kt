package app.hapi.companion.specimens

import android.view.View
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.directorybrowser.DirectoryBrowserPage
import app.hapi.companion.feature.directorybrowser.RemoteDirectoryBreadcrumb
import app.hapi.companion.feature.directorybrowser.RemoteDirectoryBrowserState
import app.hapi.companion.feature.directorybrowser.RemoteDirectoryPath
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineDirectoryEntry
import app.hapi.protocol.wire.MachineMetadata
import com.github.takahirom.roborazzi.captureScreenRoboImage
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The directory browser page — the web's `/browse` — as Android draws it next to the web client's own shots
 * (`_style-parity/web-ref-usage/zh-CN-light/browse*.png`, 2026-12-05, `webref/browse-shoot.cjs`): the root of the
 * first machine's first root, a folder under it, hidden folders shown, an empty folder, the other machine, a machine
 * without roots, and no machine. The same 412×915 viewport, with the web's measurements asserted. Fake data, no hub.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class BrowsePageSpecimenTest {
    @get:Rule val compose = createComposeRule()
    private val context: android.content.Context = ApplicationProvider.getApplicationContext()
    private var view: View? = null

    @Test fun rootLight() = page("browse", SpecimenTheme.Light, MACHINES, at = "/data/github/hapi")
    @Test fun rootDark() = page("browse", SpecimenTheme.Dark, MACHINES, at = "/data/github/hapi")
    @Test fun subLight() = page("browse-sub", SpecimenTheme.Light, MACHINES, at = "/data/github/hapi/web")
    @Test fun hiddenLight() = page("browse-hidden", SpecimenTheme.Light, MACHINES, at = "/data/github/hapi", hidden = true)
    @Test fun emptyLight() = page("browse-empty", SpecimenTheme.Light, MACHINES, at = "/data/github/notes/daily")
    @Test fun otherMachineLight() = page("browse-machine", SpecimenTheme.Light, MACHINES, machineId = "laptop", at = "/Users/dev/proj")
    @Test fun noRootsLight() = page("browse-noroot", SpecimenTheme.Light, MACHINES, machineId = "box")
    @Test fun noMachinesLight() = page("browse-nomachines", SpecimenTheme.Light, emptyList())

    /**
     * The first machine's first root (web `browse`, Chinese, light): the header 57 tall with the title at 52 and 16; the
     * bar 101 tall from 57 — the machine's select at [36,68] 20 tall, the root's at [12,103] 16, the way back at 129
     * (the chevron's 20px button at 12, the first crumb at 36, "显示隐藏项" ending 4 before the refresh, the refresh
     * an 18px square at the end) —; the rows 36 tall from 162, 8 in from the sides; and the footer 49 tall from 866
     * with the path at 883 and the button 32 tall ending 12 inside. The git pill stands at the row's end; the
     * button's ground is the button colour, the pill's orange at a tenth.
     */
    @Test
    fun theRootIsTheWebPage() {
        show(SpecimenTheme.Light, MACHINES, at = "/data/github/hapi")
        val title = box(text("浏览"))
        assertEquals("浏览", words(text("浏览")))
        assertBox(box(tag("browse-header")), left = 0f, top = 0f, width = 412f, height = 57f, "the header: 56 and its hairline")
        assertBox(title, left = 52f, top = 16f, width = title.width().value, height = 24f, "the title: 8 after the 32px back button, a 16/24 line")
        assertBox(box(tag("browse-bar")), left = 0f, top = 57f, width = 412f, height = 101f, "the bar: 8 + 24 + 8 + 24 + 8 + 20 + 8 + its hairline")
        assertBox(box(tag("browse-machine")), left = 36f, top = 68f, width = 364f, height = 20f, "the machine's select: 8 after the 16px glyph, 40 kept at the end for the chevron")
        assertEquals("Ref Mac — /data/github/hapi (+1)", wordsIn(tag("browse-machine")), "its name and the summary of its roots")
        assertBox(box(tag("browse-root")), left = 12f, top = 103f, width = 388f, height = 16f, "the root's select: 8 under the machine, 12/16")
        assertEquals("/data/github/hapi", wordsIn(tag("browse-root")))
        // The chevron of the machine's select, read from the page: 16dp with its point 12dp inside the row's end — the point
        // is 8dp in and 2dp under the icon's middle (`m6 9 6 6 6-6` in a 24 box) — and nothing drawn at the start of the words.
        val machineSheet = compose.pixelsOf(requireNotNull(view), "browse-machine")
        fun at(x: Int, y: Int) = Color(machineSheet.getPixel(machineSheet.width + x, machineSheet.height / 2 + y))
        val point = at(-20 * 3, 2 * 3)
        assertTrue(point.red < 0.9f && point.green < 0.9f && point.blue < 0.9f, "the chevron's point 12 inside the end, on the row's middle line: $point")
        assertEquals(Color.White, at(-12 * 3 + 2, 0), "the 12dp after it are clear")
        assertEquals(Color.White, at(-2 * 3, 0), "and the 2dp before its words, where it once stood: ${at(-2 * 3, 0)}")
        assertBox(box(tag("browse-go-up")), left = 12f, top = 129f, width = 20f, height = 20f, "the way back: 8 under the root, a 20px button")
        assertTrue(disabled(tag("browse-go-up")), "at the root it takes no press")
        val crumb = box(tag("browse-crumb-0"))
        assertBox(crumb, left = 36f, top = 131f, width = crumb.width().value, height = 16f, "the first crumb: the root's last name, 4 after the button, a 12/16 line")
        assertEquals("hapi", words(tag("browse-crumb-0")))
        val hidden = box(tag("browse-hidden"))
        assertClose(129.dp, hidden.top, "Show hidden: on the crumbs' row", slack = 1.5f)
        assertClose(20.dp, hidden.height(), "20 tall")
        // Its width is its words' in this font; where it ends is fixed by what stands after it.
        assertTrue(hidden.right.value in 250f..382f, "Show hidden ends before the refresh: ${hidden.right}")
        assertBox(box(tag("browse-refresh")), left = 382f, top = 130f, width = 18f, height = 18f, "the refresh: 18 round its 14px icon, 12 inside the edge")
        assertEquals(listOf("app", "docs", "web"), entryNames())
        compose.onAllNodesWithTag("browse-entry", useUnmergedTree = true).fetchSemanticsNodes().forEachIndexed { index, row ->
            assertBox(row.rect(), left = 8f, top = 162f + 36f * index, width = 396f, height = 36f, "row $index: 4 under the bar's end at 158, 8 in from the sides, 36 tall")
        }
        val pill = box(tag("browse-git"))
        assertBox(pill, left = pill.left.value, top = 170f, width = pill.width().value, height = 19f, "the git pill: 19 tall, 8 under its row's top")
        assertClose(396.dp, pill.right, "its right end 12 inside the row", slack = 1.5f)
        assertEquals(1, compose.onAllNodesWithTag("browse-git", useUnmergedTree = true).fetchSemanticsNodes().size, "on the repository alone")
        assertBox(box(tag("browse-footer")), left = 0f, top = 866f, width = 412f, height = 49f, "the footer: the screen's last 49 — 8 + 32 + 8 + its hairline")
        val path = box(tag("browse-path"))
        assertBox(path, left = 12f, top = 883f, width = path.width().value, height = 16f, "the open folder's path: 12/16 at 12")
        assertEquals("/data/github/hapi", words(tag("browse-path")))
        val start = box(tag("browse-start"))
        assertClose(875.dp, start.top, "the button: 8 under the footer's top")
        assertClose(32.dp, start.height(), "32 tall")
        assertClose(400.dp, start.right, "ending 12 inside")
        assertEquals(0, compose.onAllNodesWithTag("browse-error", useUnmergedTree = true).fetchSemanticsNodes().size, "nothing failed")
        // Read from the page's own view: the button's ground 12dp inside its right end, the pill's 3dp inside its own.
        val v = requireNotNull(view)
        val button = compose.pixelsOf(v, "browse-start")
        val ground = Color(button.getPixel(button.width - 36, button.height / 2))
        assertTrue(abs(ground.red - 17f / 255f) < 3f / 255f && abs(ground.green - 24f / 255f) < 3f / 255f && abs(ground.blue - 39f / 255f) < 3f / 255f, "the button's ground is the button colour: $ground")
        val git = compose.pixelsOf(v, "browse-git")
        val pillGround = Color(git.getPixel(git.width - 15, git.height - 6))
        assertTrue(pillGround.red > 245f / 255f && pillGround.green in 225f / 255f..250f / 255f && pillGround.blue < 240f / 255f, "the pill's ground is orange at a tenth over white: $pillGround")
    }

    /** A folder under the root (web `browse-sub`): the crumbs read "hapi / web", the open one last; the way back takes a press; the footer names the folder. */
    @Test
    fun theFolderUnderTheRootIsTheWebPage() {
        show(SpecimenTheme.Light, MACHINES, at = "/data/github/hapi/web")
        assertEquals(listOf("hapi", "web"), listOf("browse-crumb-0", "browse-crumb-1").map { words(tag(it)) })
        val first = box(tag("browse-crumb-0"))
        val slash = box(text("/"))
        val last = box(tag("browse-crumb-1"))
        assertTrue(first.right < slash.left && slash.right <= last.left, "hapi, then /, then web (${first.right}, ${slash.left}, ${last.left})")
        assertClose(4f.dp, slash.left - first.right, "4 between a crumb and the slash")
        assertClose(4f.dp, last.left - slash.right, "4 between the slash and the next")
        assertClose(131.dp, last.top, "on the crumbs' row")
        assertClose(16.dp, last.height(), "a 12/16 line")
        assertFalse(disabled(tag("browse-go-up")), "under the root the way back takes a press")
        assertFalse(disabled(tag("browse-crumb-0")), "and the root's crumb is a way to it")
        assertEquals(listOf("dist", "node_modules", "src"), entryNames())
        assertEquals("/data/github/hapi/web", words(tag("browse-path")))
        assertBox(box(tag("browse-footer")), left = 0f, top = 866f, width = 412f, height = 49f, "the footer stays at the end of the screen")
    }

    /** Hidden folders shown (web `browse-hidden`): `.idea` comes first, as the listing is by name. */
    @Test
    fun hiddenFoldersAreListed() {
        show(SpecimenTheme.Light, MACHINES, at = "/data/github/hapi", hidden = true)
        assertEquals(listOf(".idea", "app", "docs", "web"), entryNames())
    }

    /** Nothing in the folder (web `browse-empty`): one line, 32 under the list's top. */
    @Test
    fun anEmptyFolderSaysSo() {
        show(SpecimenTheme.Light, MACHINES, at = "/data/github/notes/daily")
        assertEquals(0, entryNames().size)
        assertEquals("未找到子目录", words(tag("browse-empty")))
        assertClose(190.dp, box(tag("browse-empty")).top, "32 under the list's top at 158")
        assertClose(20.dp, box(tag("browse-empty")).height(), "a 14/20 line")
        assertEquals(listOf("notes", "daily"), listOf("browse-crumb-0", "browse-crumb-1").map { words(tag(it)) })
    }

    /** The other machine (web `browse-machine`): one root, so no root's select; the way back moves up to 97. */
    @Test
    fun theOtherMachineHasOneRootAndNoSelectForIt() {
        show(SpecimenTheme.Light, MACHINES, machineId = "laptop", at = "/Users/dev/proj")
        assertEquals(0, compose.onAllNodesWithTag("browse-root", useUnmergedTree = true).fetchSemanticsNodes().size, "one root: nothing to choose")
        assertBox(box(tag("browse-bar")), left = 0f, top = 57f, width = 412f, height = 69f, "the bar: 8 + 24 + 8 + 20 + 8 + its hairline")
        assertBox(box(tag("browse-go-up")), left = 12f, top = 97f, width = 20f, height = 20f, "the way back 8 under the machine")
        assertEquals("proj", words(tag("browse-crumb-0")))
        val first = compose.onAllNodesWithTag("browse-entry", useUnmergedTree = true)[0].fetchSemanticsNode().rect()
        assertBox(first, left = 8f, top = 130f, width = 396f, height = 36f, "the rows start 4 under the bar's end at 126")
        assertBox(box(tag("browse-footer")), left = 0f, top = 866f, width = 412f, height = 49f, "the footer at the end")
        assertEquals("/Users/dev/proj", words(tag("browse-path")))
        assertEquals("api", entryNames().first())
    }

    /** A machine without roots (web `browse-noroot`): what the web says of it, centred, 12 apart. */
    @Test
    fun aMachineWithoutRootsAndNoMachineAreTheWebPages() {
        show(SpecimenTheme.Light, MACHINES, machineId = "box")
        assertEquals(0, entryNames().size)
        assertEquals(0, compose.onAllNodesWithTag("browse-footer", useUnmergedTree = true).fetchSemanticsNodes().size, "no folder open: no footer")
        assertBox(box(tag("browse-bar")), left = 0f, top = 57f, width = 412f, height = 41f, "the bar: the machine alone")
        assertBox(box(tag("browse-no-root")), left = 0f, top = 98f, width = 412f, height = 817f, "what is left of the screen")
        // Each part as its whole box (the command's padding included): the merged node, not the paragraph inside it.
        val title = boxOf("未启用 workspace 浏览")
        val hint = boxOf("浏览功能是可选的。带一个或多个 --workspace-root 参数重启 runner，即可启用文件树浏览和受限的会话启动。")
        val command = boxOf("hapi runner start --workspace-root /path/a --workspace-root /path/b")
        val foot = boxOf("你仍然可以在「新建会话」页面直接创建会话。")
        assertEquals("未启用 workspace 浏览", words(text("未启用 workspace 浏览")))
        for (part in listOf(title, hint, command, foot)) assertClose(506f.dp, part.midY(), "each part on the screen's middle line", slack = 90f)
        // A text's node is its paragraph, not its box: how many lines a font gives the hint and the command is not
        // the web's. What is fixed is where each part starts in terms of whole lines and the web's gaps: the hint
        // 12 under the title's 20px line, the command 12 under the hint's lines, the foot 12 and its own 8 under the
        // command's.
        assertClose(32f.dp, hint.top - title.top, "the hint 12 under the title's 20px line")
        // The command's paragraph sits 6px inside its box (the web's `py-1.5`).
        val commandBoxTop = command.top - 6.dp
        assertClose(0f.dp, ((commandBoxTop - hint.top - 12.dp).value % 20f).dp, "the command 12 under whole 20px lines of hint", slack = 0.8f)
        assertClose(0f.dp, (((foot.top - commandBoxTop - 44.dp).value).mod(16f)).dp, "the foot 12 and 8 under the command's box: 6 and 6 around whole 16px lines", slack = 0.8f)
        assertClose(20f.dp, title.height(), "the title: a 14/20 line")
        assertClose(16f.dp, foot.height(), "the foot: a 12/16 line")

    }

    /** No machine at all (web `browse-nomachines`): the machine's row says so, and one sentence on the middle of what is left. */
    @Test
    fun noMachineIsTheWebPage() {
        show(SpecimenTheme.Light, emptyList())
        assertEquals("无可用机器", wordsIn(tag("browse-machine")), "the machine's row says there is none")
        assertClose(506f.dp, box(tag("browse-no-machines")).midY(), "its sentence on the middle of what is left (98 to 915)", slack = 6f)
    }

    /** What the page hands back: a folder's name, the open folder, the header's back, a machine, a root. */
    @Test
    fun thePageHandsBackWhatWasPressed() {
        val opened = mutableListOf<String>()
        var started = 0
        var backed = 0
        var machine = ""
        var root = ""
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                view = LocalView.current
                DirectoryBrowserPage(
                    state = state(MACHINES, at = "/data/github/hapi"),
                    onBack = { backed += 1 },
                    onMachineSelected = { machine = it },
                    onRootSelected = { root = it },
                    onNavigate = { opened += it },
                    onNavigateEntry = { opened += it },
                    onNavigateUp = { opened += "up" },
                    onRefresh = {},
                    onIncludeHiddenChange = {},
                    onStart = { started += 1 },
                )
            }
        }
        compose.waitForIdle()
        compose.onAllNodesWithTag("browse-entry", useUnmergedTree = true)[1].performClick()
        tag("browse-start").performClick()
        compose.onNodeWithContentDescription(context.getString(R.string.settings_back)).performClick()
        assertEquals(listOf("docs"), opened, "a row hands back its folder's name")
        assertEquals(1, started, "the button")
        assertEquals(1, backed, "the header's back")
        // The machine's menu: each machine by what the web's option says.
        compose.onNodeWithTag("browse-machine").performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText("Ref Laptop — /Users/dev/proj", useUnmergedTree = true).onLast().performClick()
        compose.waitForIdle()
        assertEquals("laptop", machine)
        compose.onNodeWithTag("browse-root").performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText("/data/github/notes", useUnmergedTree = true).onLast().performClick()
        compose.waitForIdle()
        assertEquals("/data/github/notes", root)
    }

    /**
     * A page of its own (on the web the route changes): the field under it that had the focus loses it as the page
     * comes — the keyboard goes with it, which otherwise stood over the end of the list and the footer.
     */
    @Test
    fun thePageTakesTheFocusFromTheFieldUnderIt() {
        val open = mutableStateOf(false)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                OutlinedTextField(value = "/data/github/hapi/da", onValueChange = {}, modifier = Modifier.testTag("under"))
                if (open.value) {
                    DirectoryBrowserPage(
                        state = state(MACHINES, at = "/data/github/hapi"),
                        onBack = {},
                        onMachineSelected = {},
                        onRootSelected = {},
                        onNavigate = {},
                        onNavigateEntry = {},
                        onNavigateUp = {},
                        onRefresh = {},
                        onIncludeHiddenChange = {},
                        onStart = {},
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("under").performClick()
        compose.onNodeWithTag("under").assertIsFocused()
        open.value = true
        compose.waitForIdle()
        compose.onNodeWithTag("under").assertIsNotFocused()
    }

    // ------------------------------------------------------------------ the data --

    /** The web reference's tree (`webref/browse-shoot.cjs`), as the page has it once [at] was listed. */
    private fun state(machines: List<Machine>, machineId: String? = "mac", at: String, hidden: Boolean = false): RemoteDirectoryBrowserState {
        val roots = RemoteDirectoryPath.workspaceRoots(machines.firstOrNull { it.id == machineId })
        val entries = when (at) {
            "/data/github/hapi" -> listOf("app" to true, "docs" to false, "web" to false) + if (hidden) listOf(".idea" to false) else emptyList()
            "/data/github/hapi/web" -> listOf("dist" to false, "node_modules" to false, "src" to false)
            "/Users/dev/proj" -> listOf("api" to true, "web" to false)
            else -> emptyList()
        }.sortedBy { it.first }.map { (name, git) -> MachineDirectoryEntry(name, "directory", isGitRepo = git) }
        val root = roots.filter { RemoteDirectoryPath.isWithinRoot(at, it) }.maxByOrNull { it.length } ?: at
        var cursor = root
        val breadcrumbs = listOf(RemoteDirectoryBreadcrumb(RemoteDirectoryPath.rootLabel(root), root)) +
            at.drop(root.length).trim('/').split('/').filter { it.isNotEmpty() }.map { segment ->
                cursor = RemoteDirectoryPath.join(cursor, segment)
                RemoteDirectoryBreadcrumb(segment, cursor)
            }
        return RemoteDirectoryBrowserState(
            open = true,
            machines = machines,
            machineId = machineId,
            roots = roots,
            selectedRoot = root,
            path = at,
            breadcrumbs = breadcrumbs,
            entries = entries,
            includeHidden = hidden,
        )
    }

    private fun machine(id: String, host: String = id, name: String? = null, roots: List<String>?): Machine = Machine(
        id = id,
        namespace = "default",
        seq = 1,
        createdAt = 1,
        updatedAt = 1,
        active = true,
        activeAt = 1,
        metadata = MachineMetadata(host = host, platform = "darwin", happyCliVersion = "0.36.7", displayName = name, workspaceRoots = roots),
        metadataVersion = 1,
        runnerState = null,
        runnerStateVersion = 1,
    )

    /** The web reference's machines. */
    private val MACHINES = listOf(
        machine("mac", host = "ref-local", name = "Ref Mac", roots = listOf("/data/github/hapi", "/data/github/notes")),
        machine("laptop", host = "ref-laptop", name = "Ref Laptop", roots = listOf("/Users/dev/proj")),
        machine("box", host = "ref-box", name = "Ref Box", roots = emptyList()),
    )

    // ------------------------------------------------------------------ showing --

    private fun page(name: String, theme: SpecimenTheme, machines: List<Machine>, machineId: String? = "mac", at: String = "", hidden: Boolean = false) {
        show(theme, machines, machineId, at, hidden)
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun show(theme: SpecimenTheme, machines: List<Machine>, machineId: String? = "mac", at: String = "", hidden: Boolean = false) {
        val state = if (machines.isEmpty()) RemoteDirectoryBrowserState(open = true) else state(machines, machineId, at, hidden)
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                view = LocalView.current
                DirectoryBrowserPage(
                    state = state,
                    onBack = {},
                    onMachineSelected = {},
                    onRootSelected = {},
                    onNavigate = {},
                    onNavigateEntry = {},
                    onNavigateUp = {},
                    onRefresh = {},
                    onIncludeHiddenChange = {},
                    onStart = {},
                )
            }
        }
        compose.waitForIdle()
    }

    // -------------------------------------------------------------- measuring --

    private fun tag(name: String): SemanticsNodeInteraction = compose.onNodeWithTag(name, useUnmergedTree = true)

    private fun text(word: String): SemanticsNodeInteraction = compose.onNodeWithText(word, useUnmergedTree = true)

    private fun box(node: SemanticsNodeInteraction): DpRect = node.fetchSemanticsNode().rect()

    private fun words(node: SemanticsNodeInteraction): String = wordsOf(node.fetchSemanticsNode())

    private fun wordsOf(node: SemanticsNode): String = node.config.getOrNull(SemanticsProperties.Text)?.joinToString("") { it.text }.orEmpty()

    private fun disabled(node: SemanticsNodeInteraction): Boolean = node.fetchSemanticsNode().config.contains(SemanticsProperties.Disabled)

    /** The words in a node that only holds them (a select's row): its own and its children's. */
    private fun wordsIn(node: SemanticsNodeInteraction): String = textsOf(node.fetchSemanticsNode()).joinToString("")

    /** A text's whole box: the merged node, padding included. */
    private fun boxOf(word: String): DpRect = compose.onNodeWithText(word).fetchSemanticsNode().rect()

    /** Each row's name: its text that is not the git pill. */
    private fun entryNames(): List<String> =
        compose.onAllNodesWithTag("browse-entry", useUnmergedTree = true).fetchSemanticsNodes().map { row -> textsOf(row).first { it != "git" } }

    private fun textsOf(node: SemanticsNode): List<String> =
        (node.config.getOrNull(SemanticsProperties.Text)?.map { it.text } ?: emptyList()) + node.children.flatMap { textsOf(it) }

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
}
