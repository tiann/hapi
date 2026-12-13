package app.hapi.companion.feature.chat.composer

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * The composer's `@`-mention fold (web `useMentionInactiveCollapsed`,
 * `hapi-mention-inactive-collapsed` in localStorage): whether the inactive
 * half of the session shortlist starts folded. Expanded is the default — the
 * web's absent key means "not collapsed" — and the key is only written for
 * the folded state, so a changed default still reaches anyone who never
 * folded it.
 */
interface MentionPrefs {
    /** True when the inactive half of the mention list is folded. */
    val inactiveCollapsed: Flow<Boolean>

    suspend fun setInactiveCollapsed(collapsed: Boolean)
}

/** Not persisted: tests, previews and surfaces that keep a fixed fold. */
class InMemoryMentionPrefs(initial: Boolean = false) : MentionPrefs {
    private val state = MutableStateFlow(initial)
    override val inactiveCollapsed: Flow<Boolean> = state
    override suspend fun setInactiveCollapsed(collapsed: Boolean) {
        state.value = collapsed
    }
}

/** DataStore impl over the app-wide `hapi_prefs` store; an unreadable store reads as unfolded. */
class DataStoreMentionPrefs(
    private val dataStore: DataStore<Preferences>,
) : MentionPrefs {

    override val inactiveCollapsed: Flow<Boolean> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map(::readInactiveCollapsed)
        .distinctUntilChanged()

    override suspend fun setInactiveCollapsed(collapsed: Boolean) {
        dataStore.edit { writeInactiveCollapsed(it, collapsed) }
    }

    companion object {
        internal val INACTIVE_COLLAPSED_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("mention_inactive_collapsed")

        internal fun readInactiveCollapsed(prefs: Preferences): Boolean = prefs[INACTIVE_COLLAPSED_KEY] ?: false

        /** Folded is `true`; unfolded is the absent key, as the web removes its localStorage entry. */
        internal fun writeInactiveCollapsed(prefs: MutablePreferences, collapsed: Boolean) {
            if (collapsed) prefs[INACTIVE_COLLAPSED_KEY] = true else prefs.remove(INACTIVE_COLLAPSED_KEY)
        }
    }
}