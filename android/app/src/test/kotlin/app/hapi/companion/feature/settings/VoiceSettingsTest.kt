package app.hapi.companion.feature.settings

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.feature.chat.composer.DictationApi
import app.hapi.companion.feature.chat.composer.DictationPrefs
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.VoiceApi
import app.hapi.protocol.wire.GeminiTokenResponse
import app.hapi.protocol.wire.QwenTokenResponse
import app.hapi.protocol.wire.TranscriptionCredentialStatus
import app.hapi.protocol.wire.TranscriptionCredentialsUpdate
import app.hapi.protocol.wire.TranscriptionProviderInfo
import app.hapi.protocol.wire.TranscriptionProvidersResponse
import app.hapi.protocol.wire.TranscriptionResponse
import app.hapi.protocol.wire.VoiceBackendResponse
import app.hapi.protocol.wire.VoiceCredentialEntry
import app.hapi.protocol.wire.VoiceInfo
import app.hapi.protocol.wire.VoiceTokenResponse
import app.hapi.protocol.wire.VoicesResponse
import app.hapi.protocol.voice.ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES
import app.hapi.protocol.voice.VOICE_CHARACTER_MAX_LENGTH
import app.hapi.protocol.voice.VOICE_IDENTITY_MAX_LENGTH
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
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

private class FakeVoiceApi : VoiceApi {
    var backendResponse = VoiceBackendResponse(backend = "gemini-live", backends = listOf("elevenlabs", "gemini-live"))
    var voicesResponse = VoicesResponse(listOf(VoiceInfo(id = "v1", name = "Studio Voice", previewUrl = "https://example.test/v1.mp3")))
    var credStatus = TranscriptionCredentialStatus(
        openai = VoiceCredentialEntry(configured = true, hint = "sk-…1234", source = "settings"),
    )
    var lastUpdate: TranscriptionCredentialsUpdate? = null

    override suspend fun getVoiceBackend(): VoiceBackendResponse = backendResponse
    override suspend fun getVoices(): VoicesResponse = voicesResponse
    override suspend fun getTranscriptionCredentials(): TranscriptionCredentialStatus = credStatus
    override suspend fun updateTranscriptionCredentials(update: TranscriptionCredentialsUpdate): TranscriptionCredentialStatus {
        lastUpdate = update
        return credStatus
    }

    override suspend fun postVoiceToken(agentId: String?) = VoiceTokenResponse(allowed = true, token = "tok")
    override suspend fun postQwenToken() = QwenTokenResponse(allowed = true)
    override suspend fun postGeminiToken() = GeminiTokenResponse(allowed = true)
}

private class FakeVoiceDictationPrefs : DictationPrefs {
    private val providerState = MutableStateFlow<String?>(null)
    private val languageState = MutableStateFlow<String?>(null)
    override val providerId: Flow<String?> = providerState
    override val language: Flow<String?> = languageState
    override suspend fun setProviderId(id: String?) { providerState.value = id }
    override suspend fun setLanguage(code: String?) { languageState.value = code }
}

private class FakeVoiceDictationApi : DictationApi {
    override suspend fun transcriptionProviders(): TranscriptionProvidersResponse =
        TranscriptionProvidersResponse(
            providers = listOf(TranscriptionProviderInfo(id = "openai", label = "OpenAI", modes = listOf("standard", "realtime"))),
        )

    override suspend fun transcribe(
        audio: ByteArray,
        filename: String,
        mimeType: String,
        provider: String,
        language: String?,
    ): TranscriptionResponse = TranscriptionResponse(text = "")
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class VoiceSettingsTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun `viewmodel loads backends credentials voices and persists mode and backend changes`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val voicePrefs = InMemoryVoicePrefs()
        val dictPrefs = FakeVoiceDictationPrefs()
        val voiceApi = FakeVoiceApi()
        val vm = VoiceSettingsViewModel(
            voicePrefs = voicePrefs,
            dictationPrefs = dictPrefs,
            voiceApi = voiceApi,
            dictationApi = FakeVoiceDictationApi(),
            isOwner = true,
            scope = backgroundScope,
        )

        vm.start()
        assertTrue(vm.state.value.backendsLoaded)
        assertEquals("gemini-live", vm.state.value.effectiveBackend)
        assertEquals("Aoede", vm.state.value.voices.last().id)

        vm.setVoiceMode(VoiceInputMode.ASSISTANT)
        vm.setBackend("elevenlabs")
        vm.setVoice("v1")
        assertEquals(VoiceInputMode.ASSISTANT, vm.state.value.settings.voiceMode)
        assertEquals("v1", vm.state.value.settings.elevenLabsVoiceId)

        vm.saveCredential("openai", "sk-new-key")
        assertTrue(voiceApi.lastUpdate != null)
        Unit
    }

    @Test
    fun `voice settings screen switches assistant mode and navigates to voices and advanced`() {
        var modeSelected: VoiceInputMode? = null
        var openedVoices = false
        var openedAdvanced = false
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsVoiceContent(
                    state = VoiceSettingsUiState(
                        settings = VoiceSettings(voiceMode = VoiceInputMode.ASSISTANT),
                        isOwner = true,
                        backendsLoaded = true,
                        configuredBackends = listOf("elevenlabs", "gemini-live"),
                        effectiveBackend = "elevenlabs",
                    ),
                    onSetVoiceMode = { modeSelected = it },
                    onSetBackend = {},
                    onSetDictationProvider = {},
                    onSetTranscriptionMode = {},
                    onSetLanguage = {},
                    onSetProactiveOpening = {},
                    onSetResponseLength = {},
                    onSaveCredential = { _, _ -> },
                    onClearCredential = {},
                    onSaveOpenAiCompatible = { _, _, _ -> },
                    onSaveMaxDuration = {},
                    onOpenVoices = { openedVoices = true },
                    onOpenAdvanced = { openedAdvanced = true },
                    onBack = {},
                )
            }
        }

        composeRule.onNodeWithText("Voice assistant").assertIsDisplayed()
        composeRule.onNodeWithText("Dictation").performClick()
        assertEquals(VoiceInputMode.DICTATION, modeSelected)

        composeRule.onNodeWithText("Default").performScrollTo().performClick()
        assertTrue(openedVoices)

        composeRule.onNodeWithText("Voice & personality").performScrollTo().performClick()
        assertTrue(openedAdvanced)
    }

    @Test
    fun `dictation modes follow provider capabilities and carry the Web hints`() {
        val provider = mutableStateOf("unavailable")
        val mode = mutableStateOf("old-mode")
        val advertised = listOf(
            TranscriptionProviderInfo("deepgram", "Deepgram", listOf("realtime", "standard")),
            TranscriptionProviderInfo("elevenlabs", "ElevenLabs", listOf("standard", "realtime")),
            TranscriptionProviderInfo("openai", "OpenAI", listOf("standard", "realtime")),
            TranscriptionProviderInfo("browser-local", "Browser on-device", listOf("realtime")),
        )
        val providers = nativeDictationProviders(advertised)
        val downgraded = realtimeDowngradedProviders(advertised)
        // OpenAI advertises realtime but this build has no adapter: only its Standard mode is offered.
        assertTrue("openai" in downgraded)
        assertEquals(setOf("openai", "browser-local"), downgraded)
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsSection(title = null) {
                    DictationSourceSettings(
                        providers,
                        provider.value,
                        mode.value,
                        { provider.value = it },
                        { mode.value = it },
                        realtimeUnavailable = downgraded,
                    )
                }
            }
        }
        composeRule.onNodeWithText("Deepgram").assertIsSelected()
        composeRule.onNodeWithText("Browser on-device").assertDoesNotExist()
        composeRule.onNodeWithText("Realtime").assertIsSelected()
        composeRule.onNodeWithText("Record, then transcribe (default)").assertExists()
        composeRule.onNodeWithText("Show live text while speaking; insert the final result when stopped").assertExists()
        // A provider this build runs in realtime carries no Standard-only note.
        composeRule.onNodeWithTag("voice-transcription-standard-fallback").assertDoesNotExist()
        composeRule.onNodeWithText("ElevenLabs").performClick().assertIsSelected()
        composeRule.onNodeWithText("Standard").assertIsSelected()
        composeRule.onNodeWithText("Realtime").performClick().assertIsSelected()
        composeRule.runOnIdle { assertEquals("realtime", mode.value) }
        composeRule.onNodeWithText("OpenAI").performClick()
        composeRule.onNodeWithText("Transcription mode").assertDoesNotExist()
        composeRule.onNodeWithText("Realtime").assertDoesNotExist()
        // P6e: the downgrade is stated — Standard only, no interim text — instead of silently hidden.
        composeRule.onNodeWithTag("voice-transcription-standard-fallback").assertIsDisplayed()
        composeRule.onNodeWithText(
            "Realtime with OpenAI needs a WebRTC client this app does not ship yet, so dictation stays in Standard mode: " +
                "no interim text while you speak — the transcript lands when you stop.",
        ).assertIsDisplayed()
        composeRule.runOnIdle { assertEquals("standard", mode.value) }
        composeRule.onNodeWithText("Deepgram").performClick()
        composeRule.onNodeWithText("Standard").assertIsSelected()
        composeRule.onNodeWithText("Realtime").performClick().assertIsSelected()
        composeRule.onNodeWithTag("voice-transcription-standard-fallback").assertDoesNotExist()
    }

    @Test
    fun `the ElevenLabs assistant backend is a read-only note, not a voice list`() {
        var selected: String? = "unchanged"
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsVoiceVoicesContent(
                    state = VoiceSettingsUiState(
                        settings = VoiceSettings(voiceMode = VoiceInputMode.ASSISTANT),
                        backendsLoaded = true,
                        configuredBackends = listOf("elevenlabs", "gemini-live"),
                        effectiveBackend = "elevenlabs",
                    ),
                    onSelectVoice = { selected = it },
                    onTogglePreview = {},
                    onBack = {},
                )
            }
        }
        composeRule.onNodeWithTag("voice-elevenlabs-unavailable").assertIsDisplayed()
        composeRule.onNodeWithText(
            "ElevenLabs voice conversations need a WebRTC dependency this app does not ship yet, " +
                "so this build runs Gemini Live or Qwen Realtime — use the web app for ElevenLabs.",
        ).assertIsDisplayed()
        // Nothing pretends to be selectable: not even the "Default" row.
        composeRule.onNodeWithText("Default").assertDoesNotExist()
        composeRule.onNodeWithText("Sarah").assertDoesNotExist()
        assertEquals("unchanged", selected)
    }

    @Test
    fun `the voice page states the ElevenLabs assistant is unavailable natively`() {
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsVoiceContent(
                    state = VoiceSettingsUiState(
                        settings = VoiceSettings(voiceMode = VoiceInputMode.ASSISTANT),
                        isOwner = true,
                        backendsLoaded = true,
                        configuredBackends = listOf("elevenlabs", "gemini-live"),
                        effectiveBackend = "elevenlabs",
                    ),
                    onSetVoiceMode = {},
                    onSetBackend = {},
                    onSetDictationProvider = {},
                    onSetTranscriptionMode = {},
                    onSetLanguage = {},
                    onSetProactiveOpening = {},
                    onSetResponseLength = {},
                    onSaveCredential = { _, _ -> },
                    onClearCredential = {},
                    onSaveOpenAiCompatible = { _, _, _ -> },
                    onSaveMaxDuration = {},
                    onOpenVoices = {},
                    onOpenAdvanced = {},
                    onBack = {},
                )
            }
        }
        composeRule.onNodeWithTag("voice-elevenlabs-unavailable").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Voice backend").assertExists()
    }

    @Test
    fun `the advanced diagnostics follow the effective backend, the language and the trim`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val voicePrefs = InMemoryVoicePrefs()
        val dictPrefs = FakeVoiceDictationPrefs()
        val vm = VoiceSettingsViewModel(
            voicePrefs = voicePrefs,
            dictationPrefs = dictPrefs,
            voiceApi = FakeVoiceApi(),
            dictationApi = FakeVoiceDictationApi(),
            isOwner = true,
            scope = backgroundScope,
        )
        vm.start()
        // The hub's default backend here is Gemini Live: no wire cap, the auto language block.
        val gemini = vm.state.value.diagnostics
        assertEquals("gemini-live", gemini.backend)
        assertEquals(null, gemini.wireBudgetBytes)
        assertTrue(gemini.composedBytes > 0)
        assertFalse(gemini.truncated)

        // An explicit language changes the composition the card reports.
        vm.setLanguage("ru")
        assertEquals("ru", vm.state.value.diagnostics.language)
        assertNotEquals(gemini.composedBytes, vm.state.value.diagnostics.composedBytes)

        // ElevenLabs brings its wire cap; layers at the web's own limits overflow it.
        vm.setBackend("elevenlabs")
        assertEquals("elevenlabs", vm.state.value.diagnostics.backend)
        assertEquals(ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES, vm.state.value.diagnostics.wireBudgetBytes)
        vm.setIdentity("x".repeat(VOICE_IDENTITY_MAX_LENGTH))
        vm.setCharacter("y".repeat(VOICE_CHARACTER_MAX_LENGTH))
        assertTrue(vm.state.value.diagnostics.truncated)
        Unit
    }
}
