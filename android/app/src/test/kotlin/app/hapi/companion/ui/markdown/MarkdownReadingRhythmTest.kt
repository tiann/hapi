package app.hapi.companion.ui.markdown

import androidx.compose.foundation.layout.Box
import androidx.compose.material3.Surface
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7c: the reading rhythm of a markdown message, measured on the phone it is read
 * on.
 *
 * The web stacks blocks with collapsed CSS margins (10px between paragraphs, a
 * `p + ul` special case, a heading with no space under it); a browser at a desk
 * reads fine that way. A phone at arm's length does not: it wants more air
 * between paragraphs, a heading that owns its section, and a list whose items are
 * further apart than the 6px a desktop grid gives them. These are the numbers of
 * that decision ([MarkdownMetrics], [headingMetrics]), measured through the
 * bounds the layout actually produced.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class MarkdownReadingRhythmTest {

    @get:Rule val compose = createComposeRule()

    /** The device density the layout ran at, so dp can be compared with measured px. */
    private var density: Density = Density(1f)

    private fun mount(markdown: String) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                density = LocalDensity.current
                Surface { Box { Markdown(markdown) } }
            }
        }
        compose.waitForIdle()
    }

    private fun px(dp: Float): Float = with(density) { dp.dp.toPx() }

    private fun topOf(text: String): Float =
        compose.onNodeWithText(text).fetchSemanticsNode().positionInRoot.y

    private fun heightOf(text: String): Float =
        compose.onNodeWithText(text).fetchSemanticsNode().size.height.toFloat()

    /** The gap between the bottom of [above] and the top of [below]. */
    private fun gap(above: String, below: String): Float = topOf(below) - (topOf(above) + heightOf(above))

    @Test
    fun `two paragraphs are the reading gap apart`() {
        mount("First paragraph.\n\nSecond paragraph.")
        assertNear(px(MarkdownMetrics.TextGap.value), gap("First paragraph.", "Second paragraph."))
    }

    @Test
    fun `text before a list keeps the wider break`() {
        mount("Intro line.\n\n- one\n- two")
        assertNear(px(MarkdownMetrics.TextToBlockGap.value), gap("Intro line.", "one"))
    }

    @Test
    fun `a heading sits under its space above and hugs its section below`() {
        mount("Before it.\n\n## A section\n\nThe text of the section.")
        val heading = headingMetrics(2)
        // Above: the larger of the paragraph's gap and the heading's own space.
        assertNear(px(maxOf(MarkdownMetrics.TextGap.value, heading.top.value)), gap("Before it.", "A section"))
        // Below: the heading's own, smaller, bottom margin — the title belongs to
        // the paragraph it introduces instead of floating between the two.
        assertTrue(heading.bottom.value < MarkdownMetrics.TextGap.value)
        assertNear(px(heading.bottom.value), gap("A section", "The text of the section."))
    }

    @Test
    fun `headings are bigger than the body and grow with the level above it`() {
        val sizes = (1..6).map { headingFontSizeSp(it) }
        // Body reading text is 15sp; the six levels are a strict descent, and the
        // first four are larger than the body.
        assertEquals(sizes.sortedDescending(), sizes)
        assertTrue(sizes.first() >= 20f, "an h1 has to read as a title: ${sizes.first()}sp")
        assertTrue(sizes.take(3).all { it > 15f }, "h1–h3 are larger than the body: $sizes")
        assertTrue(sizes[3] >= 15f, "h4 is body size, and bolder: ${sizes[3]}sp")
        assertTrue(sizes.last() >= 13f, "an h6 is still readable: ${sizes.last()}sp")
        // The scale is relative, so a reader's larger body text takes the headings
        // with it instead of leaving them behind.
        assertTrue(headingFontSizeSp(1, bodySizeSp = 18f) > headingFontSizeSp(1, bodySizeSp = 15f))
        // The room above a heading grows with its rank, the room below stays small.
        val tops = (1..6).map { headingMetrics(it).top.value }
        assertEquals(tops.sortedDescending(), tops)
        assertTrue((1..6).all { headingMetrics(it).bottom.value <= 8f })
    }

    @Test
    fun `list items are further apart than a browser puts them`() {
        mount("- first item\n- second item")
        assertNear(px(MarkdownMetrics.ListItemGap.value), gap("first item", "second item"))
    }

    private fun assertNear(expected: Float, actual: Float) {
        assertTrue(abs(expected - actual) <= 1.5f, "expected ${expected}px but was ${actual}px")
    }
}
