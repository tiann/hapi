package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import org.junit.Rule
import kotlin.test.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7c: an inset that is read where the box is measured, not where the page is
 * written — and what that saves.
 *
 * Everything above the thread can change height while the reader watches: a
 * notice strip appears, the session-status fold opens, the header grows a
 * metadata line when the device turns. Read in composition, each of those
 * invalidates the page that owns the number — header, notices, transcript,
 * composer, overlays — once per frame of an animation. Read in the layout pass,
 * the same change only re-measures and re-places what is below it.
 *
 * The counter is the measurement: it belongs to the surface that owns the inset
 * and counts how many times that surface was composed.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class DeferredInsetTest {

    @get:Rule val compose = createComposeRule()

    private var pageCompositions = 0
    private val inset = mutableIntStateOf(0)
    private var density = Density(1f)

    /** The page: the thing that pays for a composition-time read. */
    @Composable
    private fun Page(useDeferredInset: Boolean) {
        pageCompositions += 1
        if (useDeferredInset) {
            Box(Modifier.topInset { inset.intValue }.fillMaxSize()) {
                Box(Modifier.size(8.dp).testTag("content"))
            }
        } else {
            // The control: the same number, read while composing — which is what
            // `padding(top = …)` did on the chat screen.
            Box(Modifier.padding(top = inset.intValue.dp).fillMaxSize()) {
                Box(Modifier.size(8.dp).testTag("content"))
            }
        }
    }

    private fun mount(useDeferredInset: Boolean) {
        pageCompositions = 0
        inset.intValue = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                density = LocalDensity.current
                Surface { Page(useDeferredInset) }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `a deferred inset moves the content without recomposing the page`() {
        mount(useDeferredInset = true)
        val settled = pageCompositions
        assertEquals(0f, topOfContent())

        inset.intValue = 48
        compose.waitForIdle()

        assertEquals(48f, topOfContent(), "the content is 48px down")
        assertEquals(settled, pageCompositions, "the page must not recompose for its own inset")
    }

    @Test
    fun `the composition-time read is what costs the page`() {
        // The control: the same page, the same number, read while composing. This
        // is what `padding(top = …)` did on every notice and every fold frame.
        mount(useDeferredInset = false)
        val settled = pageCompositions

        inset.intValue = 48
        compose.waitForIdle()

        assertEquals(px(48), topOfContent(), "the same 48dp, in pixels")
        assertEquals(settled + 1, pageCompositions, "a composition-time read repaints the whole page")
    }

    private fun topOfContent(): Float =
        compose.onNodeWithTag("content").fetchSemanticsNode().positionInRoot.y

    private fun px(dp: Int): Float = with(density) { dp.dp.toPx() }
}
