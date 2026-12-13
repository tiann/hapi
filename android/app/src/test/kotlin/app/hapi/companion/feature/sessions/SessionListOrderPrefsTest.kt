package app.hapi.companion.feature.sessions

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import app.hapi.companion.feature.settings.DataStoreDisplayPrefs
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** Sort + Active first + the view filters (and the machine pick) persist app-wide; defaults are absent keys. */
class SessionListOrderPrefsTest {
    @get:Rule
    val tmp = TemporaryFolder()

    @Test
    fun `choices round-trip across a cold start and defaults stay absent`() = runTest {
        val file = File(tmp.root, "order.preferences_pb")
        val firstScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = firstScope) { file }
            val prefs = SessionListOrderPrefs(dataStore)
            assertEquals(SessionListOrder.Default, prefs.order.first())
            prefs.setSort(SessionListSort.Created)
            prefs.setActiveFirst(false)
            assertEquals(SessionListOrder(SessionListSort.Created, activeFirst = false), prefs.order.first())
            prefs.setActiveFirst(true)
            assertNull(dataStore.data.first()[SessionListOrderPrefs.ACTIVE_FIRST_KEY], "Defaults are stored as absent keys")
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        val secondScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        try {
            val prefs = SessionListOrderPrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertEquals(SessionListOrder(SessionListSort.Created, activeFirst = true), prefs.order.first())
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `the machine pick round-trips across a cold start and All is the absent key`() = runTest {
        val file = File(tmp.root, "order-machine.preferences_pb")
        val firstScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = firstScope) { file }
            val prefs = SessionListOrderPrefs(dataStore)
            assertNull(prefs.machineFilter.first(), "All until a machine is chosen")

            prefs.setMachineFilter("machine-2")
            assertEquals("machine-2", prefs.machineFilter.first())
            assertNull(dataStore.data.first()[SessionListOrderPrefs.UNREAD_ONLY_KEY], "the pick writes its own key only")

            // Back to All: the key goes away again, like the web removing its localStorage entry.
            prefs.setMachineFilter(null)
            assertNull(dataStore.data.first()[SessionListOrderPrefs.MACHINE_FILTER_KEY])
            assertNull(prefs.machineFilter.first())

            prefs.setMachineFilter("machine-3")
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        val secondScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = secondScope) { file }
            val prefs = SessionListOrderPrefs(dataStore)
            assertEquals("machine-3", prefs.machineFilter.first(), "a fresh process reads the pick back")

            // A blank or padded value is not a pick (web `parseSessionListMachineFilter` trims and drops empties).
            dataStore.edit { it[SessionListOrderPrefs.MACHINE_FILTER_KEY] = "   " }
            assertNull(prefs.machineFilter.first(), "a blank pick is All")
            dataStore.edit { it[SessionListOrderPrefs.MACHINE_FILTER_KEY] = " machine-4 " }
            assertEquals(" machine-4 ", prefs.machineFilter.first(), "the stored value is read as it was written; the ViewModel trims nothing")
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `the machine pick is outside the settings backup`() = runTest {
        // The web does not export `hapi-session-list-machine-filter` either: a
        // backup would carry one hub's machine ids to another hub. Nothing in
        // the backup's key table names it, and the export writes no such entry.
        val webKeys = app.hapi.companion.feature.settings.WebSettingsKey.entries.map { it.storageKey }
        assertFalse(webKeys.any { "machine-filter" in it }, "no backup key carries the machine filter")
    }

    @Test
    fun `status and unread filters persist with absent-key defaults`() = runTest {
        val file = File(tmp.root, "order-filters.preferences_pb")
        val firstScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = firstScope) { file }
            val prefs = SessionListOrderPrefs(dataStore)
            assertEquals(SessionListStatus.All, prefs.status.first())
            assertEquals(false, prefs.unreadOnly.first())

            dataStore.edit { it[DataStoreDisplayPrefs.SHOW_ACTIVE_ONLY_KEY] = true }
            assertEquals(SessionListStatus.Active, prefs.status.first())
            dataStore.edit { it[SessionListOrderPrefs.STATUS_KEY] = "all" }
            assertEquals(SessionListStatus.All, prefs.status.first(), "explicit modern All beats legacy active-only")

            prefs.setStatus(SessionListStatus.Archived)
            prefs.setUnreadOnly(true)
            assertEquals(SessionListStatus.Archived, prefs.status.first())
            assertEquals(true, prefs.unreadOnly.first())

            // Reset semantics: the default is the absent key again.
            prefs.setStatus(SessionListStatus.All)
            prefs.setUnreadOnly(false)
            assertNull(dataStore.data.first()[SessionListOrderPrefs.STATUS_KEY], "All is the absent default")
            assertNull(dataStore.data.first()[SessionListOrderPrefs.UNREAD_ONLY_KEY], "off is the absent default")
            assertNull(dataStore.data.first()[DataStoreDisplayPrefs.SHOW_ACTIVE_ONLY_KEY], "writing modern status removes legacy")
            assertEquals(SessionListStatus.All, prefs.status.first())
            assertEquals(false, prefs.unreadOnly.first())

            // Corrupt values degrade to the default, like the web's guard.
            dataStore.edit { it[SessionListOrderPrefs.STATUS_KEY] = "bogus" }
            assertEquals(SessionListStatus.All, prefs.status.first())
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        val secondScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = secondScope) { file }
            dataStore.edit {
                it[SessionListOrderPrefs.STATUS_KEY] = "archived"
                it[SessionListOrderPrefs.UNREAD_ONLY_KEY] = true
            }
            val prefs = SessionListOrderPrefs(dataStore)
            assertEquals(SessionListStatus.Archived, prefs.status.first())
            assertEquals(true, prefs.unreadOnly.first())
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }
}
