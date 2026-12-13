package app.hapi.companion.feature.files

import android.app.Application
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.mutableStateOf
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The skeletons say what they are reading, and the viewer's mode chips say which mode is showing
 * (web `files.tsx:327-346` `FileListSkeleton` in `role="status" aria-live="polite"` with an
 * `sr-only` label; `file.tsx:131-144` the same for the file body; `terminal.tsx:695-705` /
 * `788-798` the segmented controls' pressed state).
 *
 * A skeleton is all a screen reader would otherwise find on the way in — six bare boxes, or four
 * under a folder — so it carries the web's own label (git status, the directory, the file) and
 * announces itself politely as it appears. The chips are one toggle group: each says it is a tab
 * and whether it is the one showing, not just which of them is filled.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi", application = Application::class)
class FilesSkeletonA11yTest {
    @get:Rule val compose = createComposeRule()

    private fun polite(message: String) = SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, LiveRegionMode.Polite)

    private fun labelled(message: String) =
        SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf(message))

    private fun mountPage(
        tab: FilesTab,
        changes: ChangesUiState = ChangesUiState(),
        browse: BrowseUiState = BrowseUiState(),
        search: SearchUiState = SearchUiState(),
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    FilesPage(
                        header = null,
                        tab = tab,
                        changes = changes,
                        browse = browse,
                        search = search,
                        sort = DirectorySort.DEFAULT,
                        downloads = DownloadsUiState(),
                        workspacePath = "/repo",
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
        }
        compose.waitForIdle()
    }

    @Test
    fun `the changes skeleton is a polite status that says git is being read`() {
        mountPage(FilesTab.CHANGES, changes = ChangesUiState(loading = true))
        compose.onNodeWithTag("files-skeleton", useUnmergedTree = true)
            .assert(polite("git"))
            .assert(labelled("Loading Git status…"))
    }

    @Test
    fun `the directory skeleton is a polite status that says files are being read`() {
        mountPage(
            FilesTab.DIRECTORIES,
            browse = BrowseUiState(rows = listOf(BrowseRow.Loading("web/src", depth = 1))),
        )
        compose.onNodeWithTag("files-tree-skeleton", useUnmergedTree = true)
            .assert(polite("directory"))
            .assert(labelled("Loading files…"))
    }

    @Test
    fun `the search skeleton is a polite status of its own`() {
        mountPage(FilesTab.CHANGES, search = SearchUiState(query = "src", loading = true, searched = false))
        compose.onNodeWithTag("files-skeleton", useUnmergedTree = true)
            .assert(polite("search"))
            .assert(labelled("Loading files…"))
    }

    @Test
    fun `the file body's loading block is a polite status that says the file is being read`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) { LoadingBlock() }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("file-loading", useUnmergedTree = true)
            .assert(polite("file"))
            .assert(labelled("Loading file…"))
    }

    @Test
    fun `the viewer's mode chips are tabs, one of them the showing one`() {
        val mode = mutableStateOf(ViewerMode.DIFF)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    Row {
                        ModeChip("Diff", mode.value == ViewerMode.DIFF) { mode.value = ViewerMode.DIFF }
                        ModeChip("File", mode.value == ViewerMode.FILE) { mode.value = ViewerMode.FILE }
                    }
                }
            }
        }
        compose.waitForIdle()
        for (label in listOf("Diff", "File")) {
            compose.onNodeWithText(label).assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab))
        }
        compose.onNodeWithText("Diff").assertIsSelected()
        compose.onNodeWithText("File").assertIsNotSelected()

        compose.onNodeWithText("File").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Diff").assertIsNotSelected()
        compose.onNodeWithText("File").assertIsSelected()
    }
}
