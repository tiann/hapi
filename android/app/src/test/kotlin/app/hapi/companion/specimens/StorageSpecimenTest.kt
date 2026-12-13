package app.hapi.companion.specimens

import android.view.View
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.settings.SettingsFilledButton
import app.hapi.companion.feature.settings.SettingsPage
import app.hapi.companion.feature.settings.StorageUsageCard
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The storage StorageCard as Android draws it next to the web client's screenshot of
 * the same numbers (`_style-parity/web-ref-usage/en-light/storage-top.png`).
 * Also the web's measurements, asserted. Fake data, no hub; see `Specimen.kt`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class StorageSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun cardLight() = capture("storage", SpecimenTheme.Light)
    @Test fun cardDark() = capture("storage", SpecimenTheme.Dark)

    /**
     * The web's StorageCard, measured (light, English, these numbers) from the top
     * of its title: the title 14/20 medium; the donut 220px, centered, 32px
     * below it, its readout in the middle (12/16, 16/24 2px under, 12/16);
     * the legend 320px wide under the donut — rows 36px tall and 4px apart,
     * the name 26px in and the share in a 48px column ending 8px before the
     * legend's edge; the total over a hairline 8px below; the path over a
     * hairline 12px below that.
     */
    @Test
    fun theCardIsTheWebCard() {
        show(SpecimenTheme.Light) { StorageCard() }
        val y = box("SQLite files").top.value
        assertBox("SQLite files", left = 25.dp, height = 20.dp)

        compose.onNodeWithTag("storage-pie").assertWidthIsEqualTo(220.dp).assertHeightIsEqualTo(220.dp)
        assertClose(97.dp, tagBox("storage-pie").left, "the donut, centered in the StorageCard's 364px")
        assertClose(Dp(y + 32f), tagBox("storage-pie").top, "the donut is 32px below the title's top")
        assertBox("Database", top = 243.dp, height = 16.dp, y = y, occurrence = 0, unmerged = true)
        assertBox("1.2 MB", top = 261.dp, height = 24.dp, y = y, occurrence = 0, unmerged = true)
        assertBox("38.3%", top = 285.dp, height = 16.dp, y = y, occurrence = 0, unmerged = true)

        assertTag("storage-legend-database", left = 47.dp, top = 398.dp, width = 320.dp, height = 36.dp, y = y)
        assertTag("storage-legend-wal", left = 47.dp, top = 438.dp, width = 320.dp, height = 36.dp, y = y)
        assertTag("storage-legend-shm", left = 47.dp, top = 478.dp, width = 320.dp, height = 36.dp, y = y)
        assertBox("Write-ahead log", left = 73.dp, top = 446.dp, height = 20.dp, y = y, unmerged = true)
        assertBox("Database", left = 73.dp, top = 406.dp, height = 20.dp, y = y, occurrence = 1, unmerged = true)
        assertTag("storage-share-wal", left = 311.dp, top = 446.dp, width = 48.dp, height = 20.dp, y = y)
        assertBox("60.7%", right = 359.dp, top = 446.dp, y = y, unmerged = true)
        assertBox("Shared memory", left = 73.dp, top = 486.dp, height = 20.dp, y = y, unmerged = true)
        assertBox("1%", right = 359.dp, top = 486.dp, y = y, unmerged = true)

        assertBox("Total", left = 55.dp, top = 531.dp, height = 20.dp, y = y, unmerged = true)
        assertBox("3.1 MB", right = 359.dp, top = 531.dp, height = 20.dp, y = y, unmerged = true)
        assertBox("Path", left = 25.dp, top = 576.dp, height = 16.dp, y = y, unmerged = true)
        assertBox("/home/hapi/.hapi/hapi.db", left = 25.dp, top = 594.dp, height = 16.dp, y = y, unmerged = true)
    }

    /** The refresh button under the StorageCard: at the end of the row, 36px tall, 20px below the StorageCard (the web's own `Refresh`). */
    @Test
    fun theRefreshButtonIsTheWebButton() {
        show(SpecimenTheme.Light) { StoragePage() }
        val button = box("Refresh")
        // StorageCard top 113 + StorageCard 514 + 20
        assertClose(647.dp, button.top, "button top")
        assertClose(36.dp, button.height(), "button height")
        assertClose(402.dp, button.right, "button right")
    }

    /**
     * The donut itself, by its pixels (the web's `describeDonutArc`): the
     * chosen slice reaches 96 from the middle at full strength, the others 88
     * at 82%; the hole is 58 wide; the first slice starts at 12 o'clock.
     */
    @Test
    fun theDonutIsTheWebRing() {
        show(SpecimenTheme.Light) { StorageCard() }
        compose.onNodeWithTag("storage-pie").captureRoboImage("build/outputs/roborazzi/specimens/storage-pie-light.png")
        val bitmap = compose.pixelsOf(view, "storage-pie")
        val scale = bitmap.width / 220f

        fun at(radius: Float, degrees: Float): Int {
            val radians = Math.toRadians(degrees.toDouble())
            val x = 110 + radius * cos(radians).toFloat()
            val yy = 110 + radius * sin(radians).toFloat()
            return bitmap.getPixel((x * scale).roundToInt(), (yy * scale).roundToInt())
        }

        val link = HapiTokensLight.link
        val hint = HapiTokensLight.hint
        val bg = HapiTokensLight.bg
        // database: 12 o'clock, clockwise 38.3% of the circle; its middle is at -21°.
        assertEquals(link.toArgb(), at(80f, -21f), "the database slice, full strength")
        assertEquals(link.toArgb(), at(93f, -21f), "the chosen slice reaches 96 from the middle")
        assertEquals(bg.toArgb(), at(50f, -21f), "the hole is 58 wide")
        // write-ahead log: the next 60.7%, at 82% over the StorageCard.
        // The web's own pixels here: rgb(93 99 111) and rgb(134 139 151). Blending in 8 bits may land a level off.
        assertClose(at82(mix(hint, link, 0.55f), bg), at(80f, 157f), "the write-ahead log slice")
        assertEquals(bg.toArgb(), at(93f, 157f), "the others reach 88")
        // shared memory: the last 1%, from 266.4° — a sliver at 268°.
        assertClose(at82(channels(hint), bg), at(80f, 268.5f), "the shared-memory slice")
    }

    /** Picking a row in the legend is what the donut's middle describes and which slice stands out. */
    @Test
    fun pickingALegendRowMovesTheReadout() {
        show(SpecimenTheme.Light) { StorageCard() }
        compose.onNodeWithTag("storage-legend-wal").performClick()
        compose.waitForIdle()
        // The readout now names the write-ahead log; the legend row is the selected one.
        val readout = box("Write-ahead log", unmerged = true)
        assertClose(Dp(box("SQLite files").top.value + 113f), readout.top, "the readout names the picked slice")
        compose.onNodeWithTag("storage-legend-wal").assertIsSelected()
        compose.onNodeWithTag("storage-legend-database").assertIsNotSelected()
    }

    /** The StorageCard with nothing to draw: the web's sentence, the total, the path. */
    @Test
    fun anEmptySnapshotIsTheWebsEmptyCard() {
        show(SpecimenTheme.Light) {
            Box(Modifier.size(412.dp, 400.dp).padding(horizontal = 12.dp, vertical = 20.dp)) {
                StorageUsageCard(EMPTY, Modifier.fillMaxWidth())
            }
        }
        compose.onNodeWithText("No storage data reported.").assertIsDisplayed()
        compose.onNodeWithText("Total").assertIsDisplayed()
        compose.onNodeWithText("0 B").assertIsDisplayed()
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/storage-empty-light.png")
    }

    /** The StorageCard where the StoragePage puts it: 12px from the left edge, 10px from the right. */
    @Composable
    private fun StorageCard() {
        Box(Modifier.size(412.dp, 800.dp).padding(start = 12.dp, end = 10.dp, top = 12.dp)) {
            StorageUsageCard(USAGE, Modifier.fillMaxWidth())
        }
    }

    /** The StorageCard in the StoragePage's column, as `StorageScreen` lays it out, with the refresh button after it. */
    @Composable
    private fun StoragePage() {
        SettingsPage(
            title = "Storage",
            onBack = {},
            description = "Current on-disk size of the Hub SQLite database.",
        ) {
            StorageUsageCard(USAGE, Modifier.fillMaxWidth())
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                SettingsFilledButton(label = "Refresh", onClick = {})
            }
        }
    }

    private fun capture(name: String, theme: SpecimenTheme) {
        show(theme) { StorageCard() }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    /** The view the composition lives in; read by [show]. */
    private lateinit var view: View

    private fun show(theme: SpecimenTheme, content: @Composable () -> Unit) {
        compose.setContent {
            view = LocalView.current
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) { content() }
        }
        compose.waitForIdle()
    }

    private fun channels(color: Color): List<Float> = (0..2).map { i -> ((color.toArgb() shr (16 - 8 * i)) and 0xFF).toFloat() }

    /** A slice at 82% of [color] over [background], channel by channel (not rounded: the browser blends fractions). */
    private fun at82(color: List<Float>, background: Color): List<Float> =
        color.mapIndexed { index, c -> c * 0.82f + ((background.toArgb() shr (16 - 8 * index)) and 0xFF) * 0.18f }

    /** CSS `color-mix(in srgb, …)`: each channel of the two, [fraction] of the way from [from] to [to]. */
    private fun mix(from: Color, to: Color, fraction: Float): List<Float> =
        (0..2).map { i ->
            val shift = 16 - 8 * i
            ((from.toArgb() shr shift) and 0xFF) * (1 - fraction) + ((to.toArgb() shr shift) and 0xFF) * fraction
        }

    /** The channels of a pixel, each within a level of [expected]. */
    private fun assertClose(expected: List<Float>, actual: Int, message: String? = null) {
        val channels = listOf((actual shr 16) and 0xFF, (actual shr 8) and 0xFF, actual and 0xFF)
        assertTrue(
            channels.zip(expected).all { (a, e) -> abs(a - e) <= 1f },
            "$message: expected $expected, was $channels",
        )
    }

    private fun assertBox(
        text: String,
        left: Dp? = null,
        top: Dp? = null,
        right: Dp? = null,
        height: Dp? = null,
        occurrence: Int = 0,
        y: Float? = null,
        unmerged: Boolean = false,
    ) {
        // [top] is a StoragePage coordinate of the web's shot, whose title is at 130; here the StorageCard starts lower.
        val origin = if (y == null) 0f else y - 130f
        box(text, occurrence, unmerged).let {
            if (left != null) assertClose(left, it.left, "$text left")
            if (top != null) assertClose(Dp(top.value + origin), it.top, "$text top")
            if (right != null) assertClose(right, it.right, "$text right")
            if (height != null) assertClose(height, it.height(), "$text height")
        }
    }

    private fun assertTag(tag: String, left: Dp? = null, top: Dp? = null, width: Dp? = null, height: Dp? = null, y: Float? = null) {
        val origin = if (y == null) 0f else y - 130f
        val rect = tagBox(tag)
        if (left != null) assertClose(left, rect.left, "$tag left")
        if (top != null) assertClose(Dp(top.value + origin), rect.top, "$tag top")
        if (width != null) assertClose(width, rect.width(), "$tag width")
        if (height != null) assertClose(height, rect.height(), "$tag height")
    }

    /** Web measurements are half-pixel values and layout rounds, so: within a pixel. */
    private fun assertClose(expected: Dp, actual: Dp, message: String? = null) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.width(): Dp = right - left
    private fun DpRect.height(): Dp = bottom - top

    /**
     * Where the [occurrence]-th node showing [text] sits, in dp. A legend row
     * merges its texts into itself; the texts are found with [unmerged].
     */
    private fun box(text: String, occurrence: Int = 0, unmerged: Boolean = false): DpRect {
        val node = compose.onAllNodesWithText(text, useUnmergedTree = unmerged).fetchSemanticsNodes()[occurrence]
        return node.rect()
    }

    /** A tagged node's box. A legend row merges what is in it, so the tags inside are in the unmerged tree. */
    private fun tagBox(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }
}

/** The web reference's numbers (shot with `webref/canned-storage.json`). */
internal val USAGE: SqliteStorageUsageResponse = SqliteStorageUsageResponse(
    path = "/home/hapi/.hapi/hapi.db",
    databaseBytes = 1_258_291,
    walBytes = 1_992_294,
    shmBytes = 32_768,
    totalBytes = 3_283_353,
)

private val EMPTY = SqliteStorageUsageResponse(
    path = "/home/hapi/.hapi/hapi.db",
    databaseBytes = 0,
    walBytes = 0,
    shmBytes = 0,
    totalBytes = 0,
)
