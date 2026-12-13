package app.hapi.companion.ui.theme

import android.os.Build
import androidx.compose.foundation.LocalOverscrollFactory
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.rememberTextMeasurer
import app.hapi.companion.HapiApp

/**
 * Neutral (hue-free) surface ladders mirroring iOS `HapiTheme.light/.dark`.
 * Material You's schemes tint every surface with the wallpaper's hue, so
 * [NeutralChatSurfaces] reapplies these over it and only the accent roles
 * carry color. They are Material You's alone: every other theme is the web
 * client's tokens ([HapiTokenSet]).
 */
private fun ColorScheme.withNeutralSurfaces(dark: Boolean): ColorScheme = if (dark) {
    copy(
        background = Color(0xFF0F1115),
        onBackground = Color(0xFFE8EAED),
        surface = Color(0xFF0F1115),
        onSurface = Color(0xFFE8EAED),
        surfaceVariant = Color(0xFF23272F),
        onSurfaceVariant = Color(0xFFA8ADB8),
        surfaceTint = Color(0xFF6E7481),
        surfaceBright = Color(0xFF2A2E37),
        surfaceDim = Color(0xFF0F1115),
        surfaceContainerLowest = Color(0xFF0B0D10),
        surfaceContainerLow = Color(0xFF14171C),
        surfaceContainer = Color(0xFF181B22),
        surfaceContainerHigh = Color(0xFF1E2129),
        surfaceContainerHighest = Color(0xFF262A33),
        outline = Color(0xFF6E7481),
        outlineVariant = Color(0xFF2A2E37),
        inverseSurface = Color(0xFFE8EAED),
        inverseOnSurface = Color(0xFF1C1D22),
    )
} else {
    copy(
        background = Color(0xFFFFFFFF),
        onBackground = Color(0xFF1C1D22),
        surface = Color(0xFFFFFFFF),
        onSurface = Color(0xFF1C1D22),
        surfaceVariant = Color(0xFFEEF0F3),
        onSurfaceVariant = Color(0xFF52555E),
        surfaceTint = Color(0xFF8A8D96),
        surfaceBright = Color(0xFFFFFFFF),
        surfaceDim = Color(0xFFE2E4E8),
        surfaceContainerLowest = Color(0xFFFFFFFF),
        surfaceContainerLow = Color(0xFFF6F7F9),
        surfaceContainer = Color(0xFFF1F3F5),
        surfaceContainerHigh = Color(0xFFECEEF1),
        surfaceContainerHighest = Color(0xFFE5E7EB),
        outline = Color(0xFF8A8D96),
        outlineVariant = Color(0xFFE5E7EB),
        inverseSurface = Color(0xFF2B2D33),
        inverseOnSurface = Color(0xFFF1F3F5),
    )
}

/**
 * Material3 theme for the HAPI companion app.
 *
 * The built-in light/dark/OLED themes are the web client's: their Material
 * roles come from the generated token sets ([HapiTokensLight] and siblings,
 * through [HapiTokenSet.toColorScheme]). Dynamic color (Material You) is an
 * opt-in on Android 12+ instead. Also provides the theme's tokens twice:
 * [LocalHapiTokens], named after the web stylesheet, and
 * [LocalHapiExtendedColors] (markdown/code/diff reading colors, see
 * [HapiExtendedColors]).
 *
 * [oled] selects the pure-black variant (implies dark, disables dynamic
 * color); the settings screen wires it up later -- callers default to the
 * regular schemes. [preset] selects a named color theme (web parity, see
 * [ColorThemePreset]): a preset overrides the dynamic and OLED schemes --
 * it never derives from the wallpaper -- and OLED mode renders its dark
 * palette, exactly how the web client layers `data-color-theme` over
 * `data-theme`. [typography] defaults to the app-wide scale derived from
 * [HapiTypography]'s reading tokens, so every Material widget and every
 * direct token consumer share one type system.
 */
/**
 * Which color scheme [HapiTheme] should paint, resolved from the settings
 * before any Android framework type (context, Build constants) enters the
 * picture so the ordering itself stays JVM-testable.
 */
internal sealed interface ThemeSchemeSource {
    /**
     * A named preset's palette. A preset wins over OLED, dynamic color, and
     * the static schemes — it never derives from the wallpaper — and under
     * OLED it resolves to its *dark* seed set, exactly how the web client
     * layers `data-color-theme` over `data-theme` (oled maps onto the dark
     * palette there too).
     */
    data class Preset(val palette: ThemePresetPalette) : ThemeSchemeSource

    /** The built-in pure-black OLED scheme (never combined with dynamic color). */
    data object Oled : ThemeSchemeSource

    /** Material You; [dark] picks the tone set. */
    data class Dynamic(val dark: Boolean) : ThemeSchemeSource

    /** The built-in static schemes. */
    data object StaticDark : ThemeSchemeSource
    data object StaticLight : ThemeSchemeSource
}

/**
 * The theme resolution order: `preset > oled > dynamic color > static
 * light/dark`. [supportsDynamic] stands in for
 * `Build.VERSION.SDK_INT >= Build.VERSION_CODES.S` so tests can drive the
 * full settings matrix on the JVM.
 */
internal fun resolveThemeSchemeSource(
    preset: ColorThemePreset,
    darkTheme: Boolean,
    dynamicColor: Boolean,
    oled: Boolean,
    supportsDynamic: Boolean,
): ThemeSchemeSource = when {
    preset != ColorThemePreset.DEFAULT -> ThemeSchemeSource.Preset(
        preset.palette(dark = darkTheme || oled),
    )
    oled -> ThemeSchemeSource.Oled
    dynamicColor && supportsDynamic -> ThemeSchemeSource.Dynamic(darkTheme)
    darkTheme -> ThemeSchemeSource.StaticDark
    else -> ThemeSchemeSource.StaticLight
}

@Composable
fun HapiTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    dynamicColor: Boolean = false,
    oled: Boolean = false,
    preset: ColorThemePreset = ColorThemePreset.DEFAULT,
    typography: Typography = HapiTypography.scale,
    content: @Composable () -> Unit,
) {
    val schemeSource = resolveThemeSchemeSource(
        preset = preset,
        darkTheme = darkTheme,
        dynamicColor = dynamicColor,
        oled = oled,
        supportsDynamic = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S,
    )
    val presetPalette = (schemeSource as? ThemeSchemeSource.Preset)?.palette
    val appearance = ThemeColorAppearance.resolve(dark = darkTheme, oled = oled)
    val builtInTokens = appearance.tokens
    // Reuse the app's ThemePrefs at the root, before MainActivity provides LocalAppGraph.
    // Previews and standalone hosts without HapiApp keep the existing theme defaults.
    val themePrefs = (LocalContext.current.applicationContext as? HapiApp)?.appGraph?.themePrefs
    val colorGroups = themePrefs?.themeColors?.collectAsState(initial = emptyMap())?.value
    val overrides = colorGroups?.get(appearance).orEmpty()
    val themeColors = remember(appearance, overrides, presetPalette) {
        ThemeColors(appearance, overrides, presetPalette)
    }
    val baseTokens = presetPalette?.let { builtInTokens.withPreset(it, dark = darkTheme || oled) } ?: builtInTokens
    val tokens = themeColors.applyTo(baseTokens)
    val baseColorScheme = when (val source = schemeSource) {
        is ThemeSchemeSource.Preset -> source.palette.colorScheme()
        ThemeSchemeSource.Oled, ThemeSchemeSource.StaticDark, ThemeSchemeSource.StaticLight ->
            builtInTokens.toColorScheme()
        is ThemeSchemeSource.Dynamic ->
            // The resolver only emits Dynamic when the passed SDK gate says
            // the device runs Android 12+, but that guard crosses a function
            // boundary lint cannot track — keep the check local to the branch.
            // The static arms are unreachable today and fail safe if the two
            // ever disagree.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val context = LocalContext.current
                if (source.dark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
            } else if (source.dark) {
                HapiTokensDark.toColorScheme()
            } else {
                HapiTokensLight.toColorScheme()
            }
    }
    // Under Material You the transcript still reads from the web's tokens,
    // the same way it keeps its neutral surfaces (see [NeutralChatSurfaces]).
    val extendedColors = tokens.toExtendedColors()
    // The app's `Text` measures how a paragraph of Latin letters would sit in
    // a style; one measurer serves every text of the composition.
    val lineBoxes = rememberTextMeasurer(cacheSize = 64)

    // Disable Android 12+'s stretch ("jelly") overscroll across every list,
    // transcript, dialog and sheet in the app; PullToRefreshBox uses nested
    // scroll and stays unaffected.
    CompositionLocalProvider(
        LocalOverscrollFactory provides null,
        LocalHapiExtendedColors provides extendedColors,
        LocalHapiTokens provides tokens,
        LocalThemeColors provides themeColors,
        LocalThemeSchemeSource provides schemeSource,
        LocalLineBoxes provides lineBoxes,
    ) {
        MaterialTheme(
            colorScheme = themeColors.applyTo(baseColorScheme),
            typography = typography,
            content = content,
        )
    }
}

internal val LocalThemeSchemeSource = staticCompositionLocalOf<ThemeSchemeSource> { ThemeSchemeSource.StaticLight }

/**
 * Keeps conversation surfaces neutral under Material You: the wallpaper still
 * drives accent roles, but the canvas, containers and on-surface text use a
 * fixed gray ladder. The built-in themes, presets and OLED already carry
 * their own palette and pass through unchanged.
 */
@Composable
fun NeutralChatSurfaces(content: @Composable () -> Unit) {
    val source = LocalThemeSchemeSource.current
    if (source !is ThemeSchemeSource.Dynamic) {
        content()
        return
    }
    val neutralScheme = MaterialTheme.colorScheme.withNeutralSurfaces(source.dark)
    MaterialTheme(
        colorScheme = LocalThemeColors.current.applyTo(neutralScheme),
        typography = MaterialTheme.typography,
        shapes = MaterialTheme.shapes,
        content = content,
    )
}
