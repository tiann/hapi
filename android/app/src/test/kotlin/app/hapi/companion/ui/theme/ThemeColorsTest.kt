package app.hapi.companion.ui.theme

import androidx.compose.ui.graphics.Color
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame

class ThemeColorsTest {
    @Test
    fun `picker uses the seven web swatches per appearance`() {
        assertEquals(
            listOf("background", "surface", "text", "hint", "accent", "border", "userBubble"),
            ThemeColorKey.entries.map { it.storageKey },
        )
        val defaults = mapOf(
            ThemeColorAppearance.LIGHT to listOf("#ffffff", "#f2f4f6", "#111827", "#6b7280", "#111827", "#e2e8f0", "#f2f4f6"),
            ThemeColorAppearance.DARK to listOf("#1c1c1e", "#2b2f34", "#ffffff", "#8e8e93", "#ffffff", "#2a2a2c", "#2b2f34"),
            ThemeColorAppearance.OLED to listOf("#000000", "#0e0e10", "#f5f5f7", "#8e8e93", "#4ea1ff", "#1f1f22", "#141414"),
        )
        for ((appearance, swatches) in defaults) {
            val colors = ThemeColors(appearance)
            assertEquals(swatches, ThemeColorKey.entries.map { colors.pickerValue(it).hex }, appearance.storageKey)
        }
        assertEquals(ThemeColorAppearance.LIGHT, ThemeColorAppearance.resolve(dark = false, oled = false))
        assertEquals(ThemeColorAppearance.DARK, ThemeColorAppearance.resolve(dark = true, oled = false))
        assertEquals(ThemeColorAppearance.OLED, ThemeColorAppearance.resolve(dark = false, oled = true))
    }

    @Test
    fun `hex values are normalized and only accept six opaque digits`() {
        assertEquals("#00ab0f", ThemeColor.parse(" #00aB0F ")?.hex)
        assertEquals(Color(0xff00ab0f), ThemeColor.parse("#00ab0f")?.color)
        for (invalid in listOf("", "00ab0f", "#fff", "#00ab0fff", "#-0ab0f", "#zzzzzz")) {
            assertNull(ThemeColor.parse(invalid), invalid)
        }
    }

    @Test
    fun `overrides cascade to web tokens and material roles without changing other roles`() {
        val base = HapiTokensLight
        val options = ThemeColorKey.entries.zip(listOf(0xabcdef, 0x193959, 0x010203, 0x456789, 0xffff00, 0x234567, 0x6789ab))
            .associate { (key, rgb) -> key to ThemeColor.fromRgb(rgb) }
        val colors = ThemeColors(ThemeColorAppearance.LIGHT, options)
        val background = options.getValue(ThemeColorKey.BACKGROUND).color
        val surface = options.getValue(ThemeColorKey.SURFACE).color
        val text = options.getValue(ThemeColorKey.TEXT).color
        val hint = options.getValue(ThemeColorKey.HINT).color
        val accent = options.getValue(ThemeColorKey.ACCENT).color
        val border = options.getValue(ThemeColorKey.BORDER).color
        val bubble = options.getValue(ThemeColorKey.USER_BUBBLE).color
        val hover = Color(0xff173452)
        val tokens = colors.applyTo(base)
        assertEquals(
            base.copy(
                bg = background,
                secondaryBg = surface,
                dialogBg = surface,
                toolCardBg = surface,
                toolGroupBg = surface,
                toolCardHoverBg = hover,
                reasoningBg = surface,
                mdTableBg = surface,
                codeBg = surface,
                inlineCodeBg = surface,
                fg = text,
                chatUserFg = text,
                inlineCodeFg = text,
                hint = hint,
                toolCardSubtitle = hint,
                link = accent,
                chatUserChipFg = accent,
                border = border,
                divider = border,
                chatUserBg = bubble,
                chatUserSurfaceBg = bubble,
            ),
            tokens,
        )
        assertEquals(hint, tokens.toExtendedColors().textSecondary)
        assertEquals(surface, tokens.toExtendedColors().reasoningBackground)

        val materialBase = base.toColorScheme()
        val scheme = colors.applyTo(materialBase)
        assertEquals(background, scheme.background)
        assertEquals(background, scheme.surface)
        assertEquals(surface, scheme.surfaceContainerLow)
        assertEquals(surface, scheme.surfaceContainerHigh)
        assertEquals(hover, scheme.surfaceContainerHighest)
        assertEquals(text, scheme.onSurface)
        assertEquals(hint, scheme.onSurfaceVariant)
        assertEquals(accent, scheme.primary)
        assertEquals(Color.Black, scheme.onPrimary)
        assertEquals(border, scheme.outline)
        assertEquals(materialBase.error, scheme.error)
    }

    @Test
    fun `oled uses dark preset swatches but has its own override layer`() {
        val palette = ColorThemePreset.NORD.palette(dark = true)
        val base = HapiTokensOled.withPreset(palette, dark = true)
        val materialBase = palette.colorScheme()
        val reset = ThemeColors(ThemeColorAppearance.OLED, preset = palette)
        assertSame(base, reset.applyTo(base))
        assertSame(materialBase, reset.applyTo(materialBase))
        assertEquals("#2e3440", reset.pickerValue(ThemeColorKey.BACKGROUND).hex)
        assertEquals("#3b4252", reset.pickerValue(ThemeColorKey.SURFACE).hex)
        assertEquals("#454a55", reset.pickerValue(ThemeColorKey.BORDER).hex)
        assertEquals("#414651", reset.pickerValue(ThemeColorKey.USER_BUBBLE).hex)

        val custom = ThemeColor.fromRgb(0x193959)
        val overridden = ThemeColors(ThemeColorAppearance.OLED, mapOf(ThemeColorKey.SURFACE to custom), palette)
        assertEquals(custom, overridden.pickerValue(ThemeColorKey.SURFACE))
        assertEquals(Color(0xff2b4966), overridden.applyTo(base).toolCardHoverBg)
        assertEquals(base.chatUserSurfaceBg, overridden.applyTo(base).chatUserSurfaceBg)
        val scheme = overridden.applyTo(materialBase)
        assertEquals(custom.color, scheme.surfaceContainerLow)
        assertEquals(materialBase.primary, scheme.primary)
        assertEquals(materialBase.background, scheme.background)
    }
}
