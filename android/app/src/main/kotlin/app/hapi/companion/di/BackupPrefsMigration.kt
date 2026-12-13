package app.hapi.companion.di

import android.content.Context
import androidx.datastore.core.DataMigration
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import app.hapi.companion.feature.terminal.DataStoreTerminalFontPrefs
import app.hapi.companion.feature.terminal.TerminalFontSizes
import kotlinx.coroutines.flow.first

/** Runs before the first hapi_prefs read/write, committing the copied values and marker together. */
internal class BackupPrefsMigration(
    private val context: Context,
    private val legacyGroups: DataStore<Preferences>,
) : DataMigration<Preferences> {
    override suspend fun shouldMigrate(currentData: Preferences): Boolean = currentData[MIGRATED] != true

    override suspend fun migrate(currentData: Preferences): Preferences {
        val legacyFont = context.getSharedPreferences("terminal_prefs", Context.MODE_PRIVATE).all["font_size_sp"] as? Int
        // Do not fall back to an empty old store on read failure: that would permanently lose settings.
        val groups = legacyGroups.data.first()
        val next = currentData.toMutablePreferences()
        if (legacyFont != null && legacyFont in TerminalFontSizes.values && DataStoreTerminalFontPrefs.KEY !in next) {
            DataStoreTerminalFontPrefs.write(next, legacyFont)
        }
        for (key in groups.asMap().keys) {
            val name = key.name
            if (!name.startsWith(DataStoreSessionGroupDisplayPrefs.PREFIX)) continue
            val hub = name.removePrefix(DataStoreSessionGroupDisplayPrefs.PREFIX)
            if (hub.isBlank() || DataStoreSessionGroupDisplayPrefs.key(hub) in next) continue
            val settings = DataStoreSessionGroupDisplayPrefs.read(groups, hub)
            if (settings.names.isNotEmpty() || settings.pinned.isNotEmpty()) {
                DataStoreSessionGroupDisplayPrefs.write(next, hub, settings)
            }
        }
        next[MIGRATED] = true
        return next
    }

    // The old stores are read-only for these migrated fields. The durable marker prevents a later
    // reset or empty import from re-reading them, even if their legacy contents remain on disk.
    override suspend fun cleanUp() = Unit

    companion object {
        val MIGRATED = booleanPreferencesKey("settings_backup_prefs_migrated_v1")
    }
}
