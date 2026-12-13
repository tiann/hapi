package app.hapi.companion.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Surface
import androidx.compose.material3.Text as MaterialText
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * A line with Chinese in it is as tall, and its text sits as high, as the same
 * line with nothing but Latin letters — the browser's rule for `line-height`
 * (see [Text]). Positions are device px; the layout is xxhdpi, in a window
 * tall enough for every text of a test to be measured whole.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h6000dp-xxhdpi")
class HapiTextTest {
    @get:Rule val compose = createComposeRule()


    private val latin = "Inspect package.json"
    private val chinese = "检查 package.json"
    private val arrow = "145,000 → ~12,000 tokens"

    private val whole = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None)
    private val styles = listOf(
        "caption 12/16" to HapiTypography.caption,
        "caption, whole boxes" to HapiTypography.caption.copy(lineHeightStyle = whole),
        "title 14/17.5" to TextStyle(fontSize = 14.sp, lineHeight = 17.5.sp, fontWeight = FontWeight.Medium),
        "row title 15/20" to HapiTypography.rowTitle,
        "row subtitle 13/18" to HapiTypography.rowSubtitle,
        "badge 11/16" to TextStyle(fontSize = 11.sp, lineHeight = 16.sp),
        "body 15/28" to HapiTypography.body,
        "code 14/20" to HapiTypography.code,
    )

    private class Item(
        val text: AnnotatedString,
        val style: TextStyle,
        val modifier: Modifier = Modifier,
        /** Material's own `Text`, to compare against. */
        val material: Boolean = false,
    )

    private class Laid(val height: Int, val baseline: Int)

    /**
     * Lays the items out one under another (one `setContent` per test) and
     * returns each one's height and its first baseline measured from its own
     * top.
     */
    private fun laidOut(items: List<Item>): List<Laid> {
        val placements = arrayOfNulls<Placement>(items.size)
        val results = arrayOfNulls<TextLayoutResult>(items.size)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    Column {
                        items.forEachIndexed { index, item ->
                            CompositionLocalProvider(LocalLineBoxesObservedAs provides index, LocalLineBoxesObserver provides { which, placement ->
                                placements[which as Int] = placement
                            }) {
                                Box(Modifier.fillMaxWidth()) {
                                    val tag = Modifier.testTag("item-$index")
                                    if (item.material) {
                                        MaterialText(item.text, tag.then(item.modifier), style = item.style, onTextLayout = { results[index] = it })
                                    } else {
                                        Text(item.text, tag.then(item.modifier), style = item.style, onTextLayout = { results[index] = it })
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        return items.indices.map { index ->
            val node = compose.onNodeWithTag("item-$index", useUnmergedTree = true)
            node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { action ->
                val collected = mutableListOf<TextLayoutResult>()
                action(collected)
                collected.firstOrNull()?.let { results[index] = it }
            }
            val moved = placements.getOrNull(index)?.top ?: 0
            Laid(height = node.fetchSemanticsNode().size.height, baseline = moved + results[index]!!.getLineBaseline(0).toInt())
        }
    }

    private fun item(text: String, style: TextStyle, modifier: Modifier = Modifier, material: Boolean = false) =
        Item(AnnotatedString(text), style, modifier, material)

    @Test fun `a line with Chinese or an arrow is as tall as one with Latin letters`() {
        val items = styles.flatMap { (_, style) -> listOf(item(latin, style), item(chinese, style), item(arrow, style)) }
        val laid = laidOut(items)
        styles.indices.forEach { s ->
            val name = styles[s].first
            val reference = laid[s * 3]
            for (k in 1..2) {
                assertEquals(reference.height, laid[s * 3 + k].height, "$name: height of ${items[s * 3 + k].text.text}")
                assertEquals(reference.baseline, laid[s * 3 + k].baseline, "$name: baseline of ${items[s * 3 + k].text.text}")
            }
        }
    }

    @Test fun `a paragraph keeps one step between its lines whatever each line is written in`() {
        val same = "第一行 first\n第二行 second\n第三行 third"
        val mixed = "第一行 first\nSecond 第二行 line\n第三行 third"
        val laid = laidOut(styles.flatMap { (_, style) -> listOf(item(same, style), item(mixed, style)) })
        styles.indices.forEach { s ->
            val name = styles[s].first
            assertEquals(laid[s * 2].height, laid[s * 2 + 1].height, "$name: height")
            assertEquals(laid[s * 2].baseline, laid[s * 2 + 1].baseline, "$name: baseline")
        }
    }

    @Test fun `Latin text sits where Material's Text puts it`() {
        val texts = listOf(latin, "one two three\nfour five")
        val laid = laidOut(styles.flatMap { (_, style) -> texts.flatMap { text -> listOf(item(text, style), item(text, style, material = true)) } })
        styles.indices.forEach { s ->
            val name = styles[s].first
            texts.indices.forEach { t ->
                val ours = laid[s * 4 + t * 2]
                val theirs = laid[s * 4 + t * 2 + 1]
                assertEquals(theirs.height, ours.height, "$name: height of ${texts[t]}")
                assertEquals(theirs.baseline, ours.baseline, "$name: baseline of ${texts[t]}")
            }
        }
    }

    /** `leading-none` and the like: the font's own box is taller than the line. */
    private val shortLines =
        listOf(
            "time 10/10" to TextStyle(fontSize = 10.sp, lineHeight = 10.sp),
            "11/11" to HapiTypography.scale.labelSmall.copy(fontSize = 11.sp, lineHeight = 11.sp, letterSpacing = 0.sp),
        )

    @Test fun `a line-height under the font's own height is the box of one line`() {
        val laid = laidOut(shortLines.flatMap { (_, style) -> listOf(item(latin, style), item(chinese, style), item(latin, style, material = true)) })
        shortLines.indices.forEach { s ->
            val (name, style) = shortLines[s]
            val line = (style.lineHeight.value * 3).toInt()
            val ours = laid[s * 3]
            val theirs = laid[s * 3 + 2]
            assertEquals(line, ours.height, "$name: one line is the line-height")
            assertEquals(ours.baseline, laid[s * 3 + 1].baseline, "$name: baseline")
            // The font's box, centred on the line.
            assertEquals(theirs.baseline + (line - theirs.height) / 2, ours.baseline, "$name: baseline")
        }
    }

    @Test fun `several lines under the font's own height keep the step Compose gives them`() {
        val style = shortLines.first().second
        val (ours, theirs) = laidOut(listOf(item("one two three\nfour five", style), item("one two three\nfour five", style, material = true)))
        assertEquals(theirs.height, ours.height, "height")
        assertEquals(theirs.baseline, ours.baseline, "baseline")
    }

    @Test fun `text given a height of its own keeps it and only moves`() {
        val style = HapiTypography.caption
        val (reference, laid) = laidOut(
            listOf(item(latin, style, Modifier.height(40.dp)), item(chinese, style, Modifier.height(40.dp))),
        )
        assertEquals(120, laid.height, "height")
        assertEquals(reference.baseline, laid.baseline, "baseline")
    }

    @Test fun `spans that change a size are left alone`() {
        val style = HapiTypography.caption
        val styled = buildAnnotatedString { append("检查 "); withStyle(SpanStyle(fontSize = 20.sp)) { append("big") } }
        val (ours, theirs) = laidOut(listOf(Item(styled, style), Item(styled, style, material = true)))
        assertEquals(theirs.height, ours.height, "height")
        assertEquals(theirs.baseline, ours.baseline, "baseline")
    }
}
