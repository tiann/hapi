package app.hapi.companion.di

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import app.hapi.companion.feature.sessions.GroupDisplaySettings
import app.hapi.companion.feature.sessions.SessionGroupDisplayPrefs
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/** One JSON blob per hub in `hapi_prefs`; collapse overrides remain in their separate store. */
internal class DataStoreSessionGroupDisplayPrefs(
    private val dataStore: DataStore<Preferences>,
) : SessionGroupDisplayPrefs {

    override fun settings(hubKey: String): Flow<GroupDisplaySettings> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { prefs -> read(prefs, hubKey) }
        .distinctUntilChanged()

    override suspend fun setName(hubKey: String, groupKey: String, name: String?) {
        update(hubKey) { current ->
            val names = current.names.toMutableMap()
            if (name.isNullOrBlank()) names.remove(groupKey) else names[groupKey] = name.trim()
            current.copy(names = names)
        }
    }

    override suspend fun setPinned(hubKey: String, groupKey: String, pinned: Boolean) {
        update(hubKey) { current ->
            val pinnedKeys = current.pinned.toMutableSet()
            if (pinned) pinnedKeys += groupKey else pinnedKeys -= groupKey
            current.copy(pinned = pinnedKeys)
        }
    }

    override suspend fun replace(hubKey: String, settings: GroupDisplaySettings) {
        dataStore.edit { write(it, hubKey, settings) }
    }

    private suspend fun update(hubKey: String, edit: (GroupDisplaySettings) -> GroupDisplaySettings) {
        dataStore.edit { write(it, hubKey, edit(read(it, hubKey))) }
    }

    companion object {
        const val PREFIX = "display:"
        fun key(hubKey: String): Preferences.Key<String> = stringPreferencesKey("$PREFIX$hubKey")

        fun read(prefs: Preferences, hubKey: String): GroupDisplaySettings =
            SessionGroupDisplayPrefs.decode(prefs.asMap()[key(hubKey)] as? String)

        fun write(prefs: MutablePreferences, hubKey: String, settings: GroupDisplaySettings) {
            if (settings.names.isEmpty() && settings.pinned.isEmpty()) prefs.remove(key(hubKey))
            else prefs[key(hubKey)] = SessionGroupDisplayPrefs.encode(settings)
        }
    }
}
