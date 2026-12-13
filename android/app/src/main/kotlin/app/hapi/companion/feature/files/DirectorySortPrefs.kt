package app.hapi.companion.feature.files

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * Browse/search sort persistence over the app-wide `hapi_prefs` DataStore —
 * the Android twin of web localStorage key `hapi-directory-sort` (web
 * `files.tsx` writes on every change, reads with validation and falls back to
 * `DEFAULT_DIRECTORY_SORT` on corrupt values). App-wide, not per session,
 * matching the web.
 */
class DirectorySortPrefs(private val dataStore: DataStore<Preferences>) {

    /** Current sort; emits again on every change. */
    val sort: Flow<DirectorySort> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map(::read)
        .distinctUntilChanged()

    suspend fun setSort(sort: DirectorySort) {
        dataStore.edit { write(it, sort) }
    }

    companion object {
        internal fun read(prefs: Preferences) = DirectorySort(
            field = DirectorySortField.fromStorageKey(prefs[FIELD_KEY]) ?: DirectorySortField.NAME,
            direction = DirectorySortDirection.fromStorageKey(prefs[DIRECTION_KEY]) ?: DirectorySortDirection.ASC,
        )

        internal fun write(prefs: MutablePreferences, sort: DirectorySort) {
            prefs[FIELD_KEY] = sort.field.storageKey
            prefs[DIRECTION_KEY] = sort.direction.storageKey
        }

        val FIELD_KEY: Preferences.Key<String> = stringPreferencesKey("directory_sort_field")
        val DIRECTION_KEY: Preferences.Key<String> = stringPreferencesKey("directory_sort_direction")
    }
}

/**
 * The files page's tab, remembered app-wide — the Android twin of web localStorage key `hapi-files-tab` (web
 * `files.tsx` `readFilesTab` validates and falls back to `changes`; `persistFilesTab` writes on every pick).
 */
class FilesTabPrefs(private val dataStore: DataStore<Preferences>) {

    val tab: Flow<FilesTab> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { prefs -> FilesTab.fromStorageKey(prefs[TAB_KEY]) ?: FilesTab.CHANGES }
        .distinctUntilChanged()

    suspend fun setTab(tab: FilesTab) {
        dataStore.edit { it[TAB_KEY] = tab.storageKey }
    }

    companion object {
        val TAB_KEY: Preferences.Key<String> = stringPreferencesKey("files_tab")
    }
}
