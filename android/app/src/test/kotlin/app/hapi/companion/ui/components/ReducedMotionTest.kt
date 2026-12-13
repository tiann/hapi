package app.hapi.companion.ui.components

import android.content.Context
import android.provider.Settings
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.core.app.ApplicationProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue
import org.junit.After
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6f: what the app does when the device asks for reduced motion ("Remove
 * animations" in the accessibility settings, or an animator duration scale of
 * 0) — page pushes land in one frame, a dialog is born at full size, and no
 * endless transition is ever created, so spinners and pulses hold their
 * resting frame instead of ticking behind the user's back.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class ReducedMotionTest {
    @get:Rule val compose = createComposeRule()
    private val context: Context = ApplicationProvider.getApplicationContext()

    private fun setAnimatorScale(scale: Float) {
        Settings.Global.putFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, scale)
    }

    @After
    fun restoreAnimatorScale() {
        setAnimatorScale(1f)
    }

    @Test
    fun `an animator duration scale of zero is the device asking for reduced motion`() {
        var reduced: Boolean? = null
        setAnimatorScale(0f)
        compose.setContent { reduced = rememberReducedMotion() }
        compose.waitForIdle()
        assertEquals(true, reduced)
    }

    @Test
    fun `an animator duration scale of one is the device allowing motion`() {
        var reduced: Boolean? = null
        setAnimatorScale(1f)
        compose.setContent { reduced = rememberReducedMotion() }
        compose.waitForIdle()
        assertEquals(false, reduced)
    }

    @Test
    fun `an ancestor may provide the answer without any device setting`() {
        var reduced: Boolean? = null
        compose.setContent {
            CompositionLocalProvider(LocalReducedMotion provides true) {
                reduced = rememberReducedMotion()
            }
        }
        compose.waitForIdle()
        assertEquals(true, reduced)
    }

    @Test
    fun `a push a pop and a popup are one frame under reduced motion`() {
        assertSame(EnterTransition.None, HapiMotion.pushEnter(reduced = true))
        assertSame(ExitTransition.None, HapiMotion.pushExit(reduced = true))
        assertSame(EnterTransition.None, HapiMotion.popEnter(reduced = true))
        assertSame(ExitTransition.None, HapiMotion.popExit(reduced = true))
        // Kept as they were with motion allowed: slides, and a spring for popups.
        assertTrue(!HapiMotion.pageOffsetSpec(reduced = false).equals(HapiMotion.pageOffsetSpec(reduced = true)))
        assertTrue(!HapiMotion.popupScaleSpec(reduced = false).equals(HapiMotion.popupScaleSpec(reduced = true)))
    }

    @Test
    fun `a dialog is at its full size on the first frame under reduced motion`() {
        compose.mainClock.autoAdvance = false
        val scales = mutableListOf<Float>()
        compose.setContent {
            CompositionLocalProvider(LocalReducedMotion provides true) {
                scales += rememberIosPopupScale()
            }
        }
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()
        assertEquals(listOf(1f), scales.distinct(), "the popup must not be caught mid-spring: $scales")
    }

    @Test
    fun `a dialog springs from its initial scale when motion is allowed`() {
        compose.mainClock.autoAdvance = false
        val scales = mutableListOf<Float>()
        compose.setContent {
            CompositionLocalProvider(LocalReducedMotion provides false) {
                scales += rememberIosPopupScale()
            }
        }
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()
        assertTrue(scales.first() < 1f, "the first frame is the spring's start: $scales")
    }

    @Test
    fun `the endless loops hold their resting frame and never tick under reduced motion`() {
        val samples = mutableListOf<Float>()
        compose.mainClock.autoAdvance = false
        compose.setContent {
            CompositionLocalProvider(LocalReducedMotion provides true) {
                samples += rememberSpinnerTurns(label = "test-spin")
                samples += rememberPulseAlpha(label = "test-pulse")
                samples += rememberLoopFraction(label = "test-loop", periodMillis = 1_000)
            }
        }
        compose.mainClock.advanceTimeBy(3_000)
        // No transition was created, so no frame invalidated the composition:
        // every sample is a resting value (0f for a turn and for a loop, 1f for
        // a pulse) and none of them ever changed.
        assertEquals(listOf(0f, 1f, 0f), samples, "a turn at 0, a pulse at 1, a loop at 0: $samples")
    }

    @Test
    fun `the same loops move while motion is allowed`() {
        // The control for the test above: without the gate, the same clock
        // advances the same animations, so the composition does recompose.
        val samples = mutableListOf<Float>()
        compose.mainClock.autoAdvance = false
        compose.setContent {
            CompositionLocalProvider(LocalReducedMotion provides false) {
                samples += rememberSpinnerTurns(label = "control-spin")
            }
        }
        compose.mainClock.advanceTimeBy(500)
        assertTrue(samples.size > 1, "a running spin recomposes each frame: $samples")
        assertTrue(samples.distinct().size > 1, "a running spin does move: $samples")
        assertFalse(samples.all { it == 0f })
    }
}
