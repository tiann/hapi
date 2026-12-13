package app.hapi.companion.feature.settings

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.companion.ui.theme.ThemeColor
import app.hapi.companion.ui.theme.ThemeColorAppearance
import app.hapi.companion.ui.theme.ThemeColorKey
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * Theme choice (web `ThemeMode` twin plus the Android-only Material You
 * switch). [OLED] is the pure-black variant — it implies dark and disables
 * dynamic color at the [app.hapi.companion.ui.theme.HapiTheme] call site.
 */
enum class ThemeMode(val storageKey: String) {
    SYSTEM("system"),
    LIGHT("light"),
    DARK("dark"),
    OLED("oled");

    companion object {
        /** Unknown/corrupt stored values degrade to [SYSTEM]. */
        fun fromStorageKey(raw: String?): ThemeMode =
            entries.firstOrNull { it.storageKey == raw } ?: SYSTEM
    }
}

/**
 * The persisted appearance choice: follow the system's light/dark, in the
 * web client's own theme. [dynamicColor] (Material You) is opt-in, so a fresh
 * install looks like the web. [preset] is the web-parity color theme; the
 * default keeps the built-in theme in charge.
 */
data class ThemeSettings(
    val mode: ThemeMode = ThemeMode.SYSTEM,
    /** Material You wallpaper color (effective only on API 31+, non-OLED, no preset). */
    val dynamicColor: Boolean = false,
    val preset: ColorThemePreset = ColorThemePreset.DEFAULT,
)

/**
 * Appearance persistence over the app-wide `hapi_prefs` DataStore. Read at
 * `MainActivity.setContent` to drive `HapiTheme`, written by the settings
 * screen; unreadable prefs degrade to defaults (roster storage precedent).
 * The preset key is stored explicitly (including `"default"`) so "never
 * configured" and "deliberately back on default" persist identically —
 * the web client deletes its key instead, which DataStore keys cannot
 * express without conflating the two states.
 */
class ThemePrefs(private val dataStore: DataStore<Preferences>) {

    private val preferences = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }

    /** Current appearance settings; individual color overrides have their own flow. */
    val settings: Flow<ThemeSettings> = preferences
        .map(::read)
        .distinctUntilChanged()

    internal val themeColors: Flow<Map<ThemeColorAppearance, Map<ThemeColorKey, ThemeColor>>> = preferences
        .map(::readColors)
        .distinctUntilChanged()

    internal suspend fun setColor(appearance: ThemeColorAppearance, key: ThemeColorKey, color: ThemeColor) {
        dataStore.edit { it[COLOR_KEYS.getValue(appearance).getValue(key)] = color.hex }
    }

    internal suspend fun resetColor(appearance: ThemeColorAppearance, key: ThemeColorKey) {
        dataStore.edit { it.remove(COLOR_KEYS.getValue(appearance).getValue(key)) }
    }

    /** Like Web's Reset all, only clears the active appearance, in one transaction. */
    internal suspend fun resetAllColors(appearance: ThemeColorAppearance) {
        dataStore.edit { prefs -> COLOR_KEYS.getValue(appearance).values.forEach { prefs.remove(it) } }
    }

    suspend fun setMode(mode: ThemeMode) {
        dataStore.edit { it[MODE_KEY] = mode.storageKey }
    }

    suspend fun setDynamicColor(enabled: Boolean) {
        dataStore.edit { it[DYNAMIC_COLOR_KEY] = enabled }
    }

    suspend fun setPreset(preset: ColorThemePreset) {
        dataStore.edit { it[PRESET_KEY] = preset.storageKey }
    }

    companion object {
        internal fun read(prefs: Preferences): ThemeSettings = ThemeSettings(
            mode = ThemeMode.fromStorageKey(prefs[MODE_KEY]),
            dynamicColor = prefs[DYNAMIC_COLOR_KEY] ?: false,
            preset = ColorThemePreset.fromStorageKey(prefs[PRESET_KEY]),
        )

        internal fun readColors(prefs: Preferences): Map<ThemeColorAppearance, Map<ThemeColorKey, ThemeColor>> {
            val raw = prefs.asMap()
            return buildMap {
                for ((appearance, keys) in COLOR_KEYS) {
                    val colors = buildMap {
                        for ((key, prefKey) in keys) {
                            val color = (raw[prefKey] as? String)?.let { ThemeColor.parse(it) }
                            if (color != null) put(key, color)
                        }
                    }
                    if (colors.isNotEmpty()) put(appearance, colors)
                }
            }
        }

        internal fun writeTransferable(
            prefs: MutablePreferences,
            mode: ThemeMode,
            preset: ColorThemePreset,
            colors: Map<ThemeColorAppearance, Map<ThemeColorKey, ThemeColor>>,
        ) {
            prefs[MODE_KEY] = mode.storageKey
            prefs[PRESET_KEY] = preset.storageKey
            for ((appearance, keys) in COLOR_KEYS) {
                for ((key, prefKey) in keys) {
                    val color = colors[appearance]?.get(key)
                    if (color == null) prefs.remove(prefKey) else prefs[prefKey] = color.hex
                }
            }
        }

        val MODE_KEY: Preferences.Key<String> = stringPreferencesKey("theme_mode")
        val DYNAMIC_COLOR_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("theme_dynamic_color")
        val PRESET_KEY: Preferences.Key<String> = stringPreferencesKey("theme_preset")

        private val COLOR_KEYS = ThemeColorAppearance.entries.associateWith { appearance ->
            ThemeColorKey.entries.associateWith { key ->
                stringPreferencesKey("theme_color_${appearance.storageKey}_${key.storageKey}")
            }
        }
    }
}
