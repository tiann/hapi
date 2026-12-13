package app.hapi.companion.feature.settings

import android.app.Activity
import android.content.Context
import android.content.res.Configuration
import android.graphics.drawable.ColorDrawable
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.ui.graphics.toArgb
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.companion.ui.theme.HapiTokensDark
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.companion.ui.theme.HapiTokensOled
import app.hapi.companion.ui.theme.ThemeSchemeSource
import app.hapi.companion.ui.theme.resolveThemeSchemeSource

/**
 * The appearance choice as a cold start can read it *synchronously* (P6c):
 * the `hapi_prefs` DataStore is a coroutine read, so `MainActivity` used to
 * compose its first frames from `ThemeSettings()`'s follow-the-system default
 * and flash the system colors before the persisted light / OLED / preset /
 * Material-You choice arrived. This mirror is written whenever the resolved
 * theme changes ([ThemeStartup.paintFirstFrame] reads it) and read before the
 * first composition, the way `AppGraph.ready` seeds the roster.
 *
 * It also keeps the last *resolved window color*, which carries the custom
 * color overrides a per-appearance tint may have made — those live in their
 * own DataStore keys and cannot be recomputed synchronously.
 *
 * Plain `SharedPreferences`: three short values, no migration, and `apply()`
 * off the write path (theme flips are user-paced).
 */
class ThemeStartupSnapshot(context: Context) {

    private val prefs = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    /** What the last run left for the next first frame; null = nothing persisted yet (fresh install, cleared data). */
    fun read(): Snapshot? {
        val mode = prefs.getString(KEY_MODE, null) ?: return null
        return Snapshot(
            theme = ThemeSettings(
                mode = ThemeMode.fromStorageKey(mode),
                dynamicColor = prefs.getBoolean(KEY_DYNAMIC_COLOR, false),
                preset = ColorThemePreset.fromStorageKey(prefs.getString(KEY_PRESET, null)),
            ),
            windowBackgroundArgb = if (prefs.contains(KEY_WINDOW_BACKGROUND)) prefs.getInt(KEY_WINDOW_BACKGROUND, 0) else null,
        )
    }

    /** Records the appearance the composition resolved to, for the next process. No-op when nothing moved. */
    fun write(theme: ThemeSettings, windowBackgroundArgb: Int) {
        val current = read()
        if (current?.theme == theme && current.windowBackgroundArgb == windowBackgroundArgb) return
        prefs.edit()
            .putString(KEY_MODE, theme.mode.storageKey)
            .putBoolean(KEY_DYNAMIC_COLOR, theme.dynamicColor)
            .putString(KEY_PRESET, theme.preset.storageKey)
            .putInt(KEY_WINDOW_BACKGROUND, windowBackgroundArgb)
            .apply()
    }

    /** One mirrored appearance: the persisted choice plus the window color it resolved to. */
    data class Snapshot(val theme: ThemeSettings, val windowBackgroundArgb: Int?)

    internal companion object {
        /** The mirror's own preference file — separate from `hapi_prefs` so it can be read before any DataStore call. */
        const val FILE = "hapi_theme_startup"
        const val KEY_MODE = "theme_mode"
        const val KEY_DYNAMIC_COLOR = "theme_dynamic_color"
        const val KEY_PRESET = "theme_preset"
        const val KEY_WINDOW_BACKGROUND = "window_background"
    }
}

/**
 * The theme a cold start can know before the DataStore has been read (P6c).
 * Pure resolution over [ThemeSettings] and the tokens: no composition, no
 * suspend calls, so `MainActivity` can paint the window it is about to draw
 * the first frame on.
 */
object ThemeStartup {

    /** Follow the system, or the pinned choice — the same rule `MainActivity` composes `HapiTheme` with. */
    fun darkTheme(theme: ThemeSettings, systemDark: Boolean): Boolean = when (theme.mode) {
        ThemeMode.SYSTEM -> systemDark
        ThemeMode.LIGHT -> false
        ThemeMode.DARK, ThemeMode.OLED -> true
    }

    /** Whether the device is in night mode right now. */
    fun systemDark(context: Context): Boolean =
        (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    /**
     * The color behind the first frame: the canvas the resolved theme paints,
     * in the order [resolveThemeSchemeSource] resolves it — the last resolved
     * color when there is one (it carries custom overrides), else the preset's
     * own canvas, else the pure-black OLED canvas, else the wallpaper's
     * background under Material You, else the built-in light/dark canvas.
     */
    fun windowBackground(
        theme: ThemeSettings,
        systemDark: Boolean,
        storedArgb: Int?,
        context: Context,
    ): Int {
        if (storedArgb != null) return storedArgb
        val dark = darkTheme(theme, systemDark)
        val oled = theme.mode == ThemeMode.OLED
        val source = resolveThemeSchemeSource(
            preset = theme.preset,
            darkTheme = dark,
            dynamicColor = theme.dynamicColor,
            oled = oled,
            supportsDynamic = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S,
        )
        return when (source) {
            is ThemeSchemeSource.Preset -> source.palette.background.toArgb()
            ThemeSchemeSource.Oled -> HapiTokensOled.bg.toArgb()
            is ThemeSchemeSource.Dynamic ->
                dynamicBackground(context, source.dark).toArgb()
            ThemeSchemeSource.StaticDark -> HapiTokensDark.bg.toArgb()
            ThemeSchemeSource.StaticLight -> HapiTokensLight.bg.toArgb()
        }
    }

    /**
     * The wallpaper-derived scheme's background, API 31+ only.
     *
     * `resolveThemeSchemeSource` already refuses `Dynamic` below `S`, but the checker cannot see through it — so the
     * platform calls live behind an annotated function and the branch above stays readable.
     */
    @RequiresApi(Build.VERSION_CODES.S)
    private fun dynamicBackground(context: android.content.Context, dark: Boolean): androidx.compose.ui.graphics.Color =
        if (dark) dynamicDarkColorScheme(context).background else dynamicLightColorScheme(context).background

    /**
     * Paints the window the first Compose frame will cover and returns the
     * appearance that composition should start from — the mirrored one, or
     * the follow-the-system default when nothing has been persisted yet (a
     * fresh install still opens in the system's colors, not a guess).
     */
    fun paintFirstFrame(activity: Activity, snapshot: ThemeStartupSnapshot, systemDark: Boolean): ThemeSettings {
        val stored = snapshot.read()
        val theme = stored?.theme ?: ThemeSettings()
        val argb = windowBackground(theme, systemDark, stored?.windowBackgroundArgb, activity)
        activity.window.setBackgroundDrawable(ColorDrawable(argb))
        return theme
    }

    /** Repaints the window when the theme changes while the activity runs, so the next frame never shows the old canvas. */
    fun paintWindow(activity: Activity, argb: Int) {
        activity.window.setBackgroundDrawable(ColorDrawable(argb))
    }
}
