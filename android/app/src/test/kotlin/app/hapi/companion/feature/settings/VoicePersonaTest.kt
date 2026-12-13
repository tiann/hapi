package app.hapi.companion.feature.settings

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.mutablePreferencesOf
import app.hapi.companion.feature.chat.composer.DictationApi
import app.hapi.companion.feature.chat.composer.DictationPrefs
import app.hapi.data.api.VoiceApi
import app.hapi.protocol.voice.VOICE_CHARACTER_MAX_LENGTH
import app.hapi.protocol.voice.VOICE_IDENTITY_MAX_LENGTH
import app.hapi.protocol.voice.VoicePersonalityPresetId
import app.hapi.protocol.voice.VoiceResponseLengthOption
import app.hapi.protocol.wire.GeminiTokenResponse
import app.hapi.protocol.wire.QwenTokenResponse
import app.hapi.protocol.wire.TranscriptionCredentialStatus
import app.hapi.protocol.wire.TranscriptionCredentialsUpdate
import app.hapi.protocol.wire.TranscriptionProviderInfo
import app.hapi.protocol.wire.TranscriptionResponse
import app.hapi.protocol.wire.VoiceBackendResponse
import app.hapi.protocol.wire.VoiceTokenResponse
import app.hapi.protocol.wire.VoicesResponse
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * Web `useVoicePersonality` on the native side: the editors cap at the web's
 * lengths, the preset's delivery text joins the character once, the layer
 * resets leave the rest of the settings alone, and the Gemini affective-dialog
 * switch persists through the store like the web's `gemini.affective_dialog`.
 */
class VoicePersonaTest {

    private class FakeApi : VoiceApi {
        override suspend fun getVoiceBackend() = VoiceBackendResponse(backend = "gemini-live", backends = listOf("gemini-live", "qwen-realtime"))
        override suspend fun getVoices() = VoicesResponse()
        override suspend fun getTranscriptionCredentials() = TranscriptionCredentialStatus()
        override suspend fun updateTranscriptionCredentials(update: TranscriptionCredentialsUpdate) = TranscriptionCredentialStatus()
        override suspend fun postVoiceToken(agentId: String?) = VoiceTokenResponse(allowed = true)
        override suspend fun postQwenToken() = QwenTokenResponse(allowed = true)
        override suspend fun postGeminiToken() = GeminiTokenResponse(allowed = true)
    }

    private class FakeDictationApi : DictationApi {
        override suspend fun transcriptionProviders() = app.hapi.protocol.wire.TranscriptionProvidersResponse(
            providers = listOf(TranscriptionProviderInfo(id = "openai", label = "OpenAI", modes = listOf("standard"))),
        )

        override suspend fun transcribe(audio: ByteArray, filename: String, mimeType: String, provider: String, language: String?): TranscriptionResponse =
            TranscriptionResponse(text = "")
    }

    private class FakeDictationPrefs : DictationPrefs {
        override val providerId: Flow<String?> = MutableStateFlow(null)
        override val language: Flow<String?> = MutableStateFlow(null)
        override suspend fun setProviderId(providerId: String?) = Unit
        override suspend fun setLanguage(code: String?) = Unit
    }

    /** A started view model: its state mirrors the prefs store only once `start()` collects it. */
    private fun TestScope.viewModel(prefs: VoicePrefs = InMemoryVoicePrefs()): VoiceSettingsViewModel = VoiceSettingsViewModel(
        voicePrefs = prefs,
        dictationPrefs = FakeDictationPrefs(),
        voiceApi = FakeApi(),
        dictationApi = FakeDictationApi(),
        scope = backgroundScope,
    ).also { it.start() }

    @Test
    fun `setters cap the layers at the web's lengths`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.setIdentity("x".repeat(VOICE_IDENTITY_MAX_LENGTH + 1_000))
        vm.setCharacter("y".repeat(VOICE_CHARACTER_MAX_LENGTH + 1_000))
        assertEquals(VOICE_IDENTITY_MAX_LENGTH, vm.state.value.settings.identity.length)
        assertEquals(VOICE_CHARACTER_MAX_LENGTH, vm.state.value.settings.character.length)
        assertEquals(8_000, VOICE_IDENTITY_MAX_LENGTH)
        assertEquals(16_000, VOICE_CHARACTER_MAX_LENGTH)
    }

    @Test
    fun `append preset delivery joins the character once, within the cap`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.setPreset(VoicePersonalityPreset.WARM)
        vm.appendPresetDeliveryToCharacter()
        val snippet = vm.state.value.settings.presetDeliverySnippet
        assertTrue(snippet.startsWith("Speak with natural warmth and personality."))
        assertEquals(snippet, vm.state.value.settings.character)
        // Already there: nothing changes the second time.
        vm.appendPresetDeliveryToCharacter()
        assertEquals(snippet, vm.state.value.settings.character)

        vm.setCharacter("Mine.")
        vm.appendPresetDeliveryToCharacter()
        assertEquals("Mine.\n\n$snippet", vm.state.value.settings.character)
        vm.appendPresetDeliveryToCharacter()
        assertEquals("Mine.\n\n$snippet", vm.state.value.settings.character)

        // A preset without delivery text has nothing to append.
        vm.setPreset(VoicePersonalityPreset.CUSTOM)
        vm.appendPresetDeliveryToCharacter()
        assertEquals("Mine.\n\n$snippet", vm.state.value.settings.character)

        // The join is capped like the editor: a full character keeps its head and gains what fits.
        vm.setCharacter("z".repeat(VOICE_CHARACTER_MAX_LENGTH))
        vm.setPreset(VoicePersonalityPreset.CALM)
        vm.appendPresetDeliveryToCharacter()
        val capped = vm.state.value.settings.character
        assertEquals(VOICE_CHARACTER_MAX_LENGTH, capped.length)
        assertTrue(capped.startsWith("z".repeat(VOICE_CHARACTER_MAX_LENGTH - 1)))
    }

    @Test
    fun `reset layers clears identity and character and keeps the rest`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        vm.setPreset(VoicePersonalityPreset.DIRECT)
        vm.setResponseLength(VoiceResponseLength.BRIEF)
        vm.setIdentity("# Me")
        vm.setCharacter("Terse.")
        vm.setGeminiAffectiveDialog(false)
        vm.resetVoicePersonalityLayers()
        val settings = vm.state.value.settings
        assertEquals("", settings.identity)
        assertEquals("", settings.character)
        assertEquals(VoicePersonalityPreset.DIRECT, settings.preset)
        assertEquals(VoiceResponseLength.BRIEF, settings.responseLength)
        assertFalse(settings.geminiAffectiveDialog)
        vm.setIdentity("# Me")
        vm.resetIdentity()
        assertEquals("", vm.state.value.settings.identity)
        vm.setCharacter("Terse.")
        vm.resetCharacter()
        assertEquals("", vm.state.value.settings.character)
    }

    @Test
    fun `defaults and the customized marks follow the web`() = runTest(UnconfinedTestDispatcher()) {
        val vm = viewModel()
        assertTrue(vm.state.value.settings.isDefaultPersonality)
        assertTrue(vm.state.value.settings.geminiAffectiveDialog)
        vm.setGeminiAffectiveDialog(false)
        assertFalse(vm.state.value.settings.geminiAffectiveDialog)
        assertTrue(vm.state.value.settings.isDefaultPersonality)
        vm.setPreset(VoicePersonalityPreset.WARM)
        assertFalse(vm.state.value.settings.isDefaultPersonality)
        assertEquals(VoicePersonalityPresetId.WARM, VoiceSettings(preset = VoicePersonalityPreset.WARM).toPersonalityPreferences().preset)
        assertEquals(VoiceResponseLengthOption.DETAILED, VoiceSettings(responseLength = VoiceResponseLength.DETAILED).toPersonalityPreferences().responseLength)
        assertFalse(VoiceSettings(geminiAffectiveDialog = false).toPersonalityPreferences().geminiAffectiveDialog)
    }

    @Test
    fun `affective dialog round-trips through the preferences store`() = runTest(UnconfinedTestDispatcher()) {
        val file = File(tmp.root, "voice.preferences_pb")
        val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        try {
            val prefs = DataStoreVoicePrefs(PreferenceDataStoreFactory.create(scope = scope) { file })
            assertTrue(prefs.settings.first().geminiAffectiveDialog)
            prefs.update { it.copy(geminiAffectiveDialog = false) }
            assertFalse(prefs.settings.first().geminiAffectiveDialog)
            // The transferable settings (what a backup writes) leave the device-side switch alone.
            val mutable = mutablePreferencesOf()
            DataStoreVoicePrefs.writeTransferable(mutable, VoiceSettings(geminiAffectiveDialog = false, identity = "Ada"))
            assertNull(mutable[DataStoreVoicePrefs.GEMINI_AFFECTIVE_DIALOG_KEY])
            assertEquals("Ada", mutable[DataStoreVoicePrefs.IDENTITY_KEY])
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
        // A cold start reads the switch back.
        val second = CoroutineScope(Dispatchers.IO + SupervisorJob())
        try {
            assertFalse(DataStoreVoicePrefs(PreferenceDataStoreFactory.create(scope = second) { file }).settings.first().geminiAffectiveDialog)
        } finally {
            second.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @get:Rule
    val tmp: TemporaryFolder = TemporaryFolder()
}
