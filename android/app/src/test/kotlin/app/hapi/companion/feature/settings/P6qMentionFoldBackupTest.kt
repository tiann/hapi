package app.hapi.companion.feature.settings

import android.app.Application
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import app.hapi.companion.feature.chat.composer.DataStoreMentionPrefs
import app.hapi.companion.feature.chat.composer.InMemoryMentionPrefs
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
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
 * P6q: the composer's `@`-mention fold — the inactive half of the session
 * shortlist (web `useMentionInactiveCollapsed`, `hapi-mention-inactive-collapsed`).
 *
 * The fold is a real setting, so it persists across screens and launches, and
 * it rides the settings backup under the Web's own localStorage key: a backup
 * made where the operator had folded the list arrives folded, and one made
 * unfolded arrives unfolded rather than as an accidental fold.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class P6qMentionFoldBackupTest {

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

    private fun valueOf(raw: String): String? =
        (settingsOf(raw)["hapi-mention-inactive-collapsed"] as? JsonPrimitive)?.content

    @Test
    fun `an unfolded list is the absent key and a folded one is true`() = runTest {
        withData(File(tmp.root, "fold.preferences_pb")) { data ->
            val prefs = DataStoreMentionPrefs(data)
            assertFalse(prefs.inactiveCollapsed.first(), "expanded is the default, as on the web")

            prefs.setInactiveCollapsed(true)
            assertTrue(prefs.inactiveCollapsed.first())
            assertTrue(DataStoreMentionPrefs.INACTIVE_COLLAPSED_KEY in data.data.first().asMap().keys)

            // Unfolding removes the key again (the web removes its localStorage entry).
            prefs.setInactiveCollapsed(false)
            assertFalse(prefs.inactiveCollapsed.first())
            assertFalse(DataStoreMentionPrefs.INACTIVE_COLLAPSED_KEY in data.data.first().asMap().keys)
        }
    }

    @Test
    fun `the fold round-trips through the backup under the web key`() = runTest {
        assertEquals("hapi-mention-inactive-collapsed", WebSettingsKey.MENTION_INACTIVE_COLLAPSED.storageKey)

        var exported = ""
        withData(File(tmp.root, "source.preferences_pb")) { data ->
            DataStoreMentionPrefs(data).setInactiveCollapsed(true)
            exported = SettingsBackupGateway(HUB, data) { TIMESTAMP }.exportJson()
        }
        assertEquals("true", valueOf(exported))

        withData(File(tmp.root, "target.preferences_pb")) { data ->
            val prefs = DataStoreMentionPrefs(data)
            assertFalse(prefs.inactiveCollapsed.first())
            SettingsBackupGateway(HUB, data) { TIMESTAMP }.importJson(exported)
            assertTrue(prefs.inactiveCollapsed.first(), "a folded backup arrives folded")
        }
    }

    @Test
    fun `an unfolded backup unfolds the target rather than keeping its fold`() = runTest {
        var clean = ""
        withData(File(tmp.root, "clean.preferences_pb")) { data ->
            clean = SettingsBackupGateway(HUB, data) { TIMESTAMP }.exportJson()
        }
        // Nothing is written for the expanded default.
        assertEquals(null, valueOf(clean))

        withData(File(tmp.root, "folded.preferences_pb")) { data ->
            val prefs = DataStoreMentionPrefs(data)
            prefs.setInactiveCollapsed(true)
            assertTrue(prefs.inactiveCollapsed.first())
            SettingsBackupGateway(HUB, data) { TIMESTAMP }.importJson(clean)
            assertFalse(prefs.inactiveCollapsed.first(), "the file's absent key is the expanded default")
        }
    }

    @Test
    fun `the in-memory fold starts where it is told and follows writes`() = runTest {
        val prefs = InMemoryMentionPrefs()
        assertFalse(prefs.inactiveCollapsed.first())
        prefs.setInactiveCollapsed(true)
        assertTrue(prefs.inactiveCollapsed.first())
        assertTrue(InMemoryMentionPrefs(initial = true).inactiveCollapsed.first())
    }

    private companion object {
        const val HUB = "https://hub.test"
        const val TIMESTAMP = "2026-12-10T00:00:00Z"
    }
}