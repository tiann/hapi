package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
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
 * P6q A — "Restart session" in the conversation's ⋮ menu (web
 * `SessionActionMenu:611-626`): the row sits beside Archive, is drawn only for
 * an active session, and stands down with the reason the run gate gives instead
 * of disappearing — a hidden row says nothing about why the restart is not on
 * offer, which is the one thing the reader needs when a run is going.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class ChatMenuRestartRowTest {
    @get:Rule val compose = createComposeRule()

    private var restarts = 0
    private var menusOpened = 0

    private fun mount(
        active: Boolean = true,
        restartDisabledReason: String? = null,
        onRestartSession: (() -> Unit)? = { restarts += 1 },
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SessionOverflowMenu(
                        active = active,
                        onRename = {},
                        onReopen = {},
                        onDelete = {},
                        onRestartSession = onRestartSession,
                        restartDisabledReason = restartDisabledReason,
                        onMenuOpen = { menusOpened += 1 },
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
    fun `an active session offers the restart, and asking it opens the question`() {
        mount()

        compose.onNodeWithText("Restart session").assertExists().performClick()
        compose.waitForIdle()

        assertEquals(1, restarts)
    }

    @Test
    fun `the menu asks its host what it needs as it opens`() {
        // The run gate is the hub's answer, not the page's guess: it is asked when the menu opens, which is where the web
        // asks it (its confirm's `ask`).
        mount()
        assertTrue(menusOpened >= 1)
    }

    @Test
    fun `a run of every session going here stands the row down with its reason`() {
        mount(restartDisabledReason = "A run of restarting sessions is under way in this namespace. Wait for it to finish, or stop it from the settings page.")

        // The row is still drawn — the reason is the point of it — and it says why.
        compose.onNodeWithText("Restart session").assertExists()
        compose.onNodeWithText("A run of restarting sessions is under way in this namespace. Wait for it to finish, or stop it from the settings page.").assertExists()
        compose.onNodeWithText("Restart session")
            .assertIsNotEnabled()
            .performTouchInput { click() }
        assertEquals(0, restarts, "a disabled row does not ask")
    }

    @Test
    fun `the row is offered only while the session is active`() {
        mount(active = false)

        compose.onNodeWithText("Restart session").assertDoesNotExist()
        // A stopped session's menu is the Reopen/Delete one, as the web's is.
        compose.onNodeWithText("Reopen").assertExists()
    }

    @Test
    fun `without a restart to ask, the row stays out of the menu`() {
        mount(onRestartSession = null)

        compose.onNodeWithText("Restart session").assertDoesNotExist()
        assertTrue(restarts == 0)
    }

    @Test
    fun `a disabled row with no ask still says its reason`() {
        // The web's gate: `sessionActive && (onRestartSession || restartDisabledReason)`. A page that has the reason but
        // not the callback (a hub mid-answer) still tells the reader what is going on.
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SessionOverflowMenu(
                        active = true,
                        onRename = {},
                        onReopen = {},
                        onDelete = {},
                        onRestartSession = null,
                        restartDisabledReason = "Restarting…",
                    )
                }
            }
        }
        openMenu()

        compose.onNodeWithText("Restart session").assertIsNotEnabled()
        compose.onNodeWithText("Restarting…").assertExists()
    }
}
