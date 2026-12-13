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
 * P6l: the composer's three first-sightings and the rename dialog's title
 * padlock in the settings backup. The flags ride under the Web's own
 * `hapi.fue.v1.*` keys, so an explainer one client has already shown is not
 * shown again on the other — and a badge still unseen stays unseen across the
 * round trip instead of arriving as though it had been dismissed.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class P6lFueBackupTest {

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

    private fun valueOf(settings: JsonObject, feature: FueFeature): String? =
        (settings[feature.storageKey] as? JsonPrimitive)?.content

    @Test
    fun `the composer and title-lock badges round-trip under the web keys`() = runTest {
        var exported = ""
        withData(File(tmp.root, "source.preferences_pb")) { data ->
            val fue = DataStoreFuePrefs(data)
            fue.acknowledge(FueFeature.RICH_COMPOSER_MENTIONS)
            fue.acknowledge(FueFeature.COMPOSER_TERMINAL_TO_AGENT)
            fue.acknowledge(FueFeature.SESSION_TITLE_LOCK)
            exported = SettingsBackupGateway(HUB, data) { TIMESTAMP }.exportJson()
        }

        val settings = settingsOf(exported)
        assertEquals("1", valueOf(settings, FueFeature.RICH_COMPOSER_MENTIONS))
        assertEquals("1", valueOf(settings, FueFeature.COMPOSER_TERMINAL_TO_AGENT))
        assertEquals("1", valueOf(settings, FueFeature.SESSION_TITLE_LOCK))
        // Nothing is written for a badge the operator has not met.
        assertFalse(FueFeature.SCRATCHLIST_TOGGLE.storageKey in settings.keys)
        // The keys are the web's own, not a native spelling of them.
        assertEquals("hapi.fue.v1.rich-composer-mentions", FueFeature.RICH_COMPOSER_MENTIONS.storageKey)
        assertEquals("hapi.fue.v1.scratchlist-toggle", FueFeature.SCRATCHLIST_TOGGLE.storageKey)
        assertEquals("hapi.fue.v1.composer-terminal-to-agent", FueFeature.COMPOSER_TERMINAL_TO_AGENT.storageKey)
        assertEquals("hapi.fue.v1.session-title-lock", FueFeature.SESSION_TITLE_LOCK.storageKey)

        withData(File(tmp.root, "target.preferences_pb")) { data ->
            SettingsBackupGateway(HUB, data) { TIMESTAMP }.importJson(exported)
            assertEquals(
                setOf(
                    FueFeature.RICH_COMPOSER_MENTIONS,
                    FueFeature.COMPOSER_TERMINAL_TO_AGENT,
                    FueFeature.SESSION_TITLE_LOCK,
                ),
                DataStoreFuePrefs(data).acknowledged.first(),
            )
        }
    }

    @Test
    fun `an import clears a composer badge the file does not carry`() = runTest {
        var clean = ""
        withData(File(tmp.root, "clean.preferences_pb")) { data ->
            clean = SettingsBackupGateway(HUB, data) { TIMESTAMP }.exportJson()
        }
        withData(File(tmp.root, "cleared.preferences_pb")) { data ->
            val fue = DataStoreFuePrefs(data)
            fue.acknowledge(FueFeature.SCRATCHLIST_TOGGLE)
            assertEquals(setOf(FueFeature.SCRATCHLIST_TOGGLE), fue.acknowledged.first())
            SettingsBackupGateway(HUB, data) { TIMESTAMP }.importJson(clean)
            assertEquals(emptySet(), fue.acknowledged.first())
        }
    }

    private companion object {
        const val HUB = "https://hub.test"
        const val TIMESTAMP = "2026-12-10T00:00:00Z"
    }
}
