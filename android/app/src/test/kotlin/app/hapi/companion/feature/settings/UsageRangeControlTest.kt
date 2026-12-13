package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6w C — the usage range is a radio group, not a row of buttons.
 *
 * The web's control is `role="radiogroup"` with a roving `tabIndex` and
 * `useRovingRadioGroup` answering the arrows, Home and End. Android drew three
 * `Role.RadioButton` boxes with no group around them and no key handling: a
 * reader heard three buttons that happened to be exclusive, and a keyboard (or
 * a D-pad) could not walk them. Now one
 * [androidx.compose.foundation.selection.selectableGroup] holds the three, and
 * the arrows, Home and End move the selection **and** the focus, so the next key
 * lands where the eye already is.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class UsageRangeControlTest {
    @get:Rule val compose = createComposeRule()

    private val chosen = mutableStateOf(UsageRange.SEVEN_DAYS)

    private fun showControl() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                UsageRangeControl(selected = chosen.value, onSelect = { chosen.value = it })
            }
        }
    }

    @Test
    fun `the three ranges are one group`() {
        showControl()
        compose.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.SelectableGroup), useUnmergedTree = true)
            .assertCountEquals(1)
        compose.onNodeWithTag("usage-range-7d").assertIsSelected()
        compose.onNodeWithTag("usage-range-30d").assertIsNotSelected()
        compose.onNodeWithTag("usage-range-all").assertIsNotSelected()
    }

    @Test
    fun `a tap picks a range as it always did`() {
        showControl()
        compose.onNodeWithTag("usage-range-all").performClick()
        compose.onNodeWithTag("usage-range-all").assertIsSelected()
        assertEquals(UsageRange.ALL, chosen.value)
    }

    @Test
    fun `the keyboard walk is the group's own, pinned without a window`() {
        // Robolectric grants no window focus, so a key cannot be pressed at a node here:
        // the walk — which key moves where, and the selection following it — is pinned by
        // `SettingsRovingTargetTest`, and the option it lands on asks for the focus. What
        // this test can see is that each option is a focusable stop of one collection.
        showControl()
        compose.onNodeWithTag("usage-range-7d").assertIsSelected()
        // Every option is a radio button that can be handed the focus — which is what an
        // arrow-key move asks of the option it lands on.
        for (tag in listOf("usage-range-7d", "usage-range-30d", "usage-range-all")) {
            compose.onNodeWithTag(tag).assert(SemanticsMatcher.keyIsDefined(SemanticsActions.RequestFocus))
            compose.onNodeWithTag(tag).assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton))
        }
    }
}
