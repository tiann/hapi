package app.hapi.companion.ui.theme

import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * How the web client's tokens become the Android theme ([HapiTokenSet]): the
 * built-in schemes, the reading colors, and a color theme layered on top.
 * Which value is which token is pinned here; that the token values are the
 * web's is [HapiTokensParityTest]'s to check.
 */
class HapiTokensTest {

    private fun channels(argb: Int): List<Int> =
        listOf((argb shr 16) and 0xFF, (argb shr 8) and 0xFF, argb and 0xFF, (argb ushr 24) and 0xFF)

    /** Flattening a translucent token quantizes first; allow one step per channel. */
    private fun assertClose(expected: Color, actual: Color) {
        val e = channels(expected.toArgb())
        val a = channels(actual.toArgb())
        for (i in e.indices) {
            assertTrue(
                kotlin.math.abs(e[i] - a[i]) <= 1,
                "expected ${expected.toArgb().toUInt().toString(16)}, got ${actual.toArgb().toUInt().toString(16)}",
            )
        }
    }

    @Test
    fun `the light theme is the web's light theme`() {
        val scheme = HapiTokensLight.toColorScheme()

        assertFalse(HapiTokensLight.isDark)
        // The accent is the ink of --app-link, not a Material seed color.
        assertEquals(Color(0xFF111827), scheme.primary)
        assertEquals(Color(0xFFFFFFFF), scheme.onPrimary)
        assertEquals(Color(0xFFFFFFFF), scheme.background)
        assertEquals(Color(0xFFFFFFFF), scheme.surface)
        assertEquals(Color(0xFF111827), scheme.onSurface)
        // Secondary text is the web's --app-hint.
        assertEquals(Color(0xFF6B7280), scheme.onSurfaceVariant)
        assertEquals(Color(0xFFF3F4F6), scheme.secondaryContainer)
        assertEquals(Color(0xFF111827), scheme.onSecondaryContainer)
        // Cards are the tool-card fill; the high container is the web's quiet
        // fill (--app-secondary-bg), which Material's dialogs take too.
        assertEquals(Color(0xFFFFFFFF), scheme.surfaceContainerLowest)
        assertEquals(Color(0xFFF2F4F6), scheme.surfaceContainerLow)
        assertEquals(Color(0xFFE9EDF2), scheme.surfaceContainer)
        assertEquals(Color(0xFFF3F4F6), scheme.surfaceContainerHigh)
        // One 19% step past the canvas, ties rounding up (207 = 0xCF).
        assertEquals(Color(0xFFCFCFCF), scheme.surfaceContainerHighest)
        assertEquals(Color(0xFFE9EDF2), scheme.surfaceVariant)
        // Outlines are --app-border: the hairline itself, and flattened for
        // the roles Material fills with it. rgba(15, 23, 42, .08) over white.
        assertEquals(Color(0x140F172A).toArgb(), scheme.outlineVariant.toArgb())
        assertClose(Color(0xFFECECEE), scheme.outline)
        // Quiet containers are --app-subtle-bg flattened (rgba(15, 23, 42, .04)).
        assertClose(Color(0xFFF5F6F6), scheme.tertiaryContainer)
        assertEquals(Color(0xFF111827), scheme.onTertiaryContainer)
        assertEquals(Color(0xFF111827), scheme.inversePrimary)
    }

    @Test
    fun `the dark theme is the web's dark theme`() {
        val scheme = HapiTokensDark.toColorScheme()

        assertTrue(HapiTokensDark.isDark)
        assertEquals(Color(0xFF1C1C1E), scheme.background)
        assertEquals(Color(0xFFFFFFFF), scheme.onSurface)
        assertEquals(Color(0xFFFFFFFF), scheme.primary)
        // Text on the white accent is the ink of --app-button-text.
        assertEquals(Color(0xFF111827), scheme.onPrimary)
        assertEquals(Color(0xFF8E8E93), scheme.onSurfaceVariant)
        assertEquals(Color(0xFF2C2C2E), scheme.secondaryContainer)
        assertEquals(Color(0xFF2B2F34), scheme.surfaceContainerLow)
        assertEquals(Color(0xFF343A41), scheme.surfaceContainer)
        assertEquals(Color(0xFF2C2C2E), scheme.surfaceContainerHigh)
        assertEquals(Color(0x14FFFFFF).toArgb(), scheme.outlineVariant.toArgb())
        assertClose(Color(0xFF2E2E30), scheme.outline)
        assertClose(Color(0xFF272729), scheme.tertiaryContainer)
    }

    @Test
    fun `the OLED theme is the web's pure-black theme`() {
        val scheme = HapiTokensOled.toColorScheme()

        assertTrue(HapiTokensOled.isDark)
        assertEquals(Color(0xFF000000), scheme.background)
        assertEquals(Color(0xFFF5F5F7), scheme.onSurface)
        // OLED is the one theme with a colored accent.
        assertEquals(Color(0xFF4EA1FF), scheme.primary)
        assertEquals(Color(0xFF000000), scheme.onPrimary)
        assertEquals(Color(0xFF8E8E93), scheme.onSurfaceVariant)
        assertEquals(Color(0xFF0E0E10), scheme.surfaceContainerLow)
        // The user bubble and tool cards part ways here (#141414 vs #0e0e10).
        assertEquals(Color(0xFF141414), HapiTokensOled.chatUserBg)
        assertEquals(Color(0xFF0E0E10), HapiTokensOled.toolCardBg)
        // --app-border is 12% white here (31 = 0x1F).
        assertEquals(Color(0x1FFFFFFF).toArgb(), scheme.outlineVariant.toArgb())
    }

    @Test
    fun `reading colors come from the tokens in every theme`() {
        val light = HapiTokensLight.toExtendedColors()
        assertFalse(light.isDark)
        assertEquals(Color(0xFFF5F6F7), light.codeBackground)
        assertEquals(Color(0xFFEBECEF), light.inlineCodeBackground)
        assertEquals(Color(0xFFC9D0D8), light.blockquoteBar)
        assertEquals(Color(0xFFF1F3F5), light.blockquoteBackground)
        // The composer card is --app-secondary-bg on the web.
        assertEquals(Color(0xFFF3F4F6), light.composerSurface)
        assertEquals(Color(0xFFF2F4F6), light.cardSurface)
        assertEquals(Color(0xFF6B7280), light.textSecondary)
        assertEquals(Color(0xFFB45309), light.warning)
        // A divider is the translucent --app-divider, as on the web.
        assertEquals(Color(0x140F172A).toArgb(), light.divider.toArgb())
        // A hunk header has no band of its own on the web.
        assertEquals(light.codeBackground, light.diffHunkBackground)
        assertEquals(Color(0xFFE6FFED), light.diffAddBackground)

        val dark = HapiTokensDark.toExtendedColors()
        assertTrue(dark.isDark)
        assertEquals(Color(0xFF2C2C2E), dark.composerSurface)
        assertEquals(Color(0xFF2B2F34), dark.cardSurface)
        assertEquals(Color(0xFFB3BAC5), dark.textSecondary)
        assertEquals(Color(0xFFFBBF24), dark.warning)

        val oled = HapiTokensOled.toExtendedColors()
        assertTrue(oled.isDark)
        assertEquals(Color(0xFF0A0A0B), oled.composerSurface)
        assertEquals(Color(0xFF9AA0AA), oled.textSecondary)
    }

    @Test
    fun `a color theme layers over the built-in theme like the web's applyColorTheme`() {
        val notionDark = HapiTokensDark.withPreset(ColorThemePreset.NOTION.palette(dark = true), dark = true)

        assertEquals(Color(0xFF191919), notionDark.bg)
        assertEquals(Color(0xFF3183D8), notionDark.link)
        assertEquals(Color(0xFF3183D8), notionDark.button)
        assertEquals(Color(0xFFFFFFFF), notionDark.buttonText)
        assertEquals(Color(0xFF252525), notionDark.dialogBg)
        assertEquals(Color(0xFF2E2E2E), notionDark.chatUserBg)
        // The stylesheet aliases: they follow the properties they point at.
        assertEquals(notionDark.chatUserBg, notionDark.chatUserSurfaceBg)
        assertEquals(notionDark.toolCardBg, notionDark.toolGroupBg)
        assertEquals(Color(0xFF393939), notionDark.codeHeaderBg)
        // Tints the web derives from the palette: the directive chip's fill is
        // the accent at 0.24 in dark, 0.15 in light (alpha 61 and 38).
        assertEquals(Color(0x3D3183D8).toArgb(), notionDark.chatUserChipBg.toArgb())
        assertEquals(
            Color(0x263183D8).toArgb(),
            HapiTokensLight.withPreset(ColorThemePreset.NOTION.palette(dark = false), dark = false).chatUserChipBg.toArgb(),
        )
        assertEquals(Color(0x8F9B9A97).toArgb(), notionDark.scrollbarThumbHover.toArgb())
        // Tokens the color theme does not name stay the built-in theme's.
        assertEquals(HapiTokensDark.diffAddedBg, notionDark.diffAddedBg)
        assertEquals(HapiTokensDark.badgeWarningText, notionDark.badgeWarningText)
        assertEquals(HapiTokensDark.chatUserChipActionBg, notionDark.chatUserChipActionBg)
        assertTrue(notionDark.isDark)
    }

    @Test
    fun `error roles keep Material's defaults`() {
        // The web has no error token, only status colors picked per component.
        assertEquals(lightColorScheme().error, HapiTokensLight.toColorScheme().error)
        assertEquals(lightColorScheme().errorContainer, HapiTokensLight.toColorScheme().errorContainer)
        assertEquals(darkColorScheme().error, HapiTokensOled.toColorScheme().error)
        assertEquals(darkColorScheme().onErrorContainer, HapiTokensOled.toColorScheme().onErrorContainer)
    }
}
