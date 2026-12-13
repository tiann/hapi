package app.hapi.companion.feature.chat.composer

import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.LocalChatSettings
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.ComposerToolbarItemId
import app.hapi.companion.feature.sessions.FueFeature
import app.hapi.companion.feature.sessions.InMemoryFuePrefs
import app.hapi.companion.feature.settings.ComposerToolbarLayout
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The composer's terminal entry (web `ComposerButtons.tsx:1016-1030`,
 * `TerminalButton`; the toolbar item is `terminal` in
 * `useComposerToolbarLayout.ts:3-38`). The button is drawn in both of the
 * composer's presentations — the card in the conversation and the full-page
 * editor it expands into, which share one toolbar — and only where the screen
 * has a terminal to offer (an active session on a host that reports the
 * capability; otherwise the screen passes null and the item draws nothing).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ComposerTerminalItemTest {
    @get:Rule val compose = createComposeRule()

    private var composerState by mutableStateOf(ComposerUiState(text = "Draft", isSending = false, canSteer = false))
    private var opened = 0

    private fun mount(
        onOpenTerminal: (() -> Unit)? = { opened += 1 },
        layout: ComposerToolbarLayout = ComposerToolbarLayout.DEFAULT,
    ) {
        opened = 0
        // Every first-sighting explainer already acknowledged: this test is about the
        // item and its callback, not about the composer's opening tour (which another
        // batch owns) — a feature still unseen would open its explainer on the first tap.
        val fue = InMemoryFuePrefs(FueFeature.entries.toSet())
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalChatSettings provides ChatSettings(composerToolbarLayout = layout)) {
                    Surface {
                        ChatComposer(
                            state = composerState,
                            onTextChange = {},
                            onSend = {},
                            onSendSteer = {},
                            onAbort = {},
                            onAddAttachment = {},
                            onOpenSettings = {},
                            onOpenTerminal = onOpenTerminal,
                            fuePrefs = fue,
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun expandedShown(): Boolean =
        compose.onAllNodesWithTag("chat-composer-expanded").fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()

    private fun openTerminal() {
        compose.onNodeWithTag("composer-terminal").performClick()
        compose.waitForIdle()
    }

    @Test
    fun `the terminal item sits on the default row and opens the terminal`() {
        mount()
        compose.onNodeWithTag("composer-terminal").assertIsDisplayed()
        compose.onNodeWithContentDescription("Terminal").assertIsDisplayed()
        openTerminal()
        assertEquals(1, opened)
    }

    @Test
    fun `the expanded editor carries the same terminal button`() {
        mount()
        compose.onNodeWithTag("composer-expand").performClick()
        compose.waitForIdle()
        assertEquals(true, expandedShown())
        // One composer instance is on screen at a time: what is left is the
        // full-page editor's toolbar, and it has the item too.
        compose.onNodeWithTag("composer-terminal").assertIsDisplayed()
        openTerminal()
        assertEquals(1, opened)
    }

    @Test
    fun `a session with no terminal draws no item`() {
        // The screen passes null for an inactive session or a host without the
        // capability (web `showTerminalButton`).
        mount(onOpenTerminal = null)
        compose.onNodeWithTag("composer-terminal").assertDoesNotExist()
        compose.onNodeWithContentDescription("Terminal").assertDoesNotExist()
        // The rest of the row is still there.
        compose.onNodeWithTag("composer-expand").assertIsDisplayed()
    }

    @Test
    fun `the item can be hidden from settings like any other`() {
        val withoutTerminal = ComposerToolbarLayout.DEFAULT.copy(
            left = ComposerToolbarLayout.DEFAULT.left - ComposerToolbarItemId.TERMINAL,
        )
        mount(layout = withoutTerminal)
        compose.onNodeWithTag("composer-terminal").assertDoesNotExist()
    }
}
