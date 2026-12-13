package app.hapi.companion.feature.sessions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The session list's "Smooth list animations" switch (web
 * `hapi-smooth-list-indicators`, `useLowRateAnimation.ts`): with it on the
 * indicator breathes; with it off the dot keeps one still colour, which is the
 * web's `writePulse` without its compositor transition — the strictest power
 * saving the display page offers.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class SmoothIndicatorsTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `off holds the pulse at one colour while on breathes`() {
        var still = 1f
        var breathing = 1f
        compose.mainClock.autoAdvance = false
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                still = indicatorPulseAlpha(smooth = false)
                breathing = indicatorPulseAlpha(smooth = true)
            }
        }
        compose.mainClock.advanceTimeBy(600)
        // A still indicator is exactly its resting opacity, at every frame.
        assertEquals(1f, still)
        // The breathing one is mid-cycle: under 1, never under half.
        assertTrue(breathing < 1f, "the smooth indicator breathes: was $breathing")
        assertTrue(breathing >= 0.5f, "the pulse bottoms out at half opacity: was $breathing")
        compose.mainClock.advanceTimeBy(600)
        assertEquals(1f, still)
        assertTrue(breathing < 1f)
    }
}