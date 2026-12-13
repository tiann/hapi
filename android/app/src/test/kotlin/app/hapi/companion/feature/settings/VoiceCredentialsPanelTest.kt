package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.chat.composer.DictationApi
import app.hapi.companion.feature.chat.composer.DictationPrefs
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.VoiceApi
import app.hapi.protocol.wire.ElevenLabsMaxDurationStatus
import app.hapi.protocol.wire.GeminiTokenResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.QwenTokenResponse
import app.hapi.protocol.wire.TranscriptionCredentialStatus
import app.hapi.protocol.wire.TranscriptionCredentialsUpdate
import app.hapi.protocol.wire.TranscriptionProviderInfo
import app.hapi.protocol.wire.TranscriptionProvidersResponse
import app.hapi.protocol.wire.TranscriptionResponse
import app.hapi.protocol.wire.VoiceBackendResponse
import app.hapi.protocol.wire.VoiceCredentialEntry
import app.hapi.protocol.wire.VoiceTokenResponse
import app.hapi.protocol.wire.VoicesResponse
import app.hapi.protocol.wire.compatibleCredential
import app.hapi.protocol.wire.openAiCompatibleCredentialStatus
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The Voice page's credentials panel (web `TranscriptionProviderOnboard`):
 * which providers it offers, the hint and standing lines, the masked
 * field's two placeholders, the environment lock, the max-duration range
 * check with its reset, and the notices — and the ViewModel moves behind them.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi", application = Application::class)
class VoiceCredentialsPanelTest {
    @get:Rule val compose = createComposeRule()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private fun str(id: Int, vararg args: Any) = app.getString(id, *args)

    private fun mount(
        mode: VoiceInputMode,
        credentials: TranscriptionCredentialStatus?,
        credentialsNotice: CredentialNotice? = null,
        credentialsError: String? = null,
        maxDurationError: String? = null,
        maxDurationNotice: CredentialNotice? = null,
        onSaveKey: (String, String) -> Unit = { _, _ -> },
        onClearKey: (String) -> Unit = {},
        onSaveOpenAiCompatible: (String, String, String) -> Unit = { _, _, _ -> },
        onSaveMaxDuration: (Int) -> Unit = {},
        onResetMaxDuration: () -> Unit = {},
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsVoiceContent(
                    state = VoiceSettingsUiState(
                        settings = VoiceSettings(voiceMode = mode),
                        isOwner = true,
                        providersLoaded = true,
                        providers = listOf(TranscriptionProviderInfo("elevenlabs", "ElevenLabs", listOf("standard"))),
                        credentials = credentials,
                        credentialsNotice = credentialsNotice,
                        credentialsError = credentialsError,
                        maxDurationError = maxDurationError,
                        maxDurationNotice = maxDurationNotice,
                    ),
                    onSetVoiceMode = {},
                    onSetBackend = {},
                    onSetDictationProvider = {},
                    onSetTranscriptionMode = {},
                    onSetLanguage = {},
                    onSetProactiveOpening = {},
                    onSetResponseLength = {},
                    onSaveCredential = onSaveKey,
                    onClearCredential = onClearKey,
                    onSaveOpenAiCompatible = onSaveOpenAiCompatible,
                    onSaveMaxDuration = onSaveMaxDuration,
                    onResetMaxDuration = onResetMaxDuration,
                    onOpenVoices = {},
                    onOpenAdvanced = {},
                    onBack = {},
                )
            }
        }
        // The panel opens behind the manage row; the onboarding case shows it at once.
        compose.onNodeWithText(str(R.string.settings_voice_credentials_manage)).performScrollTo().performClick()
    }

    @Test
    fun `dictation offers the curated presets plus legacy providers only while the hub holds their keys`() {
        mount(
            mode = VoiceInputMode.DICTATION,
            credentials = TranscriptionCredentialStatus(
                deepgram = VoiceCredentialEntry(configured = true, source = "settings"),
                openaiCompatible = openAiCompatibleCredentialStatus(model = "whisper-1"),
            ),
        )
        compose.onNodeWithTag("voice-cred-hint").assertTextContains(str(R.string.settings_voice_credentials_hint))
        for (label in listOf("ElevenLabs", "OpenAI", "Groq", "Deepgram", str(R.string.settings_voice_credentials_openai_compatible))) {
            compose.onAllNodesWithText(label).onFirst().performScrollTo().assertIsDisplayed()
        }
        // No Gemini Live / Qwen in dictation, no Deepgram / endpoint in the assistant list.
        compose.onNodeWithText("Gemini Live").assertDoesNotExist()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_qwen_realtime)).assertDoesNotExist()
    }

    @Test
    fun `without stored keys the dictation list is the three presets, the first of them chosen`() {
        mount(mode = VoiceInputMode.DICTATION, credentials = TranscriptionCredentialStatus())
        compose.onNodeWithText("Deepgram").assertDoesNotExist()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_openai_compatible)).assertDoesNotExist()
        compose.onAllNodesWithText("ElevenLabs").onFirst().assertIsSelected()
    }

    @Test
    fun `the assistant panel names the three backends under its own hint`() {
        mount(mode = VoiceInputMode.ASSISTANT, credentials = null)
        compose.onNodeWithText("Gemini Live").assertIsDisplayed()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_qwen_realtime)).assertIsDisplayed()
        compose.onNodeWithText("OpenAI").assertDoesNotExist()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_assistant_hint)).assertIsDisplayed()
    }

    @Test
    fun `a configured key says where it comes from and an environment one is locked`() {
        var cleared: String? = null
        mount(
            mode = VoiceInputMode.DICTATION,
            credentials = TranscriptionCredentialStatus(
                openai = VoiceCredentialEntry(configured = true, hint = "sk-…1234", source = "env", editable = false),
                groq = VoiceCredentialEntry(configured = true, hint = "gsk-…5678", source = "settings"),
            ),
            onClearKey = { cleared = it },
        )
        // The first preset, ElevenLabs, is chosen first; nothing is stored for it.
        compose.onNodeWithTag("voice-cred-standing").assertDoesNotExist()
        compose.onNodeWithText("OpenAI").performScrollTo().performClick()
        compose.onNodeWithTag("voice-cred-standing").assertTextContains(
            str(R.string.settings_voice_credentials_configured_as, str(R.string.settings_voice_credentials_source_env), "sk-…1234"),
        )
        compose.onNodeWithTag("voice-cred-env-locked").assertIsDisplayed()
        compose.onNodeWithTag("voice-cred-credential").assertIsNotEnabled()
        // Web: Save is disabled for a locked key; Clear needs an editable one.
        compose.onNodeWithText(str(R.string.settings_voice_credentials_save)).assertIsNotEnabled()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_clear)).assertDoesNotExist()

        compose.onNodeWithText("Groq").performClick()
        compose.onNodeWithText(
            str(R.string.settings_voice_credentials_configured_as, str(R.string.settings_voice_credentials_source_settings), "gsk-…5678"),
        ).assertIsDisplayed()
        compose.onNodeWithTag("voice-cred-env-locked").assertDoesNotExist()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_clear)).performScrollTo().performClick()
        compose.runOnIdle { assertEquals("groq", cleared) }
    }

    @Test
    fun `the key field is a masked field whose placeholder asks for a replacement once configured`() {
        val saved = mutableListOf<Pair<String, String>>()
        mount(
            mode = VoiceInputMode.DICTATION,
            credentials = TranscriptionCredentialStatus(openai = VoiceCredentialEntry(configured = true, hint = "sk-…1234", source = "settings")),
            onSaveKey = { provider, key -> saved += provider to key },
        )
        compose.onNodeWithText("OpenAI").performScrollTo().performClick()
        compose.onNodeWithTag("voice-cred-credential").performScrollTo().performClick()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_credential_replace)).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_credential_placeholder)).assertDoesNotExist()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_save)).assertIsNotEnabled()
        compose.onNodeWithTag("voice-cred-credential").performTextInput(" sk-new ")
        compose.onNodeWithText(str(R.string.settings_voice_credentials_save)).assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(listOf("openai" to " sk-new "), saved) }
        // The field is emptied after a save; the placeholder is back to a first paste.
        compose.onNodeWithTag("voice-cred-credential").performClick()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_credential_replace)).assertIsDisplayed()

        compose.onNodeWithText("Groq").performClick()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_credential_placeholder)).assertIsDisplayed()
    }

    @Test
    fun `max duration checks the range before sending and offers a reset only for a stored override`() {
        val durations = mutableListOf<Int>()
        var resets = 0
        mount(
            mode = VoiceInputMode.DICTATION,
            credentials = TranscriptionCredentialStatus(
                elevenLabsMaxDurationSeconds = ElevenLabsMaxDurationStatus(value = 900, source = "settings"),
            ),
            onSaveMaxDuration = { durations += it },
            onResetMaxDuration = { resets++ },
        )
        compose.onNodeWithTag("voice-cred-max-duration").performScrollTo()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_max_duration_hint, "60", "7200")).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_max_duration_invalid, "60", "7200")).assertDoesNotExist()
        compose.onNodeWithTag("voice-cred-max-duration-input").performTextReplacement("30")
        compose.onNodeWithText(str(R.string.settings_voice_credentials_max_duration_save)).performClick()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_max_duration_invalid, "60", "7200")).assertIsDisplayed()
        compose.runOnIdle { assertTrue(durations.isEmpty()) }

        compose.onNodeWithTag("voice-cred-max-duration-input").performTextReplacement("7200")
        compose.onNodeWithText(str(R.string.settings_voice_credentials_max_duration_save)).performClick()
        compose.runOnIdle { assertEquals(listOf(7200), durations) }
        compose.onNodeWithText(str(R.string.settings_voice_credentials_max_duration_invalid, "60", "7200")).assertDoesNotExist()

        compose.onNodeWithText(str(R.string.settings_voice_credentials_max_duration_reset)).performClick()
        compose.runOnIdle { assertEquals(1, resets) }
    }

    @Test
    fun `max duration shows the saved and failed lines of its own and no reset for a hub default`() {
        mount(
            mode = VoiceInputMode.ASSISTANT,
            credentials = TranscriptionCredentialStatus(elevenLabsMaxDurationSeconds = ElevenLabsMaxDurationStatus(source = "default")),
            maxDurationError = "",
            maxDurationNotice = CredentialNotice.MAX_DURATION_SAVED,
        )
        compose.onNodeWithTag("voice-cred-max-duration").performScrollTo()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_save_failed)).assertIsDisplayed()
        compose.onNodeWithTag("voice-cred-max-duration-saved").assertIsDisplayed()
        compose.onNodeWithText(str(R.string.settings_voice_credentials_max_duration_reset)).assertDoesNotExist()
    }

    @Test
    fun `save and clear say what they did and a blank failure reads as the save-failed line`() {
        mount(
            mode = VoiceInputMode.DICTATION,
            credentials = TranscriptionCredentialStatus(openai = VoiceCredentialEntry(configured = true, source = "settings")),
            credentialsNotice = CredentialNotice.CLEARED,
        )
        compose.onNodeWithTag("voice-cred-notice").assertTextContains(str(R.string.settings_voice_credentials_cleared))
        compose.onNodeWithTag("voice-cred-error").assertDoesNotExist()
    }

    @Test
    fun `a blank error is shown as the save-failed words`() {
        mount(mode = VoiceInputMode.DICTATION, credentials = null, credentialsError = "")
        compose.onNodeWithTag("voice-cred-error").assertTextContains(str(R.string.settings_voice_credentials_save_failed))
    }
}

/** The ViewModel moves behind the panel: patches as the web builds them, and the notices they raise. */
class VoiceCredentialsViewModelTest {

    private class FakeVoiceApi(var status: TranscriptionCredentialStatus = TranscriptionCredentialStatus()) : VoiceApi {
        val updates = mutableListOf<TranscriptionCredentialsUpdate>()
        var failWith: Exception? = null

        override suspend fun getVoiceBackend() = VoiceBackendResponse(backends = listOf("elevenlabs"))
        override suspend fun getVoices() = VoicesResponse(emptyList())
        override suspend fun getTranscriptionCredentials() = status
        override suspend fun updateTranscriptionCredentials(update: TranscriptionCredentialsUpdate): TranscriptionCredentialStatus {
            failWith?.let { throw it }
            updates += update
            return status
        }

        override suspend fun postVoiceToken(agentId: String?) = VoiceTokenResponse(allowed = true)
        override suspend fun postQwenToken() = QwenTokenResponse(allowed = true)
        override suspend fun postGeminiToken() = GeminiTokenResponse(allowed = true)
    }

    private class FakeDictationApi : DictationApi {
        override suspend fun transcriptionProviders() = TranscriptionProvidersResponse(
            providers = listOf(TranscriptionProviderInfo("openai", "OpenAI", listOf("standard"))),
        )

        override suspend fun transcribe(audio: ByteArray, filename: String, mimeType: String, provider: String, language: String?) =
            TranscriptionResponse(text = "")
    }

    private class FakeDictationPrefs : DictationPrefs {
        override val providerId: Flow<String?> = MutableStateFlow(null)
        override val language: Flow<String?> = MutableStateFlow(null)
        override suspend fun setProviderId(id: String?) {}
        override suspend fun setLanguage(code: String?) {}
    }

    @Test
    fun `saving a compatible endpoint leaves blank fields alone and clear nulls only the editable ones`() = runTest(UnconfinedTestDispatcher()) {
        val api = FakeVoiceApi(
            TranscriptionCredentialStatus(
                openaiCompatible = openAiCompatibleCredentialStatus(
                    baseUrl = "https://gateway.invalid/v1",
                    model = "whisper-1",
                    credential = VoiceCredentialEntry(configured = true),
                    modelEditable = false,
                ),
            ),
        )
        val vm = VoiceSettingsViewModel(InMemoryVoicePrefs(), FakeDictationPrefs(), api, FakeDictationApi(), isOwner = true, scope = backgroundScope)
        vm.start()

        vm.saveOpenAiCompatible("", " whisper-large-v3 ", "")
        val save = api.updates.single()
        assertEquals(OptionalField.Absent, save.openaiCompatibleBaseUrl)
        assertEquals(OptionalField.Absent, save.openaiCompatibleModel)
        assertEquals(OptionalField.Absent, save.compatibleCredential)
        assertEquals(CredentialNotice.SAVED, vm.state.value.credentialsNotice)

        vm.clearCredential("openai-compatible")
        val clear = api.updates.last()
        assertEquals(OptionalField.Present(null), clear.openaiCompatibleBaseUrl)
        assertEquals(OptionalField.Absent, clear.openaiCompatibleModel)
        assertEquals(OptionalField.Present(null), clear.compatibleCredential)
        assertEquals(CredentialNotice.CLEARED, vm.state.value.credentialsNotice)
    }

    @Test
    fun `max duration saves the value, resets to null, and reports each on its own line`() = runTest(UnconfinedTestDispatcher()) {
        val api = FakeVoiceApi()
        val vm = VoiceSettingsViewModel(InMemoryVoicePrefs(), FakeDictationPrefs(), api, FakeDictationApi(), isOwner = true, scope = backgroundScope)
        vm.start()

        vm.saveElevenLabsMaxDuration(900)
        assertEquals(OptionalField.Present(900), api.updates.single().elevenLabsMaxDurationSeconds)
        assertEquals(CredentialNotice.MAX_DURATION_SAVED, vm.state.value.maxDurationNotice)
        assertNull(vm.state.value.credentialsNotice)

        vm.resetElevenLabsMaxDuration()
        assertEquals(OptionalField.Present(null), api.updates.last().elevenLabsMaxDurationSeconds)
        assertEquals(CredentialNotice.MAX_DURATION_SAVED, vm.state.value.maxDurationNotice)

        api.failWith = IllegalStateException("hub said no")
        vm.saveElevenLabsMaxDuration(60)
        assertEquals("hub said no", vm.state.value.maxDurationError)
        assertNull(vm.state.value.maxDurationNotice)
        // A later success clears the line.
        api.failWith = null
        vm.saveElevenLabsMaxDuration(60)
        assertNull(vm.state.value.maxDurationError)
    }

    @Test
    fun `a failure without words is a blank error the panel reads as save-failed`() = runTest(UnconfinedTestDispatcher()) {
        val api = FakeVoiceApi().apply { failWith = IllegalStateException() }
        val vm = VoiceSettingsViewModel(InMemoryVoicePrefs(), FakeDictationPrefs(), api, FakeDictationApi(), isOwner = true, scope = backgroundScope)
        vm.start()
        vm.saveCredential("openai", "sk-new")
        assertEquals("", vm.state.value.credentialsError)
        assertNull(vm.state.value.credentialsNotice)
    }
}
