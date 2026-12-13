package app.hapi.companion.specimens

import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.ComposeContentTestRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import com.github.takahirom.roborazzi.captureRoboImage
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Deterministic visual specimens (fake data, no hub): the Android analogue of
 * the iOS `TypographySnapshotTests` captures. Plain `testDebugUnitTest` runs
 * compose every specimen as a smoke test; images are only written by
 * `./gradlew :app:recordRoborazziDebug`, into `app/build/outputs/roborazzi/`.
 * They are review aids, not committed goldens or store screenshots.
 */
internal enum class SpecimenTheme(val dark: Boolean, val oled: Boolean) {
    Light(dark = false, oled = false),
    Dark(dark = true, oled = false),
    Oled(dark = true, oled = true),
}

/**
 * Phone-width canvas (Pixel 8 / 412dp). [margins] defaults to 16dp; the
 * transcript's own box is 12dp (the web's `p-3`), with 4dp more inside every
 * row but the user's bubble.
 */
@Composable
internal fun Specimen(theme: SpecimenTheme, margins: Dp = 16.dp, content: @Composable () -> Unit) {
    HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
        Surface(color = MaterialTheme.colorScheme.background) {
            Box(Modifier.width(412.dp).padding(horizontal = margins, vertical = 20.dp)) {
                Column { content() }
            }
        }
    }
}

internal fun ComposeContentTestRule.captureSpecimen(name: String, theme: SpecimenTheme) {
    waitForIdle()
    onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
}

/**
 * The pixels of the node with [tag], drawn from the composition's [view]
 * (`LocalView.current` of the composition). Not read from a recorded file: a
 * plain test run does not record, and must not end up checking what an
 * earlier run left behind.
 */
internal fun ComposeContentTestRule.pixelsOf(view: View, tag: String): Bitmap {
    val node = onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode()
    // The composition's view is the root its positions are measured from.
    val sheet = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
    view.draw(Canvas(sheet))
    val x = node.positionInRoot.x.roundToInt()
    val y = node.positionInRoot.y.roundToInt()
    val w = min(node.size.width, sheet.width - x).coerceAtLeast(1)
    val h = min(node.size.height, sheet.height - y).coerceAtLeast(1)
    check(x >= 0 && y >= 0) { "the node '$tag' is at $x,$y, outside the view ${sheet.width}x${sheet.height}" }
    return Bitmap.createBitmap(sheet, x, y, w, h)
}
