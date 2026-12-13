package app.hapi.companion.feature.files

import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ChatHeaderUi
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6l files page: the wide workspace's third column draws its own 40dp head
 * (web `files.tsx:538-552`, the `filesPanel?.inPanel` branch) rather than the
 * conversation's header, and the page's header carries the session's ⋮ menu in
 * its `actions` slot when — and only when — a conversation is under it
 * (`files.tsx:554` renders `SessionHeader`; `SessionChat.tsx:2679` hides the
 * whole entry without a workspace path).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class FilesPagePanelTest {
    @get:Rule val compose = createComposeRule()

    private var back = 0
    private var closed = 0

    private fun mount(
        header: ChatHeaderUi?,
        inPanel: Boolean = false,
        actions: (@Composable () -> Unit)? = null,
    ) {
        back = 0
        closed = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    FilesPage(
                        header = header,
                        tab = FilesTab.DIRECTORIES,
                        changes = ChangesUiState(),
                        browse = BrowseUiState(),
                        search = SearchUiState(),
                        sort = DirectorySort.DEFAULT,
                        downloads = DownloadsUiState(),
                        workspacePath = "/repo",
                        onBack = { back += 1 },
                        onOpenFile = { _, _ -> },
                        onSelectTab = {},
                        onQueryChange = {},
                        onSortChange = {},
                        onRefresh = {},
                        onToggle = {},
                        onDownload = { _, _ -> },
                        onAddFileToComposer = null,
                        inPanel = inPanel,
                        onClose = { closed += 1 },
                        actions = actions,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the panel draws its own 40dp head with the title and a close that closes the column`() {
        mount(header = ChatHeaderUi(title = "The session", active = true, thinking = false), inPanel = true)
        compose.onNodeWithTag("files-panel-head").assertIsDisplayed().assertHeightIsEqualTo(40.dp)
        compose.onNodeWithText("Files").assertIsDisplayed()
        // The conversation's header — its back chevron, its files/outline buttons — is not drawn.
        compose.onNodeWithTag("files-header").assertDoesNotExist()
        compose.onNodeWithTag("files-return").assertDoesNotExist()

        compose.onNodeWithContentDescription("Close").performClick()
        assertEquals(1, closed, "the ✕ closes the column (web `filesPanel.close`)")
        assertEquals(0, back, "and does not pop the conversation")
    }

    @Test
    fun `the page's own actions stay when the header is up, and the session's menu joins them`() {
        mount(
            header = ChatHeaderUi(title = "The session", active = true, thinking = false),
            actions = { androidx.compose.material3.Text("session menu") },
        )
        compose.onNodeWithTag("files-return").assertIsDisplayed()
        compose.onNodeWithTag("files-outline").assertIsDisplayed()
        compose.onNodeWithText("session menu").assertIsDisplayed()
    }

    @Test
    fun `without a conversation under the page only the page's own actions are left`() {
        // No chat model in Navigation: the caller passes no `actions` slot at all.
        mount(header = null, actions = null)
        compose.onNodeWithTag("files-header").assertIsDisplayed()
        compose.onNodeWithContentDescription("Session actions").assertDoesNotExist()
        compose.onNodeWithTag("files-return").assertDoesNotExist()
    }

    @Test
    fun `a files route without a workspace keeps a back affordance and says why`() {
        var backs = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface { MissingFilesScreen(onBack = { backs += 1 }) }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("files-missing-header").assertIsDisplayed()
        compose.onNodeWithTag("files-missing-body").assertIsDisplayed()
        compose.onNodeWithText("This session has no workspace path to browse.").assertIsDisplayed()
        compose.onNodeWithContentDescription("Back").performClick()
        assertTrue(backs == 1)
    }
}
