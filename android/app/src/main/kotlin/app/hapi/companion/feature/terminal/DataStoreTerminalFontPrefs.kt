package app.hapi.companion.feature.terminal

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.intPreferencesKey
import java.io.IOException
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

/** One app-wide font size shared by Terminal, Display settings and backup transfers. */
class DataStoreTerminalFontPrefs(private val dataStore: DataStore<Preferences>) : TerminalFontPrefs {
    private val prefs = dataStore.data.catch { error ->
        if (error is IOException) emit(emptyPreferences()) else throw error
    }

    val sizeSp = prefs.map { read(it) ?: TerminalFontSizes.DEFAULT }.distinctUntilChanged()

    override suspend fun load(): Int? = read(prefs.first())

    override suspend fun save(sizeSp: Int) {
        if (sizeSp in TerminalFontSizes.values) dataStore.edit { write(it, sizeSp) }
    }

    override suspend fun reset() {
        dataStore.edit { write(it, null) }
    }

    internal companion object {
        val KEY = intPreferencesKey("terminal_font_size_sp")

        fun read(prefs: Preferences): Int? = (prefs.asMap()[KEY] as? Int)?.takeIf { it in TerminalFontSizes.values }

        fun write(prefs: MutablePreferences, sizeSp: Int?) {
            if (sizeSp == null) prefs.remove(KEY) else prefs[KEY] = sizeSp
        }
    }
}
