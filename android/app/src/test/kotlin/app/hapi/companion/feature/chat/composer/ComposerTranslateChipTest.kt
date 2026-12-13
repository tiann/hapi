package app.hapi.companion.feature.chat.composer

import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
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

/**
 * The composer's EN chip (web `InputTranslationChip`): what it says about the
 * session's translation (the three titles, one per state), that a tap
 * toggles, and that it waits — disabled — while its request is out.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class ComposerTranslateChipTest {
    @get:Rule val compose = createComposeRule()

    private var taps = 0

    /** One content for the whole test; the state turns by recomposition, as a live badge would. */
    private fun mount(initial: ComposerInputTranslation?): androidx.compose.runtime.MutableState<ComposerInputTranslation?> {
        val state = mutableStateOf(initial)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    ComposerStatusBar(
                        connected = true,
                        status = ComposerStatus(inputTranslation = state.value),
                    )
                }
            }
        }
        compose.waitForIdle()
        return state
    }

    @Test
    fun `the chip says what a tap does, in the web's three words`() {
        // One content; the badge turns as the hub's would, by state.
        val state = mount(ComposerInputTranslation(enabled = false, onToggle = { taps += 1 }))

        // Off: the invitation.
        compose.onNodeWithContentDescription("Translate your messages to English in this session").performClick()
        assertEquals(1, taps)

        // On, by the session's own choice: the off-words.
        compose.runOnUiThread {
            state.value = ComposerInputTranslation(enabled = true, fromDefault = false, onToggle = { taps += 1 })
        }
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Your messages are translated to English in this session. Tap to turn off.")
            .assertExists()

        // On, by the hub default: its own pair.
        compose.runOnUiThread {
            state.value = ComposerInputTranslation(enabled = true, fromDefault = true, onToggle = { taps += 1 })
        }
        compose.waitForIdle()
        compose.onNodeWithContentDescription(
            "Your messages are translated to English (hub default). Tap to turn off for this session.",
        ).assertExists()
    }

    @Test
    fun `a toggle on its way waits without accepting another tap`() {
        mount(ComposerInputTranslation(enabled = true, pending = true, onToggle = { taps += 1 }))
        compose.onNodeWithContentDescription("Your messages are translated to English in this session. Tap to turn off.")
            .assertIsNotEnabled()
            .performTouchInput { click() }
        assertEquals(0, taps, "a pending chip does not toggle again")
    }

    @Test
    fun `no translation state hides the chip, as the web's undefined prop does`() {
        mount(initial = null)
        compose.onNodeWithContentDescription("Translate your messages to English in this session").assertDoesNotExist()
    }
}
