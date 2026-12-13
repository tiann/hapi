package app.hapi.companion.ui.components

import androidx.compose.foundation.LocalOverscrollFactory
import androidx.compose.foundation.OverscrollFactory
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.JumpToLatestButton
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class HapiMotionTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `HapiTheme disables stretch overscroll across light dark and oled`() {
        // Outside HapiTheme the platform factory is installed; inside, at every scheme, none is.
        var outside: OverscrollFactory? = null
        val inside = arrayOfNulls<OverscrollFactory?>(3)
        compose.setContent {
            outside = LocalOverscrollFactory.current
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                inside[0] = LocalOverscrollFactory.current
                HapiTheme(darkTheme = true, dynamicColor = false, oled = false) {
                    inside[1] = LocalOverscrollFactory.current
                    HapiTheme(darkTheme = true, dynamicColor = false, oled = true) {
                        inside[2] = LocalOverscrollFactory.current
                    }
                }
            }
        }
        compose.waitForIdle()
        assertNotNull(outside, "the platform's stretch overscroll is the default outside HapiTheme")
        for ((index, factory) in inside.withIndex()) {
            assertNull(factory, "no overscroll effect inside HapiTheme (scheme #$index)")
        }
    }

    @Test
    fun `page transitions slide horizontally and never fade`() {
        val transitions = listOf(
            "pushEnter" to HapiMotion.pushEnter().toString(),
            "pushExit" to HapiMotion.pushExit().toString(),
            "popEnter" to HapiMotion.popEnter().toString(),
            "popExit" to HapiMotion.popExit().toString(),
        )
        for ((name, desc) in transitions) {
            assertTrue(desc.contains("Slide - Slide("), "$name must slide: $desc")
            assertTrue(desc.contains("Fade - null"), "$name must not fade: $desc")
            assertTrue(desc.contains("Scale - null"), "$name must not scale: $desc")
        }
    }

    @Test
    fun `jump to latest button is a round icon button without a text label`() {
        var clicks = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                JumpToLatestButton(jumping = false, onClick = { clicks++ })
            }
        }
        compose.waitForIdle()
        val node = compose.onNodeWithTag("chat-latest")
        node.assertIsDisplayed()
            .assertWidthIsEqualTo(40.dp)
            .assertHeightIsEqualTo(40.dp)
            .performClick()
        assertEquals(1, clicks)
        compose.onNodeWithContentDescription("Scroll to bottom").assertExists()
        compose.onAllNodesWithText("Scroll to bottom").assertCountEquals(0)
    }

    @Test
    fun `jump to latest button disables taps while jumping`() {
        var clicks = 0
        compose.setContent {
            HapiTheme(darkTheme = true, dynamicColor = false) {
                JumpToLatestButton(jumping = true, onClick = { clicks++ })
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("chat-latest").assertIsDisplayed().assertIsNotEnabled().performTouchInput { click() }
        assertEquals(0, clicks)
    }
}
