package app.hapi.companion.feature.terminal

import android.app.Application
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The terminal's two segmented controls (web `terminal.tsx:695-705` the input mode, `788-798` the
 * direct key pages, both `aria-pressed` buttons of a `role="group"`): here each option is a tab of
 * its group, so a reader hears what it is and which one is showing — the filled look says neither.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class TerminalSegmentedSemanticsTest {
    @get:Rule val compose = createComposeRule()

    private fun mount() {
        val state = mutableStateOf(
            TerminalUiState(
                status = TerminalStatus.Connected,
                session = TerminalSessionUi(loaded = true, active = true),
                snapshot = TerminalEmulator().snapshot(),
                fontSizeSp = 13,
            ),
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalInputArea(state.value, onWrite = {})
            }
        }
        compose.waitForIdle()
    }

    private fun assertTab(label: String, selected: Boolean) {
        val node = compose.onNodeWithText(label).assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab))
        if (selected) node.assertIsSelected() else node.assertIsNotSelected()
    }

    @Test
    fun `the input mode's options are tabs, and only the showing one is selected`() {
        mount()
        assertTab("Command", selected = true)
        assertTab("Direct", selected = false)

        compose.onNodeWithText("Direct").performClick()
        compose.waitForIdle()
        assertTab("Command", selected = false)
        assertTab("Direct", selected = true)
    }

    @Test
    fun `the direct key pages are tabs, and the chosen page is the selected one`() {
        mount()
        compose.onNodeWithText("Direct").performClick()
        compose.waitForIdle()
        assertTab("Control", selected = true)
        assertTab("Navigation", selected = false)
        assertTab("Shell", selected = false)
        assertTab("Symbols", selected = false)

        compose.onNodeWithText("Shell").performClick()
        compose.waitForIdle()
        assertTab("Control", selected = false)
        assertTab("Shell", selected = true)
    }
}
