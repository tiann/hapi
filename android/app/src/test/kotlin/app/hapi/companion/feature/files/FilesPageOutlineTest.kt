package app.hapi.companion.feature.files

import androidx.compose.material3.Surface
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.ChatHeaderUi
import app.hapi.companion.feature.chat.OutlineOpenSignal
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The files page's outline entry (web `session.outline.open` /
 * `handleToggleOutline`): the header's outline button asks the conversation
 * it belongs to for its outline — a request the conversation takes when it
 * composes again — and returns to it, as the web's `?outline=true` back-navigation does.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class FilesPageOutlineTest {
    @get:Rule val compose = createComposeRule()

    @After fun reset() {
        OutlineOpenSignal.consume()
    }

    private var back = 0

    private fun mount(header: ChatHeaderUi?) {
        back = 0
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
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the conversation's header carries the outline entry, and it asks and goes back`() {
        mount(ChatHeaderUi(title = "The session", active = true, thinking = false))
        compose.onNodeWithContentDescription("Conversation outline").performClick()
        assertTrue(OutlineOpenSignal.requested.value, "the conversation is asked for its outline")
        assertEquals(1, back, "the entry returns to the conversation, as the web's navigate-back does")
        // Taking the request clears it: nothing is left for a later conversation.
        OutlineOpenSignal.consume()
        assertFalse(OutlineOpenSignal.requested.value)
    }

    @Test
    fun `a page without the conversation's header has no outline entry`() {
        mount(null)
        compose.onNodeWithContentDescription("Conversation outline").assertDoesNotExist()
    }
}
