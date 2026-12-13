package app.hapi.companion.feature.settings

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.companion.ui.theme.ThemeColor
import app.hapi.companion.ui.theme.ThemeColorAppearance
import app.hapi.companion.ui.theme.ThemeColorKey
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * Theme/language pref round-trips against a real temp-file Preferences
 * DataStore (pure JVM), including the cold-start reload path and unknown-value
 * degradation.
 */
class ThemePrefsTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun newScope(): CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private fun storeFile(name: String): File = File(tmp.root, "$name.preferences_pb")

    @Test
    fun `theme settings round-trip and survive a cold start`() = runTest {
        val file = storeFile("theme")

        val firstScope = newScope()
        try {
            val prefs = ThemePrefs(PreferenceDataStoreFactory.create(scope = firstScope) { file })
            // A fresh install paints the web client's theme; Material You is opt-in.
            assertEquals(ThemeSettings(ThemeMode.SYSTEM), prefs.settings.first())
            assertEquals(false, prefs.settings.first().dynamicColor)

            prefs.setMode(ThemeMode.OLED)
            prefs.setDynamicColor(false)
            assertEquals(ThemeSettings(ThemeMode.OLED, dynamicColor = false), prefs.settings.first())
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        // "Second process": a fresh DataStore over the same file.
        val secondScope = newScope()
        try {
            val prefs = ThemePrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertEquals(ThemeSettings(ThemeMode.OLED, dynamicColor = false), prefs.settings.first())
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `every theme mode round-trips through its storage key`() = runTest {
        val scope = newScope()
        try {
            val prefs = ThemePrefs(PreferenceDataStoreFactory.create(scope = scope) { storeFile("modes") })
            for (mode in ThemeMode.entries) {
                prefs.setMode(mode)
                assertEquals(mode, prefs.settings.first().mode)
            }
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `unknown stored values degrade to defaults`() = runTest {
        val scope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = scope) { storeFile("junk") }
            dataStore.edit {
                it[ThemePrefs.MODE_KEY] = "amoled-ultra"
                it[LanguagePrefs.LANGUAGE_KEY] = "klingon"
                it[ThemePrefs.PRESET_KEY] = "windows-95"
            }
            assertEquals(ThemeMode.SYSTEM, ThemePrefs(dataStore).settings.first().mode)
            // Unknown language keys degrade to follow-system (B-M5a default).
            assertEquals(AppLanguage.SYSTEM, LanguagePrefs(dataStore).language.first())
            // Unknown preset ids degrade to the built-in schemes.
            assertEquals(
                ColorThemePreset.DEFAULT,
                ThemePrefs(dataStore).settings.first().preset,
            )
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `color theme preset round-trips and survives a cold start`() = runTest {
        val file = storeFile("preset")

        val firstScope = newScope()
        try {
            val prefs = ThemePrefs(PreferenceDataStoreFactory.create(scope = firstScope) { file })
            prefs.setPreset(ColorThemePreset.NORD)
            assertEquals(
                ColorThemePreset.NORD,
                prefs.settings.first().preset,
            )
            // Switching back stores "default" explicitly: "never configured"
            // and "deliberately default" persist identically on Android,
            // where the key always carries a value.
            prefs.setPreset(ColorThemePreset.DEFAULT)
            assertEquals(
                ColorThemePreset.DEFAULT,
                prefs.settings.first().preset,
            )
            prefs.setPreset(ColorThemePreset.NORD)
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        val secondScope = newScope()
        try {
            val prefs = ThemePrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertEquals(
                ColorThemePreset.NORD,
                prefs.settings.first().preset,
            )
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `all seven colors survive a cold start and reset only their own appearance`() = runTest {
        val file = storeFile("theme-colors")
        val choices = ThemeColorAppearance.entries.associateWith { appearance ->
            ThemeColorKey.entries.associateWith { key ->
                ThemeColor.fromRgb((appearance.ordinal + 1) * 0x100000 + (key.ordinal + 1) * 0x010101)
            }
        }
        val appearanceSettings = ThemeSettings(ThemeMode.OLED, preset = ColorThemePreset.NORD)
        suspend fun withPrefs(action: suspend (ThemePrefs) -> Unit) {
            val scope = newScope()
            try {
                action(ThemePrefs(PreferenceDataStoreFactory.create(scope = scope) { file }))
            } finally {
                scope.coroutineContext[Job]?.cancelAndJoin()
            }
        }

        withPrefs { prefs ->
            assertEquals(emptyMap(), prefs.themeColors.first())
            for ((appearance, colors) in choices) {
                for ((key, color) in colors) prefs.setColor(appearance, key, color)
            }
            prefs.setMode(appearanceSettings.mode)
            prefs.setPreset(appearanceSettings.preset)
        }

        withPrefs { prefs ->
            assertEquals(choices, prefs.themeColors.first())
            val oled = ThemeColorAppearance.OLED
            val remaining = choices + (oled to (choices.getValue(oled) - ThemeColorKey.USER_BUBBLE))
            prefs.resetColor(oled, ThemeColorKey.USER_BUBBLE)
            assertEquals(remaining, prefs.themeColors.first())
            // Reset all is scoped to the chosen appearance; it never clears another group or the preset.
            prefs.resetAllColors(ThemeColorAppearance.DARK)
            assertEquals(remaining - ThemeColorAppearance.DARK, prefs.themeColors.first())
            assertEquals(appearanceSettings, prefs.settings.first())
        }
    }

    @Test
    fun `color preference read ignores invalid keys and normalizes hex`() = runTest {
        val scope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = scope) { storeFile("corrupt-colors") }
            val accent = stringPreferencesKey("theme_color_light_accent")
            dataStore.edit {
                it[accent] = "  #Ab12CD  "
                it[stringPreferencesKey("theme_color_light_background")] = "#abcdef00"
                it[intPreferencesKey("theme_color_light_hint")] = 42
                it[stringPreferencesKey("theme_color_system_accent")] = "#000000"
            }
            val prefs = ThemePrefs(dataStore)
            val loaded = prefs.themeColors.first()
            assertEquals(mapOf(ThemeColorAppearance.LIGHT to mapOf(ThemeColorKey.ACCENT to ThemeColor.fromRgb(0xab12cd))), loaded)
            prefs.setColor(ThemeColorAppearance.LIGHT, ThemeColorKey.ACCENT, loaded.getValue(ThemeColorAppearance.LIGHT).getValue(ThemeColorKey.ACCENT))
            assertEquals("#ab12cd", dataStore.data.first()[accent])
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `language choice round-trips and coexists with theme keys`() = runTest {
        val scope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = scope) { storeFile("lang") }
            val language = LanguagePrefs(dataStore)
            val theme = ThemePrefs(dataStore)

            // Nothing stored yet: follow-system is the B-M5a default.
            assertEquals(AppLanguage.SYSTEM, language.language.first())
            language.setLanguage(AppLanguage.SIMPLIFIED_CHINESE)
            theme.setMode(ThemeMode.DARK)

            assertEquals(AppLanguage.SIMPLIFIED_CHINESE, language.language.first())
            assertEquals(ThemeMode.DARK, theme.settings.first().mode)
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }
}
