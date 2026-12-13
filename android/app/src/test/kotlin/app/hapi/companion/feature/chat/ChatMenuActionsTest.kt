package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import app.hapi.companion.feature.sessions.PinMode
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The chat header's overflow menu (web `SessionActionMenu` on the session
 * route): Copy-reference in the web's place, the Read rows as the web draws
 * them (both while a row is merely behind on reading), the two pin rows with
 * their unpin turnings, and the translate row standing disabled while its
 * request is out.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class ChatMenuActionsTest {
    @get:Rule val compose = createComposeRule()

    private val copied = mutableListOf<String>()
    private val read = mutableListOf<String>()
    private val pins = mutableListOf<PinMode>()
    private var translateTaps = 0

    private fun mount(
        sessionUnread: Boolean = false,
        sessionManualUnread: Boolean = false,
        sessionPinned: Boolean = false,
        sessionGlobalPinned: Boolean = false,
        translateTogglePending: Boolean = false,
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SessionOverflowMenu(
                        active = true,
                        onRename = {},
                        onReopen = {},
                        onDelete = {},
                        onToggleTranslateInput = { translateTaps += 1 },
                        translateInputEnabled = false,
                        translateTogglePending = translateTogglePending,
                        onCopyReference = { copied += "ref" },
                        sessionUnread = sessionUnread,
                        sessionManualUnread = sessionManualUnread,
                        onMarkSessionRead = { read += "read" },
                        onMarkSessionUnread = { read += "unread" },
                        sessionPinned = sessionPinned,
                        sessionGlobalPinned = sessionGlobalPinned,
                        onSetPinMode = { pins += it },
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
    fun `copy reference sits in the row the web puts it in and says the same words`() {
        mount()
        compose.onNodeWithText("Copy reference").performClick()
        assertEquals(listOf("ref"), copied)
    }

    @Test
    fun `the read rows are what the row is not`() {
        // Unread and not manually marked: the web draws both rows.
        mount(sessionUnread = true, sessionManualUnread = false)
        compose.onNodeWithText("Mark unread").assertExists()
        compose.onNodeWithText("Mark as read").performClick()
        openMenu()
        compose.onNodeWithText("Mark unread").performClick()
        assertEquals(listOf("read", "unread"), read)
    }

    @Test
    fun `a manual mark leaves only the way back to read`() {
        mount(sessionUnread = true, sessionManualUnread = true)
        compose.onNodeWithText("Mark as read").assertExists()
        compose.onNodeWithText("Mark unread").assertDoesNotExist()
    }

    @Test
    fun `two pin rows turn into their own unpins and set the web's modes`() {
        mount(sessionPinned = false, sessionGlobalPinned = true)
        compose.onNodeWithText("Pin to project").performClick()
        openMenu()
        compose.onNodeWithText("Unpin globally").performClick()
        assertEquals(listOf(PinMode.Project, PinMode.None), pins)
    }

    @Test
    fun `a pinned project row says its own unpin, the web's pair`() {
        mount(sessionPinned = true, sessionGlobalPinned = false)
        compose.onNodeWithText("Unpin from project").assertExists()
        compose.onNodeWithText("Pin globally").assertExists()
    }

    @Test
    fun `a translate toggle on its way stands disabled`() {
        mount(translateTogglePending = true)
        // The tag is on the outer column; the clickable row owns Disabled.
        compose.onNodeWithText("Translate my messages to English")
            .assertIsNotEnabled()
            .performTouchInput { click() }
        assertEquals(0, translateTaps, "a disabled row does not toggle")
    }

    @Test
    fun `without the actions the rows stay hidden, as the web's gating does`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SessionOverflowMenu(
                        active = true,
                        onRename = {},
                        onReopen = {},
                        onDelete = {},
                    )
                }
            }
        }
        compose.onNodeWithContentDescription("Session actions").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Copy reference").assertDoesNotExist()
        compose.onNodeWithText("Mark as read").assertDoesNotExist()
        compose.onNodeWithText("Mark unread").assertDoesNotExist()
        compose.onNodeWithText("Pin to project").assertDoesNotExist()
        assertTrue(pins.isEmpty() && read.isEmpty() && copied.isEmpty())
    }
}
