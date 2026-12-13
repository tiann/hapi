package app.hapi.companion.ui.theme

import androidx.compose.material3.Typography
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.sp
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * Contract of the app-wide Material type scale: the reading tokens carry the
 * web client's metrics, the caption token drives its anchored slot, body
 * slots drop Material's tracking, every other slot stays byte-for-byte at the
 * Material platform default, and the bundled monospace code family never
 * reaches a reading slot.
 */
class HapiTypographyScaleTest {

    private val platformDefaults = Typography()

    @Test
    fun `reading text is the web client's chat text`() {
        // --app-chat-font-size (0.9375rem) and --app-chat-line-height (1.75rem).
        assertEquals(15.sp, HapiTypography.body.fontSize)
        assertEquals(28.sp, HapiTypography.body.lineHeight)
        // The Material slot keeps 16/24, the web's text-base: reading text reads
        // the token through LocalHapiTypeStyles, not this slot.
        assertEquals(platformDefaults.bodyLarge.fontSize, HapiTypography.scale.bodyLarge.fontSize)
        assertEquals(platformDefaults.bodyLarge.lineHeight, HapiTypography.scale.bodyLarge.lineHeight)
    }

    @Test
    fun `headings are the web markdown's`() {
        // markdown-text.tsx: text-[1.05rem], text-base, 0.95 / 0.92 / 0.9 / 0.88rem.
        assertEquals(listOf(16.8f, 16f, 15.2f, 14.7f, 14.4f, 14.1f), (1..6).map { HapiTypography.heading(it).fontSize.value })
        // `text-base` brings the second its own 24px line; the rest keep the body's 28.
        assertEquals(24.sp, HapiTypography.heading(2).lineHeight)
        for (level in listOf(1, 3, 4, 5, 6)) assertEquals(28.sp, HapiTypography.heading(level).lineHeight)
    }

    @Test
    fun `caption token drives the small reading slot`() {
        val scale = HapiTypography.scale
        assertEquals(HapiTypography.caption.fontSize, scale.bodySmall.fontSize)
        assertEquals(HapiTypography.caption.lineHeight, scale.bodySmall.lineHeight)
    }

    @Test
    fun `anchored slots keep Material weight and family`() {
        val scale = HapiTypography.scale
        assertEquals(platformDefaults.bodyLarge.fontWeight, scale.bodyLarge.fontWeight)
        assertEquals(platformDefaults.bodyLarge.fontFamily, scale.bodyLarge.fontFamily)
        assertEquals(platformDefaults.bodySmall.fontWeight, scale.bodySmall.fontWeight)
        assertEquals(platformDefaults.bodySmall.fontFamily, scale.bodySmall.fontFamily)
    }

    @Test
    fun `body slots drop Material tracking, all else stays default`() {
        val scale = HapiTypography.scale
        assertEquals(0.sp, scale.bodyLarge.letterSpacing)
        assertEquals(0.sp, scale.bodyMedium.letterSpacing)
        assertEquals(0.sp, scale.bodySmall.letterSpacing)
        assertEquals(platformDefaults.bodyMedium.copy(letterSpacing = 0.sp), scale.bodyMedium)
    }

    @Test
    fun `slots without a token stay exactly at the platform default`() {
        val scale = HapiTypography.scale
        val untouched: Map<String, Pair<TextStyle, TextStyle>> = mapOf(
            "displayLarge" to (platformDefaults.displayLarge to scale.displayLarge),
            "displayMedium" to (platformDefaults.displayMedium to scale.displayMedium),
            "displaySmall" to (platformDefaults.displaySmall to scale.displaySmall),
            "headlineLarge" to (platformDefaults.headlineLarge to scale.headlineLarge),
            "headlineMedium" to (platformDefaults.headlineMedium to scale.headlineMedium),
            "headlineSmall" to (platformDefaults.headlineSmall to scale.headlineSmall),
            "titleLarge" to (platformDefaults.titleLarge to scale.titleLarge),
            "titleMedium" to (platformDefaults.titleMedium to scale.titleMedium),
            "titleSmall" to (platformDefaults.titleSmall to scale.titleSmall),
            "labelLarge" to (platformDefaults.labelLarge to scale.labelLarge),
            "labelMedium" to (platformDefaults.labelMedium to scale.labelMedium),
            "labelSmall" to (platformDefaults.labelSmall to scale.labelSmall),
        )
        untouched.forEach { (slot, pair) ->
            assertEquals(pair.first, pair.second, "slot $slot drifted from the platform default")
        }
    }

    @Test
    fun `code token stays monospaced and out of the reading slots`() {
        assertEquals(HapiTypography.monoFamily, HapiTypography.code.fontFamily)
        // Reading slots keep whatever family Material ships with (SansSerif
        // in this version); the monospace family lives only in the code token.
        assertEquals(platformDefaults.bodyLarge.fontFamily, HapiTypography.scale.bodyLarge.fontFamily)
        assertEquals(platformDefaults.bodyMedium.fontFamily, HapiTypography.scale.bodyMedium.fontFamily)
        assertEquals(platformDefaults.bodySmall.fontFamily, HapiTypography.scale.bodySmall.fontFamily)
    }
}
