package app.hapi.companion.feature.files

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The 变更 tab's git error line, which the web keeps folded
 * (`ExpandableErrorMessage` in `files.tsx`): one truncated line — whitespace
 * collapsed, 160 graphemes, an ellipsis — opened whole by a tap and folded by
 * the next. A message short enough to fit is drawn as it is and takes no tap.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h900dp")
class FilesChangesErrorFoldTest {

    @get:Rule
    val compose = createComposeRule()

    private fun mount(error: String) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    FilesPage(
                        header = null,
                        tab = FilesTab.CHANGES,
                        changes = ChangesUiState(loading = false, status = null, error = error),
                        browse = BrowseUiState(),
                        search = SearchUiState(),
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
    fun `a long git error folds to one line and opens on a tap`() {
        // Real git refusals are long: a whole command echo, then why it failed.
        val message = "Git status unavailable: fatal: not a git repository (or any of the parent " +
            "directories): .git — ".repeat(6) + "end of the message"
        val preview = assertNotNull(fileErrorPreview(message), "the message is longer than one line")
        assertNotNull(preview.endsWith("…"))
        mount(message)

        compose.onNodeWithTag("files-error-line").assertIsDisplayed()
        compose.onNodeWithText(preview).assertIsDisplayed()

        compose.onNodeWithText(preview).performClick()
        compose.onNodeWithText(message).assertExists()

        compose.onNodeWithText(message).performClick()
        compose.onNodeWithText(preview).assertIsDisplayed()
    }

    @Test
    fun `a short git error is left alone and takes no tap`() {
        val message = "Git status unavailable."
        assertNull(fileErrorPreview(message), "a message that fits is drawn as it is")
        mount(message)
        compose.onNodeWithTag("files-error-line").assertIsDisplayed()
        compose.onNodeWithText(message).assertIsDisplayed()
    }
}
