package app.hapi.companion.specimens

import android.view.View
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.chat.ChatHeaderUi
import app.hapi.companion.feature.files.BrowseRow
import app.hapi.companion.feature.files.BrowseUiState
import app.hapi.companion.feature.files.ChangesUiState
import app.hapi.companion.feature.files.DirectorySort
import app.hapi.companion.feature.files.DirectorySortDirection
import app.hapi.companion.feature.files.DirectorySortField
import app.hapi.companion.feature.files.DownloadsUiState
import app.hapi.companion.feature.files.FilesPage
import app.hapi.companion.feature.files.FilesTab
import app.hapi.companion.feature.files.SearchUiState
import app.hapi.companion.feature.files.formatFileMetadata
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.git.GitFileChange
import app.hapi.protocol.git.GitFileChange.ADDED
import app.hapi.protocol.git.GitFileChange.CONFLICTED
import app.hapi.protocol.git.GitFileChange.DELETED
import app.hapi.protocol.git.GitFileChange.MODIFIED
import app.hapi.protocol.git.GitFileChange.RENAMED
import app.hapi.protocol.git.GitFileChange.UNTRACKED
import app.hapi.protocol.git.GitFileStatus
import app.hapi.protocol.git.GitStatusFiles
import app.hapi.protocol.wire.FileSearchItem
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
 * The session's files page — the web's `/sessions/$sessionId/files` — as Android draws it next to the web client's own
 * shots (`_style-parity/web-ref-usage/zh-CN-{light,dark}/files-*.png`, 2026-12-05, `webref/files-shoot.cjs`): the 变更
 * tab with every status letter, the 目录 tab with folders open, a search, and the sentences and the skeletons. The same
 * 412 × 915 viewport, with the web's measurements asserted. Fake data, no hub.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class FilesPageSpecimenTest {
    @get:Rule val compose = createComposeRule()
    private val context: android.content.Context = ApplicationProvider.getApplicationContext()
    private var view: View? = null

    @Test fun changesLight() = page("files-changes", SpecimenTheme.Light, FilesTab.CHANGES, changes = STATUS)
    @Test fun changesDark() = page("files-changes", SpecimenTheme.Dark, FilesTab.CHANGES, changes = STATUS)
    @Test fun emptyLight() = page("files-empty", SpecimenTheme.Light, FilesTab.CHANGES, changes = ChangesUiState(loading = false, status = CLEAN))
    @Test fun gitErrorLight() = page("files-giterror", SpecimenTheme.Light, FilesTab.CHANGES, changes = GIT_ERROR)
    @Test fun loadingLight() = page("files-loading", SpecimenTheme.Light, FilesTab.CHANGES, changes = ChangesUiState(loading = true))
    @Test fun directoriesLight() = page("files-directories", SpecimenTheme.Light, FilesTab.DIRECTORIES, browse = TREE)
    @Test fun directoryLoadingLight() = page("files-dirloading", SpecimenTheme.Light, FilesTab.DIRECTORIES, browse = TREE_LOADING)
    @Test fun searchLight() = page("files-search", SpecimenTheme.Light, FilesTab.CHANGES, search = SEARCHING)

    /**
     * The 变更 tab (web `files-changes`, Chinese, light): the conversation's header 64 tall with the files button
     * pressed at its end; the search strip — the box [12,76] 36 tall, the refresh button [364,76] 36 square —; the
     * tabs 44 and a hairline, the open one's bar [83,167] 40 × 2; the branch line 53 with its hairline; the staged
     * section's name 33 tall; rows 57 tall from 256 with the glyph at 12, the name at 46, the status letter ending at
     * 400; then the unstaged section; the last row without a hairline.
     */
    @Test
    fun theChangesTabIsTheWebPage() {
        show(SpecimenTheme.Light, FilesTab.CHANGES, changes = STATUS)
        // The conversation's header as the chat page draws it: its node ends 8 short of the edge (that stretch belongs to its actions).
        assertBox(box(tag("files-header")), left = 0f, top = 0f, width = 404f, height = 64f, "the header: the conversation's own, 64")
        val pressed = box(tag("files-return"))
        assertBox(pressed, left = 328f, top = 0f, width = 32f, height = 64f, "the files button before the outline, 8 apart")
        assertBox(box(tag("files-outline")), left = 368f, top = 0f, width = 32f, height = 64f, "the outline button follows the files button")
        assertEquals("返回会话", saidIn(tag("files-return")), "the pressed button says what it does (web `session.view.returnToChat`)")
        assertBox(box(tag("files-search-bar")), left = 0f, top = 64f, width = 412f, height = 61f, "the search strip: 12 + 36 + 12 + its hairline")
        assertBox(box(tag("files-search-input")), left = 12f, top = 76f, width = 344f, height = 36f, "the search box")
        assertBox(box(tag("files-refresh")), left = 364f, top = 76f, width = 36f, height = 36f, "the refresh button")
        assertEquals(0, all("files-sort").size, "no sort button on the 变更 tab without a query")
        assertEquals(0, all("files-search-clear").size, "no clear button without a query")
        assertTabs(open = "changes")
        assertBox(box(tag("files-branch")), left = 0f, top = 170f, width = 412f, height = 53f, "the branch line: 8 + 20 + 16 + 8 + its hairline")
        assertEquals("main", words(text("main")))
        assertEquals("4 个已暂存，4 个未暂存", words(text("4 个已暂存，4 个未暂存")))
        assertClose(178.5f.dp, box(text("main")).top, "the branch's name: its 20px line 8 under the tabs' hairline", slack = 1.5f)
        val sections = all("files-section-staged") + all("files-section-unstaged")
        assertEquals(listOf("已暂存变更（4）", "未暂存变更（4）"), sections.map { textsOf(it).joinToString("") })
        assertBox(sections[0].rect(), left = 0f, top = 223f, width = 412f, height = 33f, "已暂存变更's name: 8 + 16 + 8 + its hairline")
        assertBox(sections[1].rect(), left = 0f, top = 484f, width = 412f, height = 33f, "未暂存变更's name: under the staged rows")
        val rows = all("files-change-row")
        assertEquals(8, rows.size)
        rows.forEachIndexed { index, row ->
            val top = 256f + 57f * index + (if (index >= 4) 33f else 0f)
            assertBox(row.rect(), left = 0f, top = top, width = 412f, height = 57f, "row $index: 8 + 24 + 16 + 8 + its hairline")
        }
        // The first row's parts, as the web measures them (web: the name [46,264], the path [46,288], the glyph [12,273]).
        val first = rows[0]
        val glyph = glyphOf(first).rect()
        assertBox(glyph, left = 12f, top = 273f, width = 22f, height = 22f, "the file glyph: 22, 12 in, centred in the row's 56")
        assertClose(46.dp, textNode(first, "files.tsx").rect().left, "the name 46 in: 12, the 22px glyph, 12")
        assertClose(264f.dp, textNode(first, "files.tsx").rect().top, "the name 8 under the row's top", slack = 1.5f)
        assertClose(288f.dp, textNode(first, "web/src/routes/sessions").rect().top, "the path: the name's 24 under it", slack = 1.5f)
        assertEquals("web/src/lib", textsOf(rows[2]).first { it.startsWith("web/") }, "a renamed file shows its folder, not the old name")
        val letters = all("files-status")
        assertEquals(listOf("M", "A", "R", "U", "M", "D", "U", "?"), letters.map { wordsOf(it) })
        letters.forEachIndexed { index, letter ->
            val rect = letter.rect()
            assertClose(400.dp, rect.right, "letter $index ends 12 inside the row", slack = 1.5f)
            assertClose(21.dp, rect.height(), "letter $index: 2 + 15 + 2 + the hairline", slack = 1.2f)
            assertClose(rows[index].rect().top + 17.5f.dp, rect.top, "letter $index centred in the row's 56", slack = 1.5f)
        }
        assertClose(21.3f, letters[1].rect().width().value, "A: 6 + 9.3 + 6 + the hairline", slack = 1.5f)
        val counts = box(text("-4"))
        assertClose(368.9f.dp, counts.right, "the counts end 8 before the letter", slack = 2.5f)
        assertClose(16.5f.dp, counts.height(), "11px in a 16.5 line", slack = 1f)
        assertEquals(0, all("files-error-line").size)
        // Read from the page's own view.
        val v = requireNotNull(view)
        val button = compose.pixelsOf(v, "files-return")
        val ground = Color(button.getPixel(button.width / 2, button.height / 2))
        assertTrue(abs(ground.red - 17f / 255f) < 3f / 255f && abs(ground.green - 24f / 255f) < 3f / 255f && abs(ground.blue - 39f / 255f) < 3f / 255f, "the pressed button's ground is the button color: $ground")
        val bars = compose.pixelsOf(v, "files-tabs")
        val indicator = Color(bars.getPixel(bars.width / 4, bars.height - 4))
        assertTrue(indicator.red < 0.2f && indicator.green < 0.2f && indicator.blue < 0.2f, "the open tab's bar is the link color on the hairline: $indicator")
        val away = Color(bars.getPixel(bars.width * 3 / 4, bars.height - 4))
        assertTrue(away.red > 0.85f && away.green > 0.85f, "the other tab has no bar: only the light hairline shows there: $away")
        val section = compose.pixelsOf(v, "files-section-staged")
        val staged = darkestPixel(section, xTo = 100)
        assertTrue(abs(staged.red - 52f / 255f) < 3f / 255f && abs(staged.green - 199f / 255f) < 3f / 255f && abs(staged.blue - 89f / 255f) < 3f / 255f, "the staged section's name is in the staged color: $staged")
    }

    /**
     * The 目录 tab (web `files-directories`): the sort button set into the search box's end; a hairline; the session's
     * folder 40 tall and open; each level 14 further in; a folder's own files come after the folders under it.
     */
    @Test
    fun theDirectoriesTabIsTheWebPage() {
        show(SpecimenTheme.Light, FilesTab.DIRECTORIES, browse = TREE)
        assertBox(box(tag("files-sort")), left = 316f, top = 76f, width = 40f, height = 36f, "the sort button set into the search box's end")
        assertTabs(open = "directories")
        val rows = all("files-dir-row")
        assertEquals(
            listOf("hapi", ".git", "android", "docs", "web", "dist", "src", "components", "lib", "routes"),
            rows.map { textsOf(it).last() },
            "a folder row says its state (收起 / 展开), then its name",
        )
        rows.forEachIndexed { index, row ->
            assertBox(row.rect(), left = 0f, top = 171f + 40f * index, width = 412f, height = 40f, "folder row $index: 8 + 24 + 8, under the tree's hairline")
        }
        val root = rows[0]
        assertBox(part(root, "files-chevron").rect(), left = 12f, top = 183f, width = 16f, height = 16f, "the chevron's box: 16, 12 in, centred in the row's 24")
        assertBox(part(root, "files-folder-glyph").rect(), left = 40f, top = 180f, width = 22f, height = 22f, "the folder glyph: 22, 12 after the chevron, centred in the row's 24")
        assertClose(74.dp, textNode(root, "hapi").rect().left, "the folder's name: 12 + 16 + 12 + 22 + 12", slack = 1.5f)
        assertClose(26.dp, part(rows[1], "files-chevron").rect().left, "one level in: 14 further", slack = 1f)
        assertClose(54.dp, part(rows[7], "files-chevron").rect().left, "three levels in: 12 + 3 × 14", slack = 1f)
        // The first file is `web/src`'s first, right under the last folder of that level.
        val appCss = all("files-file-row").first()
        assertBox(appCss.rect(), left = 0f, top = 571f, width = 412f, height = 56f, "a file with its line: 8 + 24 + 16 + 8")
        assertEquals(listOf("app.css", formatFileMetadata(940L, M), "下载 app.css"), textsOf(appCss), "the name, its line, and what the download button says")
        // (The web's own shot has its files one level in: the glyph at 54, the name at 88 — the same sums with 26 for 54.)
        assertClose(54.dp + 16.dp + 12.dp, glyphOf(appCss).rect().left, "the glyph: the level's indent, the chevron's 16, 12", slack = 1f)
        assertClose(88.dp + 28.dp, textNode(appCss, "app.css").rect().left, "the name 12 after the glyph", slack = 1.5f)
        val download = compose.onAllNodesWithTag("files-download", useUnmergedTree = true).fetchSemanticsNodes().first().rect()
        assertBox(download, left = 364f, top = 581f, width = 36f, height = 36f, "the download button: 36 round, 8 + 2 under the row's top (the row's padding, then centred in its 40), ending 12 inside")
    }

    /** A folder just opened, its listing on its way (web `files-dirloading`): four rows 36 tall at the children's indent, then the open folder's own files. */
    @Test
    fun aFolderBeingListedShowsTheTreesSkeleton() {
        show(SpecimenTheme.Light, FilesTab.DIRECTORIES, browse = TREE_LOADING)
        val skeleton = box(tag("files-tree-skeleton"))
        assertBox(skeleton, left = 0f, top = 371f, width = 412f, height = 144f, "four rows 36 tall under the folder that was opened")
        assertBox(box(first("files-tree-skeleton-square")), left = 40f, top = 379f, width = 20f, height = 20f, "the square: 20, at the children's indent (12 + 2 × 14), 8 under the row's top")
        assertClose(515.dp, all("files-file-row")[0].rect().top, "the open folder's own files come after what is being listed under it")
    }

    /** A search with results (web `files-search`): the clear button and the sort button in the box's end; a hairline; rows of the full path. */
    @Test
    fun theSearchIsTheWebPage() {
        show(SpecimenTheme.Light, FilesTab.CHANGES, search = SEARCHING)
        assertBox(box(tag("files-search-clear")), left = 298f, top = 76f, width = 18f, height = 36f, "the clear button: its end 40 short of the box's")
        assertBox(box(tag("files-sort")), left = 316f, top = 76f, width = 40f, height = 36f, "the sort button: in the box's end")
        assertTabs(open = "changes")
        assertEquals(0, all("files-branch").size, "no branch line over a search")
        val rows = all("files-search-row")
        assertEquals(5, rows.size)
        rows.take(4).forEachIndexed { index, row ->
            assertBox(row.rect(), left = 0f, top = 171f + 57f * index, width = 412f, height = 57f, "result $index: a hairline under it")
        }
        assertBox(rows[4].rect(), left = 0f, top = 399f, width = 412f, height = 40f, "a folder: no line under its name, and the last row has no hairline")
        assertEquals(listOf(
            "web/src/lib/file-metadata.ts", "web/src/lib/files-i18n.ts", "web/src/routes/sessions/files.tsx",
            "android/app/src/main/kotlin/app/hapi/companion/feature/files/FilesScreen.kt", "web/src/components/SessionFiles",
        ), rows.map { textsOf(it).first() })
        assertEquals(listOf(formatFileMetadata(1422L, null), formatFileMetadata(2871L, M - 86400000L * 9)), rows.take(2).map { textsOf(it)[1] }, "the line under the path: the web's date and size, or only the size")
        assertClose(188f.dp, glyphOf(rows[0]).rect().top, "the glyph centred in the row's 56", slack = 1.5f)
    }

    /** Nothing changed (web `files-empty`): the branch line stays, and one sentence 24 around a 20px line. */
    @Test
    fun nothingChangedIsTheWebPage() {
        show(SpecimenTheme.Light, FilesTab.CHANGES, changes = ChangesUiState(loading = false, status = CLEAN))
        assertBox(box(tag("files-branch")), left = 0f, top = 170f, width = 412f, height = 53f, "the branch line stays over an empty change list")
        assertEquals("0 个已暂存，0 个未暂存", words(text("0 个已暂存，0 个未暂存")))
        assertBox(box(tag("files-notice")), left = 0f, top = 223f, width = 412f, height = 68f, "`p-6`: 24 around one 20px line")
        assertEquals("未检测到变更。请使用“目录”浏览全部文件，或直接搜索。", words(text("未检测到变更。请使用“目录”浏览全部文件，或直接搜索。")))
    }

    /** Git refused (web `files-giterror`): the amber line with the hub's sentence, then the one that says git cannot be had. */
    @Test
    fun gitRefusedIsTheWebPage() {
        show(SpecimenTheme.Light, FilesTab.CHANGES, changes = GIT_ERROR)
        assertBox(box(tag("files-error-line")), left = 0f, top = 170f, width = 412f, height = 65f, "the amber line: 8 + three 16px lines + 8 + its hairline")
        assertBox(box(tag("files-notice")), left = 0f, top = 235f, width = 412f, height = 88f, "and the sentence under it: 24 around two lines")
        assertEquals("Git 状态不可用。请使用“目录”浏览全部文件，或直接搜索。", words(text("Git 状态不可用。请使用“目录”浏览全部文件，或直接搜索。")))
        val v = requireNotNull(view)
        val amber = compose.pixelsOf(v, "files-error-line")
        val ground = Color(amber.getPixel(amber.width / 2, 4))
        // `bg-amber-500/10` over white: (255, 245, 229).
        assertTrue(ground.red > 0.99f && ground.green in 0.945f..0.975f && ground.blue in 0.88f..0.92f, "amber at a tenth over white: $ground")
    }

    /** Git still being read the first time (web `files-loading`): six rows of a square and two bars, pulsing. */
    @Test
    fun theSkeletonIsTheWebPage() {
        show(SpecimenTheme.Light, FilesTab.CHANGES, changes = ChangesUiState(loading = true))
        assertBox(box(tag("files-skeleton")), left = 0f, top = 170f, width = 412f, height = 252f, "six rows 28 tall, 12 apart, 12 around: 12 + 6 × 28 + 5 × 12 + 12")
        assertBox(box(first("files-skeleton-square")), left = 12f, top = 184f, width = 24f, height = 24f, "the first square: 24, centred in its row")
        assertEquals(0, all("files-branch").size, "no branch line before git has answered")
    }

    /** With no conversation under it the page has a plain header, as the web's side panel does (`files.page.title`). */
    @Test
    fun withoutAConversationTheHeaderIsPlain() {
        show(SpecimenTheme.Light, FilesTab.CHANGES, changes = STATUS, header = null)
        assertEquals("文件", words(text("文件")))
        assertEquals(0, all("files-return").size)
        assertClose(57.dp, box(tag("files-search-bar")).top, "under the plain header")
    }

    /** What the page hands back: the tab, the query, the clear button, refresh, sort, a folder, a file, a download, the header's back. */
    @Test
    fun thePageHandsBackWhatWasPressed() {
        val picked = mutableListOf<String>()
        var back = 0
        var query by mutableStateOf("")
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                view = LocalView.current
                FilesPage(
                    header = HEADER, tab = FilesTab.DIRECTORIES, changes = STATUS, browse = TREE, search = SearchUiState(query = query), sort = DirectorySort.DEFAULT,
                    downloads = DownloadsUiState(), workspacePath = "/Users/me/code/hapi",
                    onBack = { back += 1 }, onOpenFile = { path, staged -> picked += "open:$path:$staged" },
                    onSelectTab = { picked += "tab:${it.storageKey}" }, onQueryChange = { query = it; picked += "query:$it" }, onSortChange = { picked += "sort:${it.field.storageKey}" },
                    onRefresh = { picked += "refresh" }, onToggle = { picked += "toggle:$it" }, onDownload = { _, name -> picked += "download:$name" },
                    onAddFileToComposer = null,
                )
            }
        }
        compose.waitForIdle()
        compose.onAllNodesWithTag("files-dir-row", useUnmergedTree = true)[4].performClick()
        compose.onAllNodesWithTag("files-file-row", useUnmergedTree = true)[0].performClick()
        compose.onAllNodesWithTag("files-download", useUnmergedTree = true)[0].performClick()
        compose.onAllNodesWithText("变更", useUnmergedTree = true).onLast().performClick()
        tag("files-refresh").performClick()
        compose.onNodeWithTag("files-search-input").performTextInput("src")
        compose.waitForIdle()
        assertEquals(1, all("files-search-clear").size, "typing brings the clear button")
        tag("files-sort").performClick()
        compose.waitForIdle()
        assertEquals(listOf("排序依据", "名称", "修改时间", "文件大小", "A 到 Z", "Z 到 A"), all("files-sort-menu").flatMap { textsOf(it) }.filter { it.isNotEmpty() })
        compose.onAllNodesWithText("修改时间", useUnmergedTree = true).onLast().performClick()
        compose.waitForIdle()
        assertEquals(0, all("files-sort-menu").size, "choosing closes the menu")
        tag("files-search-clear").performClick()
        compose.waitForIdle()
        compose.onNodeWithContentDescription(context.getString(R.string.chat_back)).performClick()
        assertEquals(listOf("toggle:web", "open:web/src/app.css:null", "download:app.css", "tab:changes", "refresh", "query:src", "sort:modified", "query:"), picked)
        assertEquals(1, back)
    }

    /** The file menu (web `FileActionMenu`): a long press opens it with the web's heading and three rows; adding hands the path back and closes it. */
    @Test
    fun aLongPressOpensTheFileMenu() {
        var added: String? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                view = LocalView.current
                FilesPage(
                    header = HEADER, tab = FilesTab.CHANGES, changes = STATUS, browse = BrowseUiState(), search = SearchUiState(), sort = DirectorySort.DEFAULT,
                    downloads = DownloadsUiState(), workspacePath = "/Users/me/code/hapi",
                    onBack = {}, onOpenFile = { _, _ -> }, onSelectTab = {}, onQueryChange = {}, onSortChange = {}, onRefresh = {}, onToggle = {}, onDownload = { _, _ -> },
                    onAddFileToComposer = { added = it },
                )
            }
        }
        compose.waitForIdle()
        assertEquals(0, all("hapi-action-menu").size)
        val row = compose.onAllNodesWithTag("files-change-row", useUnmergedTree = true)[0]
        row.performTouchInput { longClick(percentOffset(0.15f, 0.1f)) }
        compose.waitForIdle()
        val menu = tag("hapi-action-menu")
        assertEquals(listOf("文件操作", "复制路径", "复制绝对路径", "添加到对话框"), listOf(menu).flatMap { textsOf(it.fetchSemanticsNode()) })
        compose.onAllNodesWithText("添加到对话框", useUnmergedTree = true).onLast().performClick()
        compose.waitForIdle()
        assertEquals("`web/src/routes/sessions/files.tsx`", added)
        assertEquals(0, all("hapi-action-menu").size, "choosing closes it")
    }

    // ------------------------------------------------------------------ the data --

    private val HEADER = ChatHeaderUi(title = "fx: claude-assistant-text", agentLabel = "claude", flavor = "claude", active = true, thinking = false)

    private fun change(fileName: String, folder: String, status: GitFileChange, added: Int = 0, removed: Int = 0, oldPath: String? = null) = GitFileStatus(
        fileName = fileName,
        filePath = folder,
        fullPath = "$folder/$fileName",
        status = status,
        isStaged = false,
        linesAdded = added,
        linesRemoved = removed,
        oldPath = oldPath,
    )

    /** The web reference's git status (`webref/files-shoot.cjs`: its porcelain and its numstat). */
    private val STATUS = ChangesUiState(
        loading = false,
        status = GitStatusFiles(
            stagedFiles = listOf(
                change("files.tsx", "web/src/routes/sessions", MODIFIED, 31, 4),
                change("FileRow.tsx", "web/src/components/SessionFiles", ADDED, 120, 0),
                change("files-i18n.ts", "web/src/lib", RENAMED, 6, 2, oldPath = "web/src/lib/filesI18n.ts"),
                change("conflicted.ts", "web/src/lib", CONFLICTED),
            ),
            unstagedFiles = listOf(
                change("FilesScreen.kt", "android/app/src/main/kotlin/app/hapi/companion/feature/files", MODIFIED, 48, 17),
                change("old-guide.md", "docs", DELETED, 0, 64),
                change("conflicted.ts", "web/src/lib", CONFLICTED),
                change("NewFile.tsx", "web/src/components/SessionFiles", UNTRACKED),
            ),
            branch = "main",
            totalStaged = 4,
            totalUnstaged = 4,
        ),
    )
    private val CLEAN = GitStatusFiles(stagedFiles = emptyList(), unstagedFiles = emptyList(), branch = "main", totalStaged = 0, totalUnstaged = 0)
    private val GIT_ERROR = ChangesUiState(
        loading = false,
        status = null,
        error = "Git 状态不可用：HTTP 500 Internal Server Error: {\"success\":false,\"error\":\"not a git repository (or any of the parent directories): .git\"}",
    )

    /** The web shooter's own instants (its `M`), so the lines under the names read as its shots do. */
    private val M = 1796400000000L
    private val DAY = 86400000L
    private fun dir(path: String, name: String, depth: Int, open: Boolean) = BrowseRow.Dir(path = path, name = name, depth = depth, expanded = open)
    private fun file(path: String, name: String, depth: Int, size: Long? = null, modified: Long? = null) = BrowseRow.File(path = path, name = name, depth = depth, size = size, modified = modified)

    /**
     * The web reference's tree with `web` and `web/src` open, in the order the flattened tree has it: each folder, then
     * what is open under it, then its own files.
     */
    private val TREE = BrowseUiState(
        rows = listOf(
            dir("", "hapi", 0, true),
            dir(".git", ".git", 1, false),
            dir("android", "android", 1, false),
            dir("docs", "docs", 1, false),
            dir("web", "web", 1, true),
            dir("web/dist", "dist", 2, false),
            dir("web/src", "src", 2, true),
            dir("web/src/components", "components", 3, false),
            dir("web/src/lib", "lib", 3, false),
            dir("web/src/routes", "routes", 3, false),
            file("web/src/app.css", "app.css", 3, 940, M),
            file("web/src/index.html", "index.html", 3, 512, M),
            file("web/src/main.tsx", "main.tsx", 3, 316, M),
            file("web/src/long.tsx", "this-is-a-very-long-file-name-to-see-how-a-row-that-does-not-fit-is-cut-off-at-the-end.tsx", 3, 18211, M - 3600000L * 5),
            file("web/package.json", "package.json", 2, 2210, M),
            file("web/tsconfig.json", "tsconfig.json", 2, 611, M),
            file("web/vite.config.ts", "vite.config.ts", 2, 1482, M),
            file("CHANGELOG.md", "CHANGELOG.md", 1, 48213, M - DAY),
            file("package.json", "package.json", 1, 1840, M),
            file("README.md", "README.md", 1, 6432, M),
            file("yarn.lock", "yarn.lock", 1, 412884, M - DAY * 40),
        ),
    )
    private val TREE_LOADING = BrowseUiState(
        rows = listOf(
            dir("", "hapi", 0, true), dir(".git", ".git", 1, false), dir("android", "android", 1, false), dir("docs", "docs", 1, false), dir("web", "web", 1, true),
            BrowseRow.Loading("web", 2),
            file("CHANGELOG.md", "CHANGELOG.md", 1, 48213, M - DAY), file("package.json", "package.json", 1, 1840, M), file("README.md", "README.md", 1, 6432, M),
            file("yarn.lock", "yarn.lock", 1, 412884, M - DAY * 40),
        ),
    )
    private val SEARCHING = SearchUiState(
        query = "file",
        searched = true,
        results = listOf(
            FileSearchItem(fileName = "file-metadata.ts", filePath = "web/src/lib", fullPath = "web/src/lib/file-metadata.ts", fileType = "file", size = 1422),
            FileSearchItem(fileName = "files-i18n.ts", filePath = "web/src/lib", fullPath = "web/src/lib/files-i18n.ts", fileType = "file", size = 2871, modified = M - DAY * 9),
            FileSearchItem(fileName = "files.tsx", filePath = "web/src/routes/sessions", fullPath = "web/src/routes/sessions/files.tsx", fileType = "file", size = 31840, modified = M - 60000L * 130),
            FileSearchItem(
                fileName = "FilesScreen.kt", filePath = "android/app/src/main/kotlin/app/hapi/companion/feature/files",
                fullPath = "android/app/src/main/kotlin/app/hapi/companion/feature/files/FilesScreen.kt", fileType = "file", size = 31268, modified = M - 60000L * 42,
            ),
            FileSearchItem(fileName = "SessionFiles", filePath = "web/src/components", fullPath = "web/src/components/SessionFiles", fileType = "folder"),
        ),
    )

    // ------------------------------------------------------------------ showing --

    private fun page(name: String, theme: SpecimenTheme, tab: FilesTab, changes: ChangesUiState = ChangesUiState(loading = false), browse: BrowseUiState = BrowseUiState(), search: SearchUiState = SearchUiState()) {
        show(theme, tab, changes, browse, search)
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun show(
        theme: SpecimenTheme,
        tab: FilesTab,
        changes: ChangesUiState = ChangesUiState(loading = false),
        browse: BrowseUiState = BrowseUiState(),
        search: SearchUiState = SearchUiState(),
        header: ChatHeaderUi? = HEADER,
    ) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                view = LocalView.current
                FilesPage(
                    header = header,
                    tab = tab,
                    changes = changes,
                    browse = browse,
                    search = search,
                    sort = DirectorySort(DirectorySortField.NAME, DirectorySortDirection.ASC),
                    downloads = DownloadsUiState(),
                    workspacePath = "/Users/me/code/hapi",
                    onBack = {},
                    onOpenFile = { _, _ -> },
                    onSelectTab = {},
                    onQueryChange = {},
                    onSortChange = {},
                    onRefresh = {},
                    onToggle = {},
                    onDownload = { _, _ -> },
                    onAddFileToComposer = null,
                )
            }
        }
        compose.waitForIdle()
    }

    // -------------------------------------------------------------- measuring --

    private fun tag(name: String): SemanticsNodeInteraction = compose.onNodeWithTag(name, useUnmergedTree = true)

    private fun text(word: String): SemanticsNodeInteraction = compose.onNodeWithText(word, useUnmergedTree = true)

    /** Every node carrying the tag, as the tree has them (top to bottom as they were composed). */
    private fun all(name: String): List<SemanticsNode> = compose.onAllNodesWithTag(name, useUnmergedTree = true).fetchSemanticsNodes()

    private fun first(name: String): SemanticsNodeInteraction = compose.onAllNodesWithTag(name, useUnmergedTree = true)[0]

    /** What the first node under [node] that says something to accessibility says. */
    private fun saidIn(node: SemanticsNodeInteraction): String = descendants(node.fetchSemanticsNode()).mapNotNull { it.config.getOrNull(SemanticsProperties.ContentDescription)?.joinToString("") }.firstOrNull { it.isNotEmpty() }.orEmpty()

    private fun box(node: SemanticsNodeInteraction): DpRect = node.fetchSemanticsNode().rect()

    private fun words(node: SemanticsNodeInteraction): String = wordsOf(node.fetchSemanticsNode())

    private fun wordsOf(node: SemanticsNode): String = node.config.getOrNull(SemanticsProperties.Text)?.joinToString("") { it.text }.orEmpty()

    /** The node's own text and what it says, then its children's, in order. */
    private fun textsOf(node: SemanticsNode): List<String> =
        (listOf(wordsOf(node)).filter { it.isNotEmpty() } + (node.config.getOrNull(SemanticsProperties.ContentDescription) ?: emptyList()) + node.children.flatMap { textsOf(it) })

    private fun descendants(node: SemanticsNode): Sequence<SemanticsNode> = node.children.asSequence().flatMap { sequenceOf(it) + descendants(it) }

    /** [node] and everything above it, so a bar can be traced to the tab it sits in. */
    private fun SemanticsNode.ancestors(): List<SemanticsNode> = generateSequence(this) { it.parent }.toList()

    private fun textNode(root: SemanticsNode, word: String): SemanticsNode = descendants(root).first { wordsOf(it) == word }

    /** The 22px file glyph a row starts its name with (it is named: an icon that says nothing has no node otherwise). */
    private fun glyphOf(row: SemanticsNode): SemanticsNode = part(row, "files-glyph")

    private fun part(row: SemanticsNode, tag: String): SemanticsNode = descendants(row).first { it.config.getOrNull(SemanticsProperties.TestTag) == tag }


    private val density: Float get() = compose.density.density

    /** The ink in the strip of a bitmap from its start to [xTo]dp: its darkest pixel (a few px into it, past the hairline). */
    private fun darkestPixel(sheet: android.graphics.Bitmap, xTo: Int): Color {
        var best = Color.White
        var bestSum = 4f
        for (x in 0 until minOf(sheet.width, (xTo * density).toInt()) step 1) {
            for (y in 3 until sheet.height - 3 step 1) {
                val c = Color(sheet.getPixel(x, y))
                val sum = c.red + c.green + c.blue
                if (sum < bestSum) { bestSum = sum; best = c }
            }
        }
        return best
    }

    private fun assertTabs(open: String) {
        assertBox(box(tag("files-tabs")), left = 0f, top = 125f, width = 412f, height = 45f, "the tabs: 12 + 20 + 12 + the hairline")
        assertBox(box(tag("files-tab-changes")), left = 0f, top = 125f, width = 206f, height = 44f, "变更: half the width")
        assertBox(box(tag("files-tab-directories")), left = 206f, top = 125f, width = 206f, height = 44f, "目录: the other half")
        assertEquals("变更目录", all("files-tab-changes").flatMap { textsOf(it) }.joinToString("") + all("files-tab-directories").flatMap { textsOf(it) }.joinToString(""))
        // The underline is decoration and says nothing (P6v E): `aria-selected`
        // is the tab's, so the bar that is drawn is read off the tab it belongs
        // to, not off a second `selected` on the bar itself.
        val tabs = listOf("changes", "directories")
        assertEquals(
            listOf(open),
            tabs.filter { name -> tag("files-tab-$name").fetchSemanticsNode().config.getOrNull(SemanticsProperties.Selected) == true },
            "the open tab is the selected one",
        )
        val bars = all("files-tab-indicator")
        assertEquals(2, bars.size)
        val openTab = tag("files-tab-$open").fetchSemanticsNode()
        // By id: every `fetchSemanticsNodes()` hands out fresh wrappers for the same nodes.
        val shown = bars.single { bar -> bar.ancestors().any { it.id == openTab.id } }.rect()
        assertBox(shown, left = if (open == "changes") 83f else 289f, top = 167f, width = 40f, height = 2f, "the open tab's bar: 40 × 2 on the hairline, centred")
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

    private fun assertClose(expected: Float, actual: Float, what: String, slack: Float) {
        assertTrue(abs(expected - actual) <= slack, "$what: expected $expected, was $actual")
    }

    private fun DpRect.height() = bottom - top

    private fun DpRect.width() = right - left

    private fun SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }
}
