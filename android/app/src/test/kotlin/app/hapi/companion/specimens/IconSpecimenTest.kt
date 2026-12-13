package app.hapi.companion.specimens

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import android.view.View
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.webIcon
import app.hapi.companion.ui.theme.HapiTheme
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The web client's icons as Android draws them ([HapiIcons]): a sheet of all
 * of them, and a probe that a stroke is a stroke and a fill is a fill. Fake
 * data, no hub; see `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class IconSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun sheetLight() = sheet("icons", SpecimenTheme.Light)
    @Test fun sheetDark() = sheet("icons", SpecimenTheme.Dark)

    @Test fun aStrokePaintsOnlyItsLineAndAFillItsInside() {
        // Three of the web's icons on the probe color, side by side.
        show(SpecimenTheme.Light) {
            Row {
                Probe("arrow") { Icon(HapiIcons.ArrowLeft, null, Modifier.size(24.dp), tint = Color.Black) }
                Probe("stop") { Icon(HapiIcons.Stop, null, Modifier.size(24.dp), tint = Color.Black) }
                Probe("pin") { Icon(HapiIcons.PinnedSection, null, Modifier.size(24.dp), tint = Color.Black) }
            }
        }

        // ArrowLeftIcon: a horizontal line and a chevron, stroked at 2. (10, 10)
        // lies inside the chevron's angle but on no line; (12, 12) is on the line.
        val arrow = probe("arrow")
        assertEquals(Probe, arrow.px(10f), "inside the chevron, off the line")
        assertTrue(arrow.px(12f).dark(), "on the line")
        assertTrue(arrow.px(8.5f, 8.5f).dark(), "on the chevron's arm")

        // StopIcon: a filled rounded square from 6 to 18.
        val stop = probe("stop")
        assertTrue(stop.px(12f).dark(), "filled inside")
        assertTrue(stop.px(7f, 12f).dark(), "filled near its edge")
        assertEquals(Probe, stop.px(4f), "outside the square")
        assertEquals(Probe, stop.px(6.1f, 6.1f), "outside the rounded corner")

        // PinnedSectionIcon: a filled pin over a stroked stem and base line.
        val pin = probe("pin")
        assertTrue(pin.px(12f, 3f).dark(), "the pin's head is filled")
        assertTrue(pin.px(12f, 19f).dark(), "its stem is stroked")
        assertEquals(Probe, pin.px(17f, 20.5f), "beside the stem, below the base line")
    }

    /** A 24dp box on the probe color, [tag]ged; captured on its own by [probe]. */
    @Composable
    private fun Probe(tag: String, content: @Composable () -> Unit) {
        Box(Modifier.size(24.dp).testTag(tag).background(Color(Probe)), contentAlignment = Alignment.Center) { content() }
    }

    private class Pixels(private val argb: IntArray, private val width: Int) {
        /** The pixel at (x, y) of the 24-unit viewport; 3 px to a unit. */
        fun px(x: Float, y: Float = x): Int = argb[(y * 3f).toInt() * width + (x * 3f).toInt()]
    }

    /** The view the composition lives in; read by [show]. */
    private lateinit var view: View

    /** The pixels of the [tag]ged probe, as this run composes them; a recording run also saves them next to the specimens. */
    private fun probe(tag: String): Pixels {
        compose.onNodeWithTag(tag).captureRoboImage("build/outputs/roborazzi/specimens/icon-probe-$tag.png")
        val bitmap = compose.pixelsOf(view, tag)
        assertEquals(72, bitmap.width)
        assertEquals(72, bitmap.height)
        return Pixels(IntArray(72 * 72).also { bitmap.getPixels(it, 0, 72, 0, 0, 72, 72) }, 72)
    }

    /** Painted through, in the icon's black. */
    private fun Int.dark(): Boolean = Color(this).let { it.alpha > 0.9f && it.red < 0.2f && it.green < 0.2f && it.blue < 0.2f }

    private fun sheet(name: String, theme: SpecimenTheme) {
        show(theme) {
            Surface(color = MaterialTheme.colorScheme.background) {
                Column(Modifier.fillMaxWidth().padding(12.dp)) {
                    HapiIcons.specs.entries.chunked(6).forEach { row ->
                        Row(Modifier.fillMaxWidth()) {
                            row.forEach { (id, spec) ->
                                Column(
                                    Modifier.weight(1f).padding(vertical = 6.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                ) {
                                    Image(webIcon(spec), null, Modifier.size(24.dp))
                                    Text(id.removePrefix("tool-"), fontSize = 8.sp, lineHeight = 10.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                            repeat(6 - row.size) { Box(Modifier.weight(1f)) }
                        }
                    }
                }
            }
        }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun show(theme: SpecimenTheme, content: @Composable () -> Unit) {
        compose.setContent {
            view = LocalView.current
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) { content() }
        }
        compose.waitForIdle()
    }

    private companion object {
        /** A color no icon and no theme uses, to tell "not painted" from "painted" (ARGB). */
        const val Probe: Int = 0xFFFF00FF.toInt()

    }
}
