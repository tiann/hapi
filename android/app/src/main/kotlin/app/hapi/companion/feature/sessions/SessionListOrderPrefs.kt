package app.hapi.companion.feature.sessions

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import app.hapi.companion.feature.settings.DataStoreDisplayPrefs
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update

/**
 * Session-list view persistence (sort key + Active first + the persisted
 * status/unread-only filters, and — P6k — the machine pick). The web stores
 * all of these in one place (`useSessionListView` / `useSessionListMachineFilter`
 * localStorage keys, observed across tabs); Android splits it into ordering
 * plus the persisted row filters — the remaining sheet conditions and the
 * date range stay transient on the ViewModel.
 */
interface SessionListOrderStore {
    val order: Flow<SessionListOrder>
    suspend fun setSort(sort: SessionListSort)
    suspend fun setActiveFirst(enabled: Boolean)

    /**
     * Web `hapi-session-list-status` twin. Persistent stores emit All when
     * reset; null is reserved for surfaces without a persisted value.
     */
    val status: Flow<SessionListStatus?>
        get() = flowOf(null)

    /** Web `hapi-session-list-unread-only` twin; persistent stores emit false on reset. */
    val unreadOnly: Flow<Boolean?>
        get() = flowOf(null)

    /**
     * Web `hapi-session-list-machine-filter` twin: the machine id (or
     * [UNKNOWN_MACHINE_ID]) the operator last narrowed the list to, null for
     * All. App-wide like the web's localStorage key — the machine ids differ
     * per hub, but the one view choice follows the operator. A pick no
     * machine answers any more falls back to All (the web keeps the key and
     * ignores it; the ViewModel clears it here).
     */
    val machineFilter: Flow<String?>
        get() = flowOf(null)

    suspend fun setStatus(status: SessionListStatus?) {}

    suspend fun setUnreadOnly(enabled: Boolean) {}

    suspend fun setMachineFilter(machineId: String?) {}

    suspend fun replaceFilters(status: SessionListStatus?, unreadOnly: Boolean) {
        setStatus(status)
        setUnreadOnly(unreadOnly)
    }
}

/** The first valid modern status wins, including explicit All. */
internal fun sessionListStatusFromSettings(modern: String?, legacyActiveOnly: Boolean): SessionListStatus =
    SessionListStatus.entries.firstOrNull { it.storageKey == modern }
        ?: if (legacyActiveOnly) SessionListStatus.Active else SessionListStatus.All

/** Not persisted: tests, previews and surfaces that keep a fixed order (share picker passes the base order). */
class InMemorySessionListOrderStore(initial: SessionListOrder = SessionListOrder.Default) : SessionListOrderStore {
    private val state = MutableStateFlow(initial)
    private val statusState = MutableStateFlow<SessionListStatus?>(null)
    private val unreadState = MutableStateFlow<Boolean?>(null)
    private val machineState = MutableStateFlow<String?>(null)
    override val order: Flow<SessionListOrder> = state
    override val status: Flow<SessionListStatus?> = statusState
    override val unreadOnly: Flow<Boolean?> = unreadState
    override val machineFilter: Flow<String?> = machineState
    override suspend fun setSort(sort: SessionListSort) = state.update { it.copy(sort = sort) }
    override suspend fun setActiveFirst(enabled: Boolean) = state.update { it.copy(activeFirst = enabled) }
    override suspend fun setStatus(status: SessionListStatus?) { statusState.value = status ?: SessionListStatus.All }
    override suspend fun setUnreadOnly(enabled: Boolean) { unreadState.value = enabled }
    override suspend fun setMachineFilter(machineId: String?) { machineState.value = machineId?.takeIf { it.isNotBlank() } }
}

/**
 * App-wide persistence over the `hapi_prefs` DataStore. Defaults are stored
 * as absent keys (web removes its keys too), so a changed default reaches
 * users who never chose; unreadable prefs degrade to defaults. Scope is
 * app-wide like the web's localStorage: machine ids and session lists differ
 * per hub, but one view choice follows the operator (web never scoped it).
 */
class SessionListOrderPrefs(private val dataStore: DataStore<Preferences>) : SessionListOrderStore {

    override val order: Flow<SessionListOrder> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map(::readOrder)
        .distinctUntilChanged()

    override val status: Flow<SessionListStatus?> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map(::readStatus)
        .distinctUntilChanged()

    override val unreadOnly: Flow<Boolean?> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map(::readUnreadOnly)
        .distinctUntilChanged()

    override val machineFilter: Flow<String?> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map(::readMachineFilter)
        .distinctUntilChanged()

    override suspend fun setSort(sort: SessionListSort) {
        dataStore.edit { writeSort(it, sort) }
    }

    override suspend fun setActiveFirst(enabled: Boolean) {
        dataStore.edit { writeActiveFirst(it, enabled) }
    }

    override suspend fun setStatus(status: SessionListStatus?) {
        dataStore.edit { writeStatus(it, status) }
    }

    override suspend fun setUnreadOnly(enabled: Boolean) {
        dataStore.edit { writeUnreadOnly(it, enabled) }
    }

    override suspend fun setMachineFilter(machineId: String?) {
        dataStore.edit { writeMachineFilter(it, machineId) }
    }

    override suspend fun replaceFilters(status: SessionListStatus?, unreadOnly: Boolean) {
        dataStore.edit { writeFilters(it, status, unreadOnly) }
    }

    companion object {
        internal fun readOrder(prefs: Preferences) = SessionListOrder(
            sort = SessionListSort.fromStorageKey(prefs[SORT_KEY]),
            activeFirst = prefs[ACTIVE_FIRST_KEY] ?: SessionListOrder.Default.activeFirst,
        )

        internal fun readStatus(prefs: Preferences): SessionListStatus =
            sessionListStatusFromSettings(prefs[STATUS_KEY], prefs[DataStoreDisplayPrefs.SHOW_ACTIVE_ONLY_KEY] == true)

        internal fun readUnreadOnly(prefs: Preferences): Boolean = prefs[UNREAD_ONLY_KEY] ?: false

        /** A blank stored value is All (web `parseSessionListMachineFilter`). */
        internal fun readMachineFilter(prefs: Preferences): String? =
            prefs[MACHINE_FILTER_KEY]?.takeIf { it.isNotBlank() }

        internal fun writeOrder(prefs: MutablePreferences, order: SessionListOrder) {
            writeSort(prefs, order.sort)
            writeActiveFirst(prefs, order.activeFirst)
        }

        internal fun writeFilters(prefs: MutablePreferences, status: SessionListStatus?, unreadOnly: Boolean) {
            writeStatus(prefs, status)
            writeUnreadOnly(prefs, unreadOnly)
        }

        private fun writeSort(prefs: MutablePreferences, sort: SessionListSort) {
            if (sort == SessionListOrder.Default.sort) prefs.remove(SORT_KEY) else prefs[SORT_KEY] = sort.storageKey
        }

        private fun writeActiveFirst(prefs: MutablePreferences, enabled: Boolean) {
            if (enabled == SessionListOrder.Default.activeFirst) prefs.remove(ACTIVE_FIRST_KEY) else prefs[ACTIVE_FIRST_KEY] = enabled
        }

        private fun writeStatus(prefs: MutablePreferences, status: SessionListStatus?) {
            // Remove the old Android-only Display flag even on reset, as on Web.
            prefs.remove(DataStoreDisplayPrefs.SHOW_ACTIVE_ONLY_KEY)
            if (status == null || status == SessionListStatus.All) prefs.remove(STATUS_KEY) else prefs[STATUS_KEY] = status.storageKey
        }

        private fun writeUnreadOnly(prefs: MutablePreferences, enabled: Boolean) {
            if (enabled) prefs[UNREAD_ONLY_KEY] = true else prefs.remove(UNREAD_ONLY_KEY)
        }

        /** All is the absent key again, as the web removes its localStorage key. */
        internal fun writeMachineFilter(prefs: MutablePreferences, machineId: String?) {
            val trimmed = machineId?.trim()?.takeIf { it.isNotEmpty() }
            if (trimmed == null) prefs.remove(MACHINE_FILTER_KEY) else prefs[MACHINE_FILTER_KEY] = trimmed
        }

        val SORT_KEY: Preferences.Key<String> = stringPreferencesKey("session_list_sort")
        val ACTIVE_FIRST_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_list_active_first")
        val STATUS_KEY: Preferences.Key<String> = stringPreferencesKey("session_list_status")
        val UNREAD_ONLY_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_list_unread_only")

        /**
         * Deliberately outside the settings backup: the web does not export
         * `hapi-session-list-machine-filter` either (a backup would carry one
         * hub's machine ids to another hub, where they name nothing).
         */
        val MACHINE_FILTER_KEY: Preferences.Key<String> = stringPreferencesKey("session_list_machine_filter")
    }
}
