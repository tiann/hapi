package app.hapi.companion.ui.components

import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.catalog.AgentFlavor
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Every flavor in [AgentFlavor.KNOWN] must have a brand mark matching
 * `web/src/components/AgentFlavorIcon.tsx`, never falling back to the "Un"
 * placeholder badge.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class AgentFlavorIconTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `every known protocol flavor has a dedicated icon`() {
        val known = AgentFlavor.KNOWN.map { it.id }.toSet()
        val missing = known - KNOWN_ICON_FLAVORS
        assertTrue(missing.isEmpty(), "Flavors missing icons in AgentFlavorIcon: $missing")
        assertEquals(known, KNOWN_ICON_FLAVORS)
    }

    @Test
    fun `known flavors render without the Un fallback and unknown renders Un`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                AgentFlavor.KNOWN.forEach { flavor -> AgentFlavorIcon(flavor.id) }
            }
        }
        compose.waitForIdle()
        compose.onAllNodesWithText("Un").assertCountEquals(0)
    }

    @Test
    fun `unknown or blank flavors render the Un fallback`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                AgentFlavorIcon("mystery-agent")
            }
        }
        compose.waitForIdle()
        compose.onAllNodesWithText("Un").assertCountEquals(1)
    }
}
