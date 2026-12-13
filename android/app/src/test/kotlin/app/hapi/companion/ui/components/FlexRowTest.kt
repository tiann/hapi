package app.hapi.companion.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.specimens.Specimen
import app.hapi.companion.specimens.SpecimenTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * [FlexRow] laid out the way a CSS flex row is (measured against the web's
 * `SystemStatusLine`, whose emoji, text and time sit in one `inline-flex`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class FlexRowTest {
    @get:Rule val compose = createComposeRule()

    private val line = TextStyle(fontSize = 12.sp, lineHeight = 16.sp)
    private val time = TextStyle(fontSize = 10.sp)
    private val long = "recap: Was refactoring the SSE reconnect loop; next step is wiring the jittered backoff into useSSE."

    private fun rect(tag: String): DpRect = with(compose.density) {
        val node = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode()
        DpRect(node.boundsInRoot.left.toDp(), node.boundsInRoot.top.toDp(), node.boundsInRoot.right.toDp(), node.boundsInRoot.bottom.toDp())
    }

    private fun width(tag: String) = rect(tag).let { it.right - it.left }

    private fun centerY(tag: String) = rect(tag).let { (it.top + it.bottom) / 2 }

    @Test fun `a long text gives up its width and the rest keep theirs`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 0.dp) {
                Column {
                    FlexRow(Modifier.width(341.dp).testTag("row"), gap = 4.dp) {
                        Box(Modifier.width(15.dp).height(16.dp).noShrink().testTag("icon"))
                        Text(long, style = line, modifier = Modifier.testTag("text"))
                        Text("08:14", style = time, modifier = Modifier.noShrink().testTag("clock"))
                    }
                    Text("08:14", style = time, modifier = Modifier.testTag("clock-alone"))
                    Text(long, style = line, softWrap = false, modifier = Modifier.testTag("text-unwrapped"))
                }
            }
        }
        compose.waitForIdle()
        val row = rect("row")
        val icon = rect("icon")
        val text = rect("text")
        val clock = rect("clock")
        // As wide as it is allowed, the time still as wide as its own text.
        assertEquals(341.dp, row.right - row.left)
        assertEquals(width("clock-alone"), clock.right - clock.left)
        assertEquals(row.right, clock.right)
        // The text took what was left: between the emoji and the time.
        assertEquals(icon.right + 4.dp, text.left)
        assertEquals(text.right + 4.dp, clock.left)
        assertTrue(width("text-unwrapped") > text.right - text.left)
        assertTrue(text.bottom - text.top > 16.dp, "the text wraps rather than being cut")
        // …and everything is centred on the row (to the pixel: positions are whole).
        with(compose.density) {
            for (tag in listOf("icon", "text", "clock")) {
                assertTrue(kotlin.math.abs(centerY(tag).value - centerY("row").value) < 0.5.dp.value / 3, tag)
            }
        }
    }

    @Test fun `a row is only as wide as its items`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 0.dp) {
                Column {
                    FlexRow(Modifier.width(341.dp).testTag("row"), gap = 6.dp) {
                        Text("Context compacted", style = line, modifier = Modifier.testTag("one"))
                        Text("08:08", style = time, modifier = Modifier.noShrink().testTag("two"))
                    }
                    Text("Context compacted", style = line, modifier = Modifier.testTag("one-alone"))
                    Text("08:08", style = time, modifier = Modifier.testTag("two-alone"))
                }
            }
        }
        compose.waitForIdle()
        assertEquals(width("one-alone") + 6.dp + width("two-alone"), width("row"))
        assertEquals(rect("row").right, rect("two").right)
    }

    @Test fun `what is left over goes in front of the item that asks for it`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 0.dp) {
                FlexRow(Modifier.width(357.dp).testTag("row"), gap = 6.dp, fill = true) {
                    Text("Context compacted", style = line, modifier = Modifier.testTag("title"))
                    Box(Modifier.size(14.dp).noShrink().autoStart().testTag("chevron"))
                }
            }
        }
        compose.waitForIdle()
        assertEquals(357.dp, width("row"))
        assertEquals(rect("row").left, rect("title").left)
        assertEquals(rect("row").right, rect("chevron").right)
        assertTrue(rect("chevron").left - rect("title").right > 6.dp)
    }

    @Test fun `a shrunk item stops at the width of its longest word`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 0.dp) {
                Column {
                    FlexRow(Modifier.width(200.dp).testTag("row")) {
                        Box(Modifier.width(190.dp).height(16.dp).noShrink().testTag("fixed"))
                        Text("supercalifragilistic", style = line, modifier = Modifier.testTag("word"))
                    }
                    Text("supercalifragilistic", style = line, modifier = Modifier.testTag("word-alone"))
                }
            }
        }
        compose.waitForIdle()
        assertEquals(190.dp, width("fixed"))
        assertEquals(width("word-alone"), width("word"))
        assertEquals(rect("fixed").right, rect("word").left)
    }
}
