package app.hapi.companion.feature.settings

import android.app.Application
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import app.hapi.companion.feature.sessions.DataStoreFuePrefs
import app.hapi.companion.feature.sessions.FueFeature
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The first-sighting acknowledgements in the settings backup (P6i). The two
 * flags ride under the Web's own `hapi.fue.v1.*` keys, so what one client has
 * already explained to the operator is not explained again on the other — and
 * a badge that is still unseen stays unseen across the round trip instead of
 * arriving as though it had been dismissed.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class P6iFueBackupTest {

    @get:Rule val tmp = TemporaryFolder()

    private suspend fun withData(file: File, block: suspend (DataStore<Preferences>) -> Unit) {
        val job = SupervisorJob()
        val scope = CoroutineScope(Dispatchers.IO + job)
        try {
            block(PreferenceDataStoreFactory.create(scope = scope) { file })
        } finally {
            job.cancelAndJoin()
        }
    }

    private fun settingsOf(raw: String): JsonObject =
        (Json.parseToJsonElement(raw) as JsonObject).getValue("settings").jsonObject

    @Test
    fun `an acknowledged badge round-trips and an unseen one stays unseen`() = runTest {
        var exported = ""
        withData(File(tmp.root, "source.preferences_pb")) { data ->
            val fue = DataStoreFuePrefs(data)
            assertEquals(emptySet(), fue.acknowledged.first())
            fue.acknowledge(FueFeature.SESSION_LIST_VIEW_MENU)
            exported = SettingsBackupGateway(HUB, data) { "2026-12-10T00:00:00Z" }.exportJson()
        }

        val settings = settingsOf(exported)
        assertEquals(
            "1",
            (settings[FueFeature.SESSION_LIST_VIEW_MENU.storageKey] as JsonPrimitive).content,
        )
        // Nothing is written for a feature the operator has not been introduced to.
        assertFalse(FueFeature.SESSION_LIST_SEARCH_SCOPE.storageKey in settings.keys)

        withData(File(tmp.root, "target.preferences_pb")) { data ->
            val gateway = SettingsBackupGateway(HUB, data) { "2026-12-10T00:00:00Z" }
            gateway.importJson(exported)
            assertEquals(setOf(FueFeature.SESSION_LIST_VIEW_MENU), DataStoreFuePrefs(data).acknowledged.first())
            // An import replaces rather than merges: the unexplored badge is still unexplored.
            assertEquals(
                listOf(FueFeature.SESSION_LIST_VIEW_MENU.storageKey),
                settingsOf(gateway.exportJson()).keys.filter { it.startsWith(FUE_PREFIX) },
            )
        }
    }

    @Test
    fun `an import clears a badge the file does not carry`() = runTest {
        var clean = ""
        withData(File(tmp.root, "clean.preferences_pb")) { data ->
            clean = SettingsBackupGateway(HUB, data) { "2026-12-10T00:00:00Z" }.exportJson()
        }
        withData(File(tmp.root, "cleared.preferences_pb")) { data ->
            val fue = DataStoreFuePrefs(data)
            fue.acknowledge(FueFeature.SESSION_LIST_SEARCH_SCOPE)
            assertEquals(setOf(FueFeature.SESSION_LIST_SEARCH_SCOPE), fue.acknowledged.first())
            SettingsBackupGateway(HUB, data) { "2026-12-10T00:00:00Z" }.importJson(clean)
            assertEquals(emptySet(), fue.acknowledged.first())
        }
    }

    private companion object {
        const val HUB = "https://hub.test"
        const val FUE_PREFIX = "hapi.fue.v1."
    }
}
