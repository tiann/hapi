package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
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
 * The session actions host the files page takes (web `files.tsx:554` draws
 * `SessionHeader`, whose ⋮ menu is `SessionActionMenu`, and
 * `SessionHeader:719-742` owns the dialogs behind it): the page's menu offers
 * exactly the session-scoped rows — Rename, Open trace in developer mode,
 * Export when the hub supports it, Archive while the CLI owns the session, and
 * Reopen / Delete while it is stopped — and every row moves the shared host
 * rather than a page-local flag, so the one set of dialogs draws them.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class SessionActionsMenuTest {
    @get:Rule val compose = createComposeRule()

    private lateinit var actions: SessionActionsState
    private var reopened = 0

    private fun mount(
        header: ChatHeaderUi,
        developerMode: Boolean = false,
    ) {
        reopened = 0
        actions = SessionActionsState()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SessionActionsMenuButton(
                        actions = actions,
                        header = header,
                        // A hub without export support: no Export row, as on the web.
                        sessionExport = null,
                        developerMode = developerMode,
                        onReopen = { reopened += 1 },
                    )
                }
            }
        }
        openMenu()
    }

    private fun openMenu() {
        compose.onNodeWithContentDescription("Session actions").performClick()
        compose.waitForIdle()
    }

    @Test
    fun `a stopped session's menu is the session's own five rows`() {
        mount(ChatHeaderUi(title = "The session", active = false, thinking = false, canArchive = true))
        compose.onNodeWithText("Rename").assertExists()
        compose.onNodeWithText("Archive").assertExists()
        compose.onNodeWithText("Reopen").assertExists()
        compose.onNodeWithText("Delete").assertExists()
        // No export support on this hub and no developer mode: neither row.
        compose.onNodeWithText("Export conversation").assertDoesNotExist()
        compose.onNodeWithText("Open trace").assertDoesNotExist()
        // The conversation's own rows (terminal, concise view, pins, reads) are
        // not the files page's: the web's menu there is the same header, but this
        // page has none of that local state to wire them to.
        compose.onNodeWithText("Terminal").assertDoesNotExist()
        compose.onNodeWithText("Pin to project").assertDoesNotExist()
    }

    @Test
    fun `a row moves the shared host, not a page-local flag`() {
        mount(ChatHeaderUi(title = "The session", active = false, thinking = false, canArchive = true))
        compose.onNodeWithText("Rename").performClick()
        assertTrue(actions.renameOpen, "the rename dialog is the host's")

        openMenu()
        compose.onNodeWithText("Archive").performClick()
        assertEquals("The session", actions.archiveTitle, "the archive dialog is about this session")

        openMenu()
        compose.onNodeWithText("Delete").performClick()
        assertEquals("The session", actions.deleteTitle)

        openMenu()
        compose.onNodeWithText("Reopen").performClick()
        assertEquals(1, reopened)
    }

    @Test
    fun `developer mode adds the open-trace row`() {
        mount(ChatHeaderUi(title = "The session", active = true, thinking = false), developerMode = true)
        compose.onNodeWithText("Open trace").assertExists()
        compose.onNodeWithText("Open trace").performClick()
        assertTrue(actions.openTraceOpen)
    }

    @Test
    fun `an active session has no reopen or delete row, and no archive while the CLI let go`() {
        mount(ChatHeaderUi(title = "The session", active = true, thinking = false, canArchive = false))
        compose.onNodeWithText("Rename").assertExists()
        compose.onNodeWithText("Reopen").assertDoesNotExist()
        compose.onNodeWithText("Delete").assertDoesNotExist()
        compose.onNodeWithText("Archive").assertDoesNotExist()
    }
}
