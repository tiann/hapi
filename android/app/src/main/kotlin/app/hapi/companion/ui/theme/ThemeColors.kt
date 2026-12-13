package app.hapi.companion.ui.theme

import androidx.compose.material3.ColorScheme
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import kotlin.math.roundToInt

/** The effective appearance, not the saved mode (System follows Light or Dark). */
internal enum class ThemeColorAppearance(val storageKey: String) {
    LIGHT("light"),
    DARK("dark"),
    OLED("oled");

    val tokens: HapiTokenSet
        get() = when (this) {
            LIGHT -> HapiTokensLight
            DARK -> HapiTokensDark
            OLED -> HapiTokensOled
        }

    companion object {
        fun resolve(dark: Boolean, oled: Boolean): ThemeColorAppearance = when {
            oled -> OLED
            dark -> DARK
            else -> LIGHT
        }
    }
}

/** The IDs and order of `THEME_COLOR_KEYS` in the web client's `useThemeColors`. */
internal enum class ThemeColorKey(val storageKey: String) {
    BACKGROUND("background"),
    SURFACE("surface"),
    TEXT("text"),
    HINT("hint"),
    ACCENT("accent"),
    BORDER("border"),
    USER_BUBBLE("userBubble"),
}

/** The web picker accepts only opaque #rrggbb colors, persisted in lower case. */
@JvmInline
internal value class ThemeColor private constructor(val rgb: Int) {
    val hex: String get() = "#${rgb.toString(16).padStart(6, '0')}"
    val color: Color get() = Color(rgb or 0xff000000.toInt())

    fun mixToward(other: ThemeColor, weight: Double): ThemeColor {
        fun mix(shift: Int): Int {
            val from = (rgb shr shift) and 0xff
            val to = (other.rgb shr shift) and 0xff
            return (from + (to - from) * weight).roundToInt()
        }
        return fromRgb((mix(16) shl 16) or (mix(8) shl 8) or mix(0))
    }

    companion object {
        private val hexPattern = Regex("#[0-9a-fA-F]{6}")

        fun parse(value: String): ThemeColor? {
            val trimmed = value.trim()
            return if (hexPattern.matches(trimmed)) ThemeColor(trimmed.substring(1).toInt(16)) else null
        }

        fun fromRgb(rgb: Int): ThemeColor = ThemeColor(rgb and 0xffffff)
    }
}

/** Active appearance's sparse overrides, layered after a built-in or preset palette. */
internal class ThemeColors(
    val appearance: ThemeColorAppearance,
    val overrides: Map<ThemeColorKey, ThemeColor> = emptyMap(),
    private val preset: ThemePresetPalette? = null,
) {
    private val background = overrides[ThemeColorKey.BACKGROUND]?.color
    private val surface = overrides[ThemeColorKey.SURFACE]?.color
    private val text = overrides[ThemeColorKey.TEXT]?.color
    private val hint = overrides[ThemeColorKey.HINT]?.color
    private val accent = overrides[ThemeColorKey.ACCENT]?.color
    private val border = overrides[ThemeColorKey.BORDER]?.color
    private val userBubble = overrides[ThemeColorKey.USER_BUBBLE]?.color

    private val surfaceHover = overrides[ThemeColorKey.SURFACE]?.let {
        val contrast = if (appearance == ThemeColorAppearance.LIGHT) 0x000000 else 0xffffff
        it.mixToward(ThemeColor.fromRgb(contrast), 0.08).color
    }

    fun pickerValue(key: ThemeColorKey): ThemeColor = overrides[key] ?: ThemeColor.fromRgb(
        (preset?.pickerColor(key) ?: appearance.defaultPickerColor(key)).toArgb(),
    )

    /** Direct Web token mappings plus the two CSS aliases used by Android chat. */
    fun applyTo(tokens: HapiTokenSet): HapiTokenSet {
        if (overrides.isEmpty()) return tokens
        return tokens.copy(
            bg = background ?: tokens.bg,
            secondaryBg = surface ?: tokens.secondaryBg,
            dialogBg = surface ?: tokens.dialogBg,
            toolCardBg = surface ?: tokens.toolCardBg,
            toolGroupBg = surface ?: tokens.toolGroupBg,
            toolCardHoverBg = surfaceHover ?: tokens.toolCardHoverBg,
            reasoningBg = surface ?: tokens.reasoningBg,
            mdTableBg = surface ?: tokens.mdTableBg,
            codeBg = surface ?: tokens.codeBg,
            inlineCodeBg = surface ?: tokens.inlineCodeBg,
            fg = text ?: tokens.fg,
            chatUserFg = text ?: tokens.chatUserFg,
            inlineCodeFg = text ?: tokens.inlineCodeFg,
            hint = hint ?: tokens.hint,
            toolCardSubtitle = hint ?: tokens.toolCardSubtitle,
            link = accent ?: tokens.link,
            chatUserChipFg = accent ?: tokens.chatUserChipFg,
            border = border ?: tokens.border,
            divider = border ?: tokens.divider,
            chatUserBg = userBubble ?: tokens.chatUserBg,
            chatUserSurfaceBg = userBubble ?: tokens.chatUserSurfaceBg,
        )
    }

    /** Keep unaffected Material roles, including the wallpaper palette under Material You. */
    fun applyTo(scheme: ColorScheme): ColorScheme {
        if (overrides.isEmpty() || overrides.keys.singleOrNull() == ThemeColorKey.USER_BUBBLE) return scheme
        val onAccent = accent?.let(::contrastingText)
        val onHint = hint?.let(::contrastingText)
        return scheme.copy(
            background = background ?: scheme.background,
            surface = background ?: scheme.surface,
            surfaceDim = background ?: scheme.surfaceDim,
            surfaceContainerLowest = background ?: scheme.surfaceContainerLowest,
            onBackground = text ?: scheme.onBackground,
            onSurface = text ?: scheme.onSurface,
            onSecondaryContainer = text ?: scheme.onSecondaryContainer,
            onTertiaryContainer = text ?: scheme.onTertiaryContainer,
            secondary = hint ?: scheme.secondary,
            onSecondary = onHint ?: scheme.onSecondary,
            tertiary = hint ?: scheme.tertiary,
            onTertiary = onHint ?: scheme.onTertiary,
            onSurfaceVariant = hint ?: scheme.onSurfaceVariant,
            primary = accent ?: scheme.primary,
            onPrimary = onAccent ?: scheme.onPrimary,
            primaryContainer = accent ?: scheme.primaryContainer,
            onPrimaryContainer = onAccent ?: scheme.onPrimaryContainer,
            inversePrimary = accent ?: scheme.inversePrimary,
            secondaryContainer = surface ?: scheme.secondaryContainer,
            surfaceVariant = surfaceHover ?: scheme.surfaceVariant,
            surfaceContainerLow = surface ?: scheme.surfaceContainerLow,
            surfaceContainer = surface ?: scheme.surfaceContainer,
            surfaceContainerHigh = surface ?: scheme.surfaceContainerHigh,
            surfaceContainerHighest = surfaceHover ?: scheme.surfaceContainerHighest,
            outline = border ?: scheme.outline,
            outlineVariant = border ?: scheme.outlineVariant,
        )
    }
}

internal val LocalThemeColors = staticCompositionLocalOf { ThemeColors(ThemeColorAppearance.LIGHT) }

private fun ThemeColorAppearance.defaultPickerColor(key: ThemeColorKey): Color = when (key) {
    ThemeColorKey.BACKGROUND -> tokens.bg
    ThemeColorKey.SURFACE -> tokens.toolCardBg
    ThemeColorKey.TEXT -> tokens.fg
    ThemeColorKey.HINT -> tokens.hint
    ThemeColorKey.ACCENT -> tokens.link
    // The built-in Web swatches use opaque reference colors for the translucent border.
    ThemeColorKey.BORDER -> when (this) {
        ThemeColorAppearance.LIGHT -> Color(0xffe2e8f0)
        ThemeColorAppearance.DARK -> Color(0xff2a2a2c)
        ThemeColorAppearance.OLED -> Color(0xff1f1f22)
    }
    ThemeColorKey.USER_BUBBLE -> tokens.chatUserBg
}

private fun ThemePresetPalette.pickerColor(key: ThemeColorKey): Color = when (key) {
    ThemeColorKey.BACKGROUND -> background
    ThemeColorKey.SURFACE -> secondary
    ThemeColorKey.TEXT -> foreground
    ThemeColorKey.HINT -> hint
    ThemeColorKey.ACCENT -> accent
    ThemeColorKey.BORDER -> ThemeColor.fromRgb(background.toArgb())
        .mixToward(ThemeColor.fromRgb(border.toArgb()), if (isDark) 0.11 else 0.10).color
    ThemeColorKey.USER_BUBBLE -> surface
}

// Choose whichever of white or black gives the higher contrast on a custom Material fill.
private fun contrastingText(fill: Color): Color = if (relativeLuminance(fill) > 0.179) Color.Black else Color.White
