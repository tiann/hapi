package app.hapi.companion.feature.settings

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * App language choice. [ENGLISH]/[SIMPLIFIED_CHINESE]/[RUSSIAN]/[JAPANESE] mirror the
 * web's locales; [SYSTEM] is the Android-only default — follow the device language
 * (empty per-app locale list). Legacy Android backups used `zh-Hans`.
 *
 * MainActivity applies committed app-language selections through AppCompat. Once acknowledged, the
 * OS/AppCompat keeps the locale; starting the app does not overwrite external system choices.
 */
enum class AppLanguage(val storageKey: String, val localeTags: String) {
    SYSTEM("system", ""),
    ENGLISH("en", "en"),
    SIMPLIFIED_CHINESE("zh-CN", "zh-Hans"),
    RUSSIAN("ru", "ru"),
    JAPANESE("ja", "ja");

    companion object {
        fun fromStorageKey(raw: String?): AppLanguage = when (raw) {
            "zh-Hans" -> SIMPLIFIED_CHINESE
            else -> entries.firstOrNull { it.storageKey == raw } ?: SYSTEM
        }
    }
}

/** A locale side effect that may outlive the screen or process which committed it. */
internal data class PendingAppLanguage(val language: AppLanguage, val generation: Long)

/** Language persistence over the app-wide `hapi_prefs` DataStore. */
class LanguagePrefs(private val dataStore: DataStore<Preferences>) {
    private val preferences = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }

    val language: Flow<AppLanguage> = preferences.map(::read).distinctUntilChanged()
    internal val pendingApplication: Flow<PendingAppLanguage?> = preferences.map(::pending).distinctUntilChanged()

    suspend fun setLanguage(language: AppLanguage) {
        dataStore.edit { commit(it, language) }
    }

    internal suspend fun acknowledgeApplication(applied: PendingAppLanguage) {
        dataStore.edit { prefs ->
            if (pending(prefs) == applied) prefs.remove(PENDING_GENERATION_KEY)
        }
    }

    companion object {
        val LANGUAGE_KEY: Preferences.Key<String> = stringPreferencesKey("app_language")
        private val GENERATION_KEY = longPreferencesKey("app_language_generation")
        private val PENDING_GENERATION_KEY = longPreferencesKey("app_language_pending_generation")

        internal fun read(prefs: Preferences): AppLanguage = AppLanguage.fromStorageKey(prefs[LANGUAGE_KEY])

        internal fun pending(prefs: Preferences): PendingAppLanguage? =
            prefs[PENDING_GENERATION_KEY]?.let { PendingAppLanguage(read(prefs), it) }

        internal fun commit(prefs: MutablePreferences, language: AppLanguage) {
            val next = (prefs[GENERATION_KEY] ?: 0L) + 1L
            prefs[LANGUAGE_KEY] = language.storageKey
            prefs[GENERATION_KEY] = next
            prefs[PENDING_GENERATION_KEY] = next
        }
    }
}
