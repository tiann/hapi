package app.hapi.companion.feature.chat.composer

import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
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
import app.hapi.companion.feature.settings.ComposerToolbarLayout
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The composer's expand button and its full-screen editor (web
 * `ComposerExpandButton`, `ComposerButtons.tsx:291-316`; the shell it grows
 * into is `HappyComposer.tsx:2653-2668`): the item exists on the default row, a
 * tap opens the editor over the whole window with the status line still above
 * it, and the same button — now the collapse glyph — brings the strip back to
 * the conversation. It can be hidden from Settings like any other item, and a
 * layout stored before it existed still gets it (see `ComposerToolbarLayoutTest`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ComposerExpandTest {
    @get:Rule val compose = createComposeRule()

    private var composerState by mutableStateOf(ComposerUiState(text = "Draft", isSending = false, canSteer = false))

    private fun mount(layout: ComposerToolbarLayout = ComposerToolbarLayout.DEFAULT) {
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
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun expandedShown(): Boolean =
        compose.onAllNodesWithTag("chat-composer-expanded").fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()

    @Test
    fun `the default toolbar carries the expand button and it opens the full-screen editor`() {
        mount()
        // Web `ComposerExpandButton`'s label, which names the way in — and the way
        // out once it is open.
        compose.onNodeWithContentDescription("Expand message editor").assertIsDisplayed()
        assertFalse(expandedShown())

        compose.onNodeWithTag("composer-expand").performClick()
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Collapse message editor").assertIsDisplayed()

        // The whole window now: the editor, the status line above the card and the
        // toolbar under it. The conversation's own strip is gone with it — one
        // editor instance is on screen, never two (they share the input handle).
        assertTrue(expandedShown())
        // The status line stays above the card (web `StatusBar`), the editor and the
        // toolbar below it — the whole composer, not a bare text box.
        compose.onNodeWithTag("chat-composer-status").assertIsDisplayed()
        compose.onNodeWithTag("chat-composer-input").assertIsDisplayed()
        compose.onNodeWithTag("composer-expand").assertIsDisplayed()
    }

    @Test
    fun `the same button brings the strip back to the conversation`() {
        mount()
        compose.onNodeWithTag("composer-expand").performClick()
        compose.waitForIdle()
        assertTrue(expandedShown())

        compose.onNodeWithTag("composer-expand").performClick()
        compose.waitForIdle()

        assertFalse(expandedShown())
        compose.onNodeWithTag("chat-composer-input").assertIsDisplayed()
    }

    @Test
    fun `hidden from settings the toolbar has no expand button`() {
        val withoutExpand = ComposerToolbarLayout.DEFAULT.copy(
            left = ComposerToolbarLayout.DEFAULT.left - ComposerToolbarItemId.EXPAND,
        )
        mount(withoutExpand)
        compose.onNodeWithTag("composer-expand").assertDoesNotExist()
        assertFalse(expandedShown())
    }
}
