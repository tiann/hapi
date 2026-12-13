package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.fillMaxSize
import app.hapi.companion.ui.markdown.CodeBlock
import app.hapi.companion.ui.markdown.CodeWrapState
import app.hapi.companion.ui.markdown.LocalCodeWrap
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P6x: a wrapped code block keeps its line-number gutter. The wrap branch
 * draws one row per source line — its number beside that line's first visual
 * row — instead of one soft-wrapping text with no numbers at all, so a long
 * line that takes three visual rows does not push the numbers below it out of
 * step with their code.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h1600dp-xxhdpi")
class CodeBlockWrapGutterTest {

    @get:Rule val compose = createComposeRule()

    /** Three lines, the middle one far wider than the block. */
    private val code = "val a = 1\nval middle = \"" + "x".repeat(240) + "\"\nval b = 3"

    private fun show(wrap: Boolean, source: String = code) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    CompositionLocalProvider(LocalCodeWrap provides CodeWrapState(wrap = wrap, onToggle = {})) {
                        Box(Modifier.width(180.dp)) { CodeBlock(source, "kotlin", Modifier.testTag("block")) }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun gutters(): List<DpRect> =
        compose.onAllNodesWithTag("code-gutter", useUnmergedTree = true).fetchSemanticsNodes().map { it.boundsInRoot.dpRect() }

    private fun gutterNumbers(): List<String> =
        compose.onAllNodesWithTag("code-gutter", useUnmergedTree = true).fetchSemanticsNodes()
            .map { node -> node.config.getOrNull(SemanticsProperties.Text)?.joinToString("") { it.text }.orEmpty() }

    /** The code cell showing [text] — its own line when wrapping, the whole block when it scrolls. */
    private fun codeLine(text: String, substring: Boolean = false): DpRect =
        compose.onAllNodes(hasText(text, substring = substring), useUnmergedTree = true)
            .fetchSemanticsNodes().single().boundsInRoot.dpRect()

    @Test
    fun `a wrapped block keeps one numbered gutter cell per source line`() {
        show(wrap = true)

        // Three source lines, three gutter cells — the wrap branch used to draw
        // no gutter at all.
        assertEquals(listOf("1", "2", "3"), gutterNumbers())
    }

    @Test
    fun `each wrapped line's number sits beside that line, not beside the block`() {
        show(wrap = true)

        val gutters = gutters()
        assertEquals(3, gutters.size)
        val first = codeLine("val a = 1")
        val middle = codeLine(code.lines()[1])
        val last = codeLine("val b = 3")

        // One Row per line: every number starts on its own line's first row.
        for ((index, gutter) in gutters.withIndex()) {
            assertNear(listOf(first, middle, last)[index].top, gutter.top, "gutter ${index + 1} starts on its line")
        }
        // …and the line between them did wrap: its code cell is taller than one
        // line box while its own gutter cell is exactly one.
        assertTrue(
            middle.h().value > gutters[1].h().value * 1.5f,
            "the long line wraps inside its row: code ${middle.h()}, gutter ${gutters[1].h()}",
        )
        // The number after it is still beside ITS code — the drift the
        // two-column layout produced (numbers advancing one line per visual row).
        assertTrue(last.top.value > middle.bottom.value - gutters[1].h().value, "the third line starts below the first row of the second")
    }

    @Test
    fun `the unwrapped path still draws the single gutter column`() {
        show(wrap = false)

        // Unchanged behaviour: one gutter text with every number, scrolling
        // horizontally with the code.
        assertEquals(1, gutters().size)
        assertEquals("1\n2\n3", gutterNumbers().single())
        val gutter = gutters().single()
        // One soft-wrapping text for the whole block, so its node carries all
        // three lines; only its box matters here.
        val block = codeLine("val a = 1", substring = true)
        assertNear(block.left, gutter.right + 16.dp, "the code 16px after the gutter")
        assertTrue(abs(gutter.w().value - (7.2.dp * 3 + 24.dp).value) < 0.5f, "three digits and 12px at either side: ${gutter.w()}")
    }

    private fun androidx.compose.ui.geometry.Rect.dpRect(): DpRect = with(compose.density) {
        DpRect(left.toDp(), top.toDp(), right.toDp(), bottom.toDp())
    }

    private fun DpRect.h() = bottom - top
    private fun androidx.compose.ui.unit.DpRect.w() = right - left

    private fun assertNear(expected: androidx.compose.ui.unit.Dp, actual: androidx.compose.ui.unit.Dp, what: String) {
        val tolerance = with(compose.density) { (1f / density).dp }
        assertTrue(abs(expected.value - actual.value) <= tolerance.value, "$what: expected $expected, was $actual")
    }
}
