package app.hapi.companion.feature.chat

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import app.hapi.protocol.markdown.HrefPolicy
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * The URI schemes the user chose to always allow (web `hapi-allowed-schemes`
 * in localStorage, `markdown-text.tsx`'s `useAllowedSchemes`): a
 * [HrefDecision.ConfirmFirst] link of an allowed scheme opens without the
 * dialog. [allowed] is already sanitised — a deny-listed scheme is never in
 * it, whatever the store holds (`HrefPolicy.sanitiseAllowedSchemes`).
 */
interface AllowedLinkSchemes {
    val allowed: Flow<Set<String>>

    /**
     * Web `allow`: remembers [scheme]. Nothing is kept of a scheme that may
     * not be always allowed — a deny-listed one, or not a scheme name.
     */
    suspend fun allow(scheme: String)
}

/** An in-memory set (tests, previews). */
class MemoryAllowedLinkSchemes(initial: Set<String> = emptySet()) : AllowedLinkSchemes {
    private val backing = kotlinx.coroutines.flow.MutableStateFlow(HrefPolicy.sanitiseAllowedSchemes(initial))
    override val allowed: Flow<Set<String>> = backing
    override suspend fun allow(scheme: String) {
        if (!HrefPolicy.isAlwaysAllowable(scheme)) return
        backing.value = backing.value + scheme.lowercase()
    }
}

/**
 * Process-wide allow-set DataStore. Its own file, as the recent skills and the
 * group-collapse prefs have theirs: written only when a scheme is allowed.
 */
internal val Context.allowedLinkSchemesDataStore: DataStore<Preferences> by preferencesDataStore(name = "allowed_link_schemes")

/** [AllowedLinkSchemes] over a Preferences DataStore: one string set under the web's own storage key. */
class DataStoreAllowedLinkSchemes(private val dataStore: DataStore<Preferences>) : AllowedLinkSchemes {

    override val allowed: Flow<Set<String>> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { prefs -> HrefPolicy.sanitiseAllowedSchemes(prefs[KEY].orEmpty()) }
        .distinctUntilChanged()

    override suspend fun allow(scheme: String) {
        if (!HrefPolicy.isAlwaysAllowable(scheme)) return
        dataStore.edit { prefs ->
            prefs[KEY] = prefs[KEY].orEmpty() + scheme.lowercase()
        }
    }

    companion object {
        /** Web `STORAGE_KEY`, as the preference's name. */
        val KEY = stringSetPreferencesKey("hapi-allowed-schemes")
    }
}
