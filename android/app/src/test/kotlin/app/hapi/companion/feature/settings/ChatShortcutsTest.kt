package app.hapi.companion.feature.settings

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ChatShortcutsTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun `assignable and format rules match web contract and json roundtrips`() {
        assertTrue(ChatShortcuts.isAssignable("alt+s"))
        assertTrue(ChatShortcuts.isAssignable("shift+Tab"))
        assertTrue(ChatShortcuts.isComposerOnly("shift+Tab"))
        assertFalse(ChatShortcuts.isAssignable("mod+c"))
        assertEquals("Ctrl/Cmd + M", ChatShortcuts.formatLabel("mod+m"))

        val customized = ChatShortcuts.DEFAULT.withBinding(ChatShortcutAction.PLAN_MODE, "alt+p")
        val decoded = ChatShortcuts.decodeJson(ChatShortcuts.encodeJson(customized))
        assertEquals("alt+p", decoded[ChatShortcutAction.PLAN_MODE])
        assertNull(ChatShortcuts.decodeJson("""{"send":null}""")[ChatShortcutAction.SEND])
    }

    @Test
    fun `shortcuts screen clears binding and resets defaults`() {
        var cleared: Pair<ChatShortcutAction, String?>? = null
        var resetCalled = false
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsShortcutsContent(
                    shortcuts = ChatShortcuts.DEFAULT.withBinding(ChatShortcutAction.PLAN_MODE, "alt+p"),
                    onAssign = { a, s -> cleared = a to s },
                    onResetDefaults = { resetCalled = true },
                    onBack = {},
                )
            }
        }

        composeRule.onNodeWithText("Send message").assertIsDisplayed()
        composeRule.onNodeWithTag("shortcut-clear-send").performClick()
        assertEquals(ChatShortcutAction.SEND to null, cleared)
        composeRule.onNodeWithTag("shortcuts-reset-button").performClick()
        assertTrue(resetCalled)
    }
}
