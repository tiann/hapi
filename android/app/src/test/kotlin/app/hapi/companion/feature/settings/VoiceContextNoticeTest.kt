package app.hapi.companion.feature.settings

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The voice context notice's one key (P6j): what a prepared voice session says
 * of its context — the history streamed after connect, or shortened to fit the
 * backend's wire — kept where the Advanced page can read it back. The web keeps
 * it in `localStorage` under `VOICE_CONTEXT_NOTICE_STORAGE_KEY`
 * (`web/src/lib/voiceContextStream.ts`); here it is [DataStoreVoicePrefs]'s
 * `voice_context_notice`, and it is deliberately outside the transferable
 * block, so a settings write or a backup import neither moves nor clears it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class VoiceContextNoticeTest {

    @get:Rule
    val tmp = TemporaryFolder()

    /** The store on a real file, opened and closed the way the app opens it. */
    private suspend fun withStore(block: suspend (DataStore<Preferences>) -> Unit) {
        val job = SupervisorJob()
        val scope = CoroutineScope(Dispatchers.IO + job)
        try {
            block(PreferenceDataStoreFactory.create(scope = scope) { File(tmp.root, "voice.preferences_pb") })
        } finally {
            job.cancelAndJoin()
        }
    }

    @Test
    fun `the notice is written, read back and kept across a settings write`() = runTest {
        withStore { data ->
            val prefs = DataStoreVoicePrefs(data)
            assertNull(prefs.settings.first().contextNotice, "nothing has been prepared yet")

            val sentence = "Streaming 2 context update(s) after connect (4 older messages)."
            prefs.setContextNotice("  $sentence  ")
            // Trimmed as the web's `storeVoiceContextNotice` trims, and in its own key.
            assertEquals(sentence, prefs.settings.first().contextNotice)
            assertEquals(sentence, data.data.first()[DataStoreVoicePrefs.CONTEXT_NOTICE_KEY])

            // A settings write (the same path a backup import takes) leaves the key alone.
            prefs.update { it.copy(preset = VoicePersonalityPreset.WARM, identity = "You are Ada.") }
            assertEquals(sentence, prefs.settings.first().contextNotice)
            assertEquals(VoicePersonalityPreset.WARM, prefs.settings.first().preset)

            // A session with nothing to say clears it, as the web removes the key for an empty notice.
            prefs.setContextNotice(null)
            assertNull(prefs.settings.first().contextNotice)
            assertNull(data.data.first()[DataStoreVoicePrefs.CONTEXT_NOTICE_KEY], "the key is gone, not blank")

            // Blank and whitespace read as "nothing", never as a notice of their own.
            prefs.setContextNotice("   ")
            assertNull(prefs.settings.first().contextNotice)
        }
    }

    /**
     * The key does not ride in the Web settings export: the notice is what this
     * device saw, not a setting another device should inherit.
     */
    @Test
    fun `the notice is not one of the settings the backup carries`() = runTest {
        withStore { data ->
            val prefs = DataStoreVoicePrefs(data)
            prefs.setContextNotice("Some session context was shortened to fit voice wire limits.")
            // An unrelated write from the same store keeps it (it is not re-exported, only preserved).
            prefs.update { it.copy(responseLength = VoiceResponseLength.BRIEF) }
            assertEquals(
                "Some session context was shortened to fit voice wire limits.",
                prefs.settings.first().contextNotice,
            )
            // A key the app writes itself, never one of the web's `hapi-*` settings keys.
            assertEquals("voice_context_notice", DataStoreVoicePrefs.CONTEXT_NOTICE_KEY.name)
            data.edit { it[stringPreferencesKey("hapi-voice-personality")] = """{"preset":"warm"}""" }
            assertEquals(
                "Some session context was shortened to fit voice wire limits.",
                prefs.settings.first().contextNotice,
            )
        }
    }
}
