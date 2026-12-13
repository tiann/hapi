package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.components.HapiDateRangePickerPanel
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensLight
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import java.time.LocalDate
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
 * The web client's date range picker, measured and its looks checked against
 * `_style-parity/web-ref/popups/` (`date-picker-empty.png`,
 * `date-picker-start.png`, `date-picker-range.png`,
 * `date-picker-range-6-weeks.png`), where it floats at 62,412 under the
 * "Updated date" row of the sort-and-filter menu. It is put there alone here.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalRoborazziApi::class)
class HapiDateRangePickerSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private lateinit var view: android.view.View

    /** The web's shots were taken this day. */
    private val today = LocalDate.of(2026, 11, 30).toEpochDay()
    private fun day(number: Int) = LocalDate.of(2026, 11, number).toEpochDay()

    /** How far apart two days are: 262px of row less the six 2px gaps, in seven, and the gap back. */
    private val dayPitch = (262f - 12f) / 7f + 2f

    /** The days the web's shots show as having session activity. */
    private val activity = (23..28).map { day(it) }.toSet() + today

    private val picked = ArrayList<Long>()
    private var cleared = 0

    /**
     * The calendar with nothing picked (light), measured: at 62,412 it is
     * 288×298 — 13 in (a hairline and 12 of padding), a 36px month row, 8, a
     * 23px weekday row, 4, five 32px rows 2px apart, 8, a hairline, 8, a 16px
     * footer, 13 out — with its arrows 18×36 at the ends of the month row,
     * its days 35.7 wide 37.4 apart, and today on the subtle background.
     */
    @Test
    fun thePanelIsTheWebPanel() {
        show(SpecimenTheme.Light, start = null, end = null)
        val panel = tag("hapi-date-picker")
        assertClose(62.dp, panel.left, "the panel's left edge")
        assertClose(412.dp, panel.top, "its top edge")
        assertClose(288.dp, panel.width(), "`w-72`")
        assertClose(298.dp, panel.height(), "a month of five weeks")

        val previous = tag("date-picker-previous")
        assertClose(75.dp, previous.left, "the arrows start 13px in")
        assertClose(425.dp, previous.top, "at the top of the month row")
        assertClose(18.dp, previous.width(), "‹ in an 18px box")
        assertClose(36.dp, previous.height(), "36px tall")
        val next = tag("date-picker-next")
        assertClose(350.dp - 13.dp, next.right, "the other arrow ends the month row")
        assertClose(425.dp, next.top, "on the same row")
        assertEquals("2026年11月", text("date-picker-month"), "the month, as the web names it")
        val month = tag("date-picker-month")
        assertClose(206.dp, (month.left + month.right) / 2, "the month's name centered")

        // The week starts on Sunday, whatever the locale, as the web's does.
        val sunday = tagText("日")
        // (A label is centered in its column, 262 / 7 wide.)
        assertClose((75f + 262f / 14f).dp, (sunday.left + sunday.right) / 2, "the first column is Sunday")
                // The weekday row starts 8px under the month's; its text is measured inside the row's 4px.
        assertClose(469.dp + 4.dp, sunday.top, "the weekday row: under the month's, 8px")
        assertClose(15.dp, sunday.height(), "a 10/15 line")
        val first = tag("date-picker-day-${day(1)}")
        assertClose(75.dp, first.left, "the first day of the month")
        assertClose(496.dp, first.top, "under the weekdays")
        assertClose(35.71.dp, first.width(), "seven days in 262px, 2px apart")
        assertClose(32.dp, first.height(), "`h-8`")
        val second = tag("date-picker-day-${day(2)}")
        // 262 / 7 = 35.7 for a day, and the 2px between two.
        assertClose(37.71.dp, second.left - first.left, "the next day 37.7px along")
        assertClose(34.dp, tag("date-picker-day-${day(8)}").top - first.top, "the next row 34px down")
        // November 2026 starts on a Sunday, so the 29th is one and the 30th the Monday after.
        assertClose(75.dp, tag("date-picker-day-${day(29)}").left, "the 29th is a Sunday")
        val last = tag("date-picker-day-${day(30)}")
        assertClose((75f + dayPitch).dp, last.left, "the 30th is the Monday after")
        assertClose(632.dp, last.top, "on the fifth row")

        // What is painted: today on the subtle background; a day with nothing on it on the canvas.
        val todayCell = compose.pixelsOf(view, "date-picker-day-$today")
        assertColor(blend(HapiTokensLight.subtleBg, HapiTokensLight.bg), todayCell.getPixel(todayCell.width / 2, 3 * 3), "today's background")
        val plainCell = compose.pixelsOf(view, "date-picker-day-${day(10)}")
        assertColor(HapiTokensLight.bg.toArgb(), plainCell.getPixel(plainCell.width / 2, 3 * 3), "a day without activity")
    }

    /** A month that takes six rows is 34px taller, and starts in its last column: August 2026 begins on a Saturday. */
    @Test
    fun aMonthOfSixWeeksIsTaller() {
        show(SpecimenTheme.Light, start = null, end = null)
        compose.onNodeWithTag("date-picker-previous").performClick()
        assertEquals("2026年10月", text("date-picker-month"))
        compose.onNodeWithTag("date-picker-previous").performClick()
        compose.onNodeWithTag("date-picker-previous").performClick()
        assertEquals("2026年8月", text("date-picker-month"))
        assertClose(332.dp, tag("hapi-date-picker").height(), "six rows")
        val first = tag("date-picker-day-${LocalDate.of(2026, 8, 1).toEpochDay()}")
        assertClose((75f + 6f * dayPitch).dp, first.left, "in the seventh column")
        assertClose(496.dp, first.top, "on the first row")
        compose.onNodeWithTag("date-picker-next").performClick()
        assertEquals("2026年9月", text("date-picker-month"))
    }

    /** A start: on the button color, its figure in the button's text color. The days between the ends: the link color on a 15% tint of it. */
    @Test
    fun theRangeIsPaintedAsTheWebPaintsIt() {
        show(SpecimenTheme.Light, start = day(24), end = day(30))
        val start = compose.pixelsOf(view, "date-picker-day-${day(24)}")
        assertColor(HapiTokensLight.button.toArgb(), start.getPixel(start.width / 2, 3 * 3), "a start on the button color")
        assertPainted("date-picker-day-${day(24)}", HapiTokensLight.button, HapiTokensLight.buttonText)
        val end = compose.pixelsOf(view, "date-picker-day-${day(30)}")
        assertColor(HapiTokensLight.button.toArgb(), end.getPixel(end.width / 2, 3 * 3), "an end too")
        val between = compose.pixelsOf(view, "date-picker-day-${day(26)}")
        assertColor(blend(HapiTokensLight.link.copy(alpha = 0.15f), HapiTokensLight.bg), between.getPixel(between.width / 2, 3 * 3), "a day in between")
        val last = compose.pixelsOf(view, "date-picker-day-${day(29)}")
        assertColor(blend(HapiTokensLight.link.copy(alpha = 0.15f), HapiTokensLight.bg), last.getPixel(last.width / 2, 3 * 3), "the day before the end too")
        assertPainted("date-picker-day-${day(26)}", tintedLink(), HapiTokensLight.link)
        assertEquals("2026-11-24 – 2026-11-30", footer(), "the footer names the range")
    }

    @Test
    fun theFooterSaysWhatIsBeingPicked() {
        show(SpecimenTheme.Light, start = null, end = null)
        assertEquals("选择开始日期", footer())
        compose.onNodeWithTag("date-picker-clear").assertDoesNotExist()
        compose.onNodeWithTag("date-picker-day-${day(24)}").performClick()
        assertEquals(listOf(day(24)), picked, "a day picked is reported")
    }

    @Test
    fun aStartOffersClear() {
        show(SpecimenTheme.Light, start = day(24), end = null)
        assertEquals("选择结束日期", footer())
        compose.onNodeWithTag("date-picker-clear").assertIsDisplayed().performClick()
        assertEquals(1, cleared)
    }

    @Test fun emptyLight() = specimen("date-picker-empty", SpecimenTheme.Light, null, null)
    @Test fun emptyDark() = specimen("date-picker-empty", SpecimenTheme.Dark, null, null)
    @Test fun emptyOled() = specimen("date-picker-empty", SpecimenTheme.Oled, null, null)
    @Test fun startLight() = specimen("date-picker-start", SpecimenTheme.Light, day(24), null)
    @Test fun rangeLight() = specimen("date-picker-range", SpecimenTheme.Light, day(24), day(30))
    @Test fun rangeOled() = specimen("date-picker-range", SpecimenTheme.Oled, day(24), day(30))

    @Test
    fun rangeOfSixWeeksLight() {
        show(SpecimenTheme.Light, start = day(24), end = day(30))
        repeat(3) { compose.onNodeWithTag("date-picker-previous").performClick() }
        compose.waitForIdle()
        assertEquals("2026年8月", text("date-picker-month"))
        captureScreenRoboImage("build/outputs/roborazzi/specimens/date-picker-range-6-weeks-light.png")
    }

    private fun specimen(name: String, theme: SpecimenTheme, start: Long?, end: Long?) {
        show(theme, start, end)
        captureScreenRoboImage("build/outputs/roborazzi/specimens/$name-${theme.name.lowercase()}.png")
    }

    private fun show(theme: SpecimenTheme, start: Long?, end: Long?) {
        compose.setContent {
            view = LocalView.current
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    // Where the web's floats under the menu's date row.
                    Box(Modifier.offset(62.dp, 412.dp)) {
                        HapiDateRangePickerPanel(
                            start = start,
                            end = end,
                            activityEpochDays = activity,
                            today = today,
                            onPick = { picked += it },
                            onClear = { cleared++ },
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun footer(): String? = text("date-picker-hint")

    private fun text(tag: String): String? = compose.onNodeWithTag(tag).fetchSemanticsNode().config.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text

    /** The box of the Text node showing exactly [text]. */
    private fun tagText(text: String): DpRect = compose.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun assertClose(expected: Dp, actual: Dp, message: String? = null) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.width(): Dp = right - left
    private fun DpRect.height(): Dp = bottom - top

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    private fun tag(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()

    /**
     * Whether the figure of the day in the cell [tag] is painted in [color] on
     * [background]: of the pixels inside the cell that are not its
     * background, nearly all are on the way from the background to the color
     * (the cell's rounded corners are left out of the count).
     */
    private fun assertPainted(tag: String, @Suppress("UNUSED_PARAMETER") background: Color, color: Color) {
        val bitmap = compose.pixelsOf(view, tag)
        val w = bitmap.width; val h = bitmap.height
        val px = compose.density.density
        // The cell's own color as it was painted, read off an empty stretch of it.
        val canvas = bitmap.getPixel(w / 2, 3 * 3)
        var painted = 0
        var inColor = 0
        for (y in (4 * px).toInt() until (h - 4 * px).toInt() step 2) for (x in (10 * px).toInt() until (w - 10 * px).toInt() step 2) {
            val pixel = bitmap.getPixel(x, y)
            if (pixel == canvas) continue
            painted++
            if (isBetween(pixel, canvas, color.toArgb())) inColor++
        }
        assertTrue(painted > 30 && inColor * 10 >= painted * 9, "expected the figure of $tag in $color: $inColor of $painted painted pixels")
    }

    private fun assertColor(expected: Int, actual: Int, message: String? = null) {
        fun channel(value: Int, shift: Int) = (value shr shift) and 0xFF
        val same = listOf(16, 8, 0).all { shift -> abs(channel(expected, shift) - channel(actual, shift)) <= 1 }
        assertTrue(same, "$message: expected #${Integer.toHexString(expected)}, was #${Integer.toHexString(actual)}")
    }

    /** Whether [pixel] is on the line from [background] to [color]: a pixel of a glyph, anti-aliased. */
    private fun isBetween(pixel: Int, background: Int, color: Int): Boolean {
        fun c(value: Int, shift: Int) = (value shr shift) and 0xFF
        val shifts = listOf(16, 8, 0)
        var alpha = 0f
        var strongest = shifts[0]
        for (shift in shifts) {
            val span = c(color, shift) - c(background, shift)
            if (abs(span) > abs(c(color, strongest) - c(background, strongest))) strongest = shift
        }
        val span = c(color, strongest) - c(background, strongest)
        if (span != 0) alpha = (c(pixel, strongest) - c(background, strongest)).toFloat() / span
        return alpha >= 0.05f && shifts.all { shift -> abs(c(pixel, shift) - (c(background, shift) + (c(color, shift) - c(background, shift)) * alpha)) <= 28 }
    }

    /** The days between the two ends: the link color at 15% over the canvas. */
    private fun tintedLink(): Color = HapiTokensLight.link.copy(alpha = 0.15f).compositeOver(HapiTokensLight.bg)

    /** [over] at its alpha, painted on [background]. */
    private fun blend(over: Color, background: Color): Int {
        fun c(color: Int, shift: Int) = (color shr shift) and 0xFF
        val o = over.toArgb(); val b = background.toArgb(); val a = c(o, 24) / 255f
        fun mix(shift: Int) = Math.round(c(o, shift) * a + c(b, shift) * (1 - a)).coerceIn(0, 255)
        return (0xFF shl 24) or (mix(16) shl 16) or (mix(8) shl 8) or mix(0)
    }
}
