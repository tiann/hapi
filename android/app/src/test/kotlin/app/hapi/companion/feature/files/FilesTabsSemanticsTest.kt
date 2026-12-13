package app.hapi.companion.feature.files

import androidx.compose.material3.Surface
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6v E, on the page as it is drawn: the files page's two tabs are a tab list,
 * not two buttons that happen to know a boolean.
 *
 * The web's markup is `role="tablist"` around two `role="tab"` buttons with
 * `aria-selected`, and its underline is a plain `<span>` — decoration, saying
 * nothing. Android's `Tabs` had the tabs right and said the same thing twice:
 * the underline carried a second `selected`, so a screen reader walking the row
 * met the open tab and then, immediately, a bare node claiming to be selected
 * too. This pins the reading down: one collection of two, the selection on the
 * tabs, and nothing on the bars.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class FilesTabsSemanticsTest {
    @get:Rule val compose = createComposeRule()

    private val selected = mutableListOf<FilesTab>()

    private fun mount(tab: FilesTab) {
        selected.clear()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    FilesPage(
                        header = null,
                        tab = tab,
                        changes = ChangesUiState(),
                        browse = BrowseUiState(),
                        search = SearchUiState(),
                        sort = DirectorySort.DEFAULT,
                        downloads = DownloadsUiState(),
                        workspacePath = "/repo",
                        onBack = {},
                        onOpenFile = { _, _ -> },
                        onSelectTab = { selected += it },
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
    fun `the row is one selectable group of two tabs`() {
        mount(FilesTab.CHANGES)

        compose.onNodeWithTag("files-tabs")
            .assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.SelectableGroup))
            // A reader announces "1 of 2" off this count: two tabs, one row. Read
            // the two numbers rather than the object — `CollectionInfo` has no
            // equality of its own.
            .assert(
                SemanticsMatcher("CollectionInfo(rowCount = 1, columnCount = 2)") { node ->
                    val info = node.config.getOrNull(SemanticsProperties.CollectionInfo)
                    info != null && info.rowCount == 1 && info.columnCount == 2
                },
            )
    }

    @Test
    fun `the open tab says so, the other does not`() {
        mount(FilesTab.CHANGES)

        compose.onNodeWithTag("files-tab-changes")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab))
            .assertIsSelected()
        compose.onNodeWithTag("files-tab-directories")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab))
            .assertIsNotSelected()
    }

    @Test
    fun `the underline carries no selected of its own`() {
        mount(FilesTab.DIRECTORIES)

        val bars = compose.onAllNodesWithTag("files-tab-indicator", useUnmergedTree = true)
        bars.assertCountEquals(2)
        for (index in 0 until 2) {
            bars[index].assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Selected))
        }
        // The tab's own word is still the one place the selection is read.
        compose.onNodeWithTag("files-tab-directories").assertIsSelected()
        compose.onNodeWithTag("files-tab-changes").assertIsNotSelected()
    }

    @Test
    fun `a tap on the other tab asks the page for it`() {
        mount(FilesTab.CHANGES)

        compose.onNodeWithTag("files-tab-directories").performClick()
        compose.waitForIdle()

        assertEquals(listOf(FilesTab.DIRECTORIES), selected)
    }
}
