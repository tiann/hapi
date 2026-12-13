package app.hapi.companion.feature.files

import androidx.compose.material3.Surface
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performMouseInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.rightClick
import app.hapi.companion.ui.theme.HapiTheme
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
 * Web `useFileMenuTrigger.ts`: a file row opens its action menu on a **mouse's
 * right click** as well as on a touch's long press, and a plain tap still opens
 * the file. The two triggers never cross over — a right click is not a tap on
 * the way (the press is consumed), and a long touch press is not a right click.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h1400dp")
class FilesRowContextMenuTest {
    @get:Rule val compose = createComposeRule()

    private val opened = mutableListOf<String>()

    private val tree = BrowseUiState(
        rows = listOf(
            BrowseRow.Dir("web", "web", 0, expanded = true),
            BrowseRow.File("web/app.css", "app.css", 1, 940, 1_700_000_000_000),
            BrowseRow.File("web/main.tsx", "main.tsx", 1, 316, 1_700_000_000_000),
        ),
    )

    private fun mount() {
        opened.clear()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    FilesPage(
                        header = null,
                        tab = FilesTab.DIRECTORIES,
                        changes = ChangesUiState(loading = false),
                        browse = tree,
                        search = SearchUiState(),
                        sort = DirectorySort.DEFAULT,
                        downloads = DownloadsUiState(),
                        workspacePath = "/repo",
                        onBack = {},
                        onOpenFile = { path, _ -> opened += path },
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

    private fun firstFileRow() = compose.onAllNodesWithTag("files-file-row")[0]

    // ---------------------------------------------------- the predicate itself --

    @Test
    fun `only a mouse's secondary press is a right click`() {
        assertTrue(isFileMenuSecondaryClick(PointerEventType.Press, PointerType.Mouse, secondaryPressed = true))
        assertFalse(
            isFileMenuSecondaryClick(PointerEventType.Press, PointerType.Mouse, secondaryPressed = false),
            "a mouse's primary press is a tap",
        )
        assertFalse(
            isFileMenuSecondaryClick(PointerEventType.Press, PointerType.Touch, secondaryPressed = true),
            "a touch has no secondary button",
        )
        assertFalse(
            isFileMenuSecondaryClick(PointerEventType.Press, PointerType.Stylus, secondaryPressed = true),
            "a pen has no secondary button either",
        )
        assertFalse(
            isFileMenuSecondaryClick(PointerEventType.Release, PointerType.Mouse, secondaryPressed = false),
            "a release is not a click on its own",
        )
        assertFalse(
            isFileMenuSecondaryClick(PointerEventType.Move, PointerType.Mouse, secondaryPressed = true),
            "a drag with the button held is not a new click",
        )
    }

    // ------------------------------------------------------------ the row --

    @Test
    fun `a right click opens the row's menu and does not open the file`() {
        mount()
        firstFileRow().performMouseInput { rightClick() }
        compose.waitForIdle()
        compose.onNodeWithTag("hapi-action-menu").assertExists()
        assertTrue(opened.isEmpty(), "the right click opened the menu, not the file")
    }

    @Test
    fun `a left click still opens the file and opens no menu`() {
        mount()
        firstFileRow().performMouseInput { click() }
        compose.waitForIdle()
        assertEquals(listOf("web/app.css"), opened)
        compose.onNodeWithTag("hapi-action-menu").assertDoesNotExist()
    }

    @Test
    fun `a long touch press keeps opening the menu`() {
        mount()
        firstFileRow().performTouchInput { longClick() }
        compose.waitForIdle()
        compose.onNodeWithTag("hapi-action-menu").assertExists()
        assertTrue(opened.isEmpty(), "a long press opens the menu, not the file")
    }

    @Test
    fun `a touch tap still opens the file`() {
        mount()
        firstFileRow().performTouchInput { click() }
        compose.waitForIdle()
        assertEquals(listOf("web/app.css"), opened)
        compose.onNodeWithTag("hapi-action-menu").assertDoesNotExist()
    }
}
