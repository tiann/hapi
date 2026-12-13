package app.hapi.companion.feature.settings

import app.hapi.companion.feature.chat.composer.DictationApi
import app.hapi.companion.feature.chat.composer.DictationPrefs
import app.hapi.data.api.VoiceApi
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.TranscriptionCredentialStatus
import app.hapi.protocol.wire.TranscriptionCredentialsUpdate
import app.hapi.protocol.wire.TranscriptionProviderInfo
import app.hapi.protocol.wire.VoiceCredentialEntry
import app.hapi.protocol.wire.VoiceCatalogs
import app.hapi.protocol.wire.VoiceInfo
import app.hapi.protocol.wire.transcriptionCredentialsUpdate
import app.hapi.protocol.wire.providerCredential
import app.hapi.protocol.voice.ELEVENLABS_WEBRTC_CONTEXT_MAX_BYTES
import app.hapi.protocol.voice.ELEVENLABS_WEBRTC_MAX_MESSAGE_BYTES
import app.hapi.protocol.voice.ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES
import app.hapi.protocol.voice.VOICE_CHARACTER_MAX_LENGTH
import app.hapi.protocol.voice.VOICE_IDENTITY_MAX_LENGTH
import app.hapi.protocol.voice.VOICE_SYSTEM_PROMPT_MAX_LENGTH
import app.hapi.protocol.voice.VoiceBackendKind
import app.hapi.protocol.voice.getVoicePlatformFixturesPreview
import app.hapi.protocol.voice.resolveComposedVoiceSystemPrompt
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

interface VoicePreviewPlayer {
    fun play(url: String, onEnded: () -> Unit)
    fun stop()
}

/** What the credentials panel says of its last request that went well (web `message` / `maxDurationMessage`). */
enum class CredentialNotice { SAVED, CLEARED, MAX_DURATION_SAVED }

/** Web `VOICE_MAX_DURATION_*` (`@hapi/protocol/voice`). */
const val VOICE_MAX_DURATION_MIN_SECONDS = 60
const val VOICE_MAX_DURATION_MAX_SECONDS = 7200
const val VOICE_MAX_DURATION_DEFAULT_SECONDS = 1800

/** Web `DICTATION_PROVIDER_PRESETS`: the curated cloud dictation providers, in its order. */
val DICTATION_PROVIDER_PRESETS: List<String> = listOf("elevenlabs", "openai", "groq")

/** Web `ASSISTANT_PROVIDERS`: the voice-assistant backends a key can enable. */
val ASSISTANT_CREDENTIAL_PROVIDERS: List<String> = listOf("elevenlabs", "gemini-live", "qwen-realtime")

/**
 * Web `hasOpenAICompatibleCredentials`: the hub marks `openaiCompatible.configured`
 * only once base URL and model both exist, but stores the three fields on
 * their own — a partial entry must stay manageable too.
 */
fun hasOpenAICompatibleCredentials(status: TranscriptionCredentialStatus?): Boolean {
    if (status == null) return false
    val compatible = status.openaiCompatible
    return !compatible.baseUrl.isNullOrBlank() || !compatible.model.isNullOrBlank() || compatible.providerCredential.configured
}

/**
 * Web `dictationOnboardProviders`: the curated presets, plus the legacy
 * Deepgram and the OpenAI-compatible endpoint only while the hub already
 * holds credentials for them, so an existing key stays rotatable and clearable.
 */
fun dictationOnboardProviders(status: TranscriptionCredentialStatus?): List<String> =
    DICTATION_PROVIDER_PRESETS +
        (if (status?.deepgram?.configured == true) listOf("deepgram") else emptyList()) +
        (if (hasOpenAICompatibleCredentials(status)) listOf("openai-compatible") else emptyList())

/** The providers the credentials panel offers in [mode]. */
fun credentialProviders(mode: VoiceInputMode, status: TranscriptionCredentialStatus?): List<String> = when (mode) {
    VoiceInputMode.ASSISTANT -> ASSISTANT_CREDENTIAL_PROVIDERS
    VoiceInputMode.DICTATION -> dictationOnboardProviders(status)
}

/** One provider's standing as the panel reads it (web `statusForProvider`). */
data class CredentialStanding(
    val configured: Boolean,
    val hint: String?,
    val source: String,
    val editable: Boolean,
)

/** Web `statusForProvider`; the OpenAI-compatible entry stands on all three of its fields. */
fun credentialStanding(status: TranscriptionCredentialStatus?, provider: String): CredentialStanding? {
    if (status == null) return null
    return when (provider) {
        "openai-compatible" -> status.openaiCompatible.let { compatible ->
            CredentialStanding(
                configured = compatible.configured,
                hint = compatible.providerCredential.hint,
                source = compatible.source,
                editable = compatible.baseUrlEditable || compatible.modelEditable || compatible.providerCredential.editable,
            )
        }
        "gemini-live" -> status.voiceBackends.geminiLive.toStanding()
        "qwen-realtime" -> status.voiceBackends.qwenRealtime.toStanding()
        "elevenlabs" -> status.elevenlabs.toStanding()
        "openai" -> status.openai.toStanding()
        "groq" -> status.groq.toStanding()
        "deepgram" -> status.deepgram.toStanding()
        else -> null
    }
}

private fun VoiceCredentialEntry.toStanding() = CredentialStanding(configured = configured, hint = hint, source = source, editable = editable)

/**
 * Web's max-duration input check: a whole number of seconds inside
 * [VOICE_MAX_DURATION_MIN_SECONDS]..[VOICE_MAX_DURATION_MAX_SECONDS], else
 * null (the panel then shows `maxDuration.invalid`).
 */
fun parseVoiceMaxDuration(input: String): Int? {
    val parsed = input.trim().toIntOrNull() ?: return null
    return parsed.takeIf { it in VOICE_MAX_DURATION_MIN_SECONDS..VOICE_MAX_DURATION_MAX_SECONDS }
}

/**
 * What the Advanced page reports of the prompt a session would compose, the
 * web's `VoiceDiagnosticsControls` (`settings/voice-advanced.tsx` plus its
 * `settings.voice.wireBudget.*` lines): the backend and language in play, the
 * budget the prompt is held to, the composed size in bytes, and whether the
 * backend's cap had to trim it. Read-only — nothing here is a preference.
 */
data class VoicePromptDiagnostics(
    /** The hub's backend id (`VoiceCatalogs.backendLabel`), null while none is effective yet. */
    val backend: String? = null,
    /** The stored dictation language code, null for auto-detect. */
    val language: String? = null,
    /** ElevenLabs' wire cap in bytes; null on the backends that carry no such cap. */
    val wireBudgetBytes: Int? = null,
    /** Web `settings.voice.wireBudget.storage`: the local storage cap, in chars. */
    val storageBudgetChars: Int = VOICE_SYSTEM_PROMPT_MAX_LENGTH,
    /** Web `settings.voice.wireBudget.composedSize`, in UTF-8 bytes. */
    val composedBytes: Int = 0,
    /** Web `settings.voice.wireBudget.promptTruncated`. */
    val truncated: Boolean = false,
    /** Web `settings.voice.contextNotice`: the last voice session's sentence; null shows no row. */
    val contextNotice: String? = null,
    /** Web `getVoicePlatformFixturesPreview`, narrowed to the sections the effective backend gets. */
    val fixturesPreview: String = voiceFixturesPreview(null),
)

/**
 * The backends this app can actually carry a voice session on: the two the
 * controller opens a socket for (`VoiceAssistantController.resolvePlan`). The
 * hub offers ElevenLabs too, but ConvAI is WebRTC and is not wired natively —
 * picking it fails with `ELEVENLABS_UNSUPPORTED` — so its fixtures stay out of
 * the preview, as the web's backend-only lines only show for a backend in play.
 */
val ANDROID_VOICE_CHANNELS: Set<String> = setOf("gemini-live", "qwen-realtime")

/**
 * One part of the shipped fixtures that only one backend is handed. The shared
 * document (`VOICE_PLATFORM_FIXTURES`) is every backend's; these say what each
 * transport adds on top of it, and are shown only for the backend in play.
 */
private class VoiceFixtureSection(val backend: String, val heading: String, val body: String)

private val voiceFixtureSections: List<VoiceFixtureSection> = listOf(
    VoiceFixtureSection(
        backend = "elevenlabs",
        heading = "ElevenLabs ConvAI (WebRTC)",
        body = "The composed prompt rides the WebRTC setup: $ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES B for the agent's " +
            "prompt, $ELEVENLABS_WEBRTC_MAX_MESSAGE_BYTES B per message, $ELEVENLABS_WEBRTC_CONTEXT_MAX_BYTES B for " +
            "the session context delivered on connect.",
    ),
    VoiceFixtureSection(
        backend = "gemini-live",
        heading = "Gemini Live",
        body = "The composed prompt rides the connect URL's ?systemPrompt= and the hub applies it in the setup; " +
            "the affective-dialog switch is the setup's enableAffectiveDialog.",
    ),
    VoiceFixtureSection(
        backend = "qwen-realtime",
        heading = "Qwen Realtime",
        body = "The composed prompt is the session.update instructions; a context update re-sends them with the " +
            "new context appended, so the instructions never lose their layers.",
    ),
)

/**
 * The read-only fixtures the Advanced page shows (web `getVoicePlatformFixturesPreview`
 * in the card's `<pre>`), narrowed to the effective backend: the shared platform
 * document, plus the section that backend adds — and only where the app has a
 * channel for it, so ElevenLabs' section never appears here.
 */
fun voiceFixturesPreview(backend: String?): String {
    val parts = mutableListOf(getVoicePlatformFixturesPreview())
    val channel = backend?.takeIf { it in ANDROID_VOICE_CHANNELS }
    voiceFixtureSections.filter { it.backend == channel }.forEach { section ->
        parts += "# ${section.heading}\n\n${section.body}"
    }
    return parts.joinToString("\n\n")
}

/**
 * The diagnostics of [settings] on [backend] with [language]: the same
 * composition a session sends (`VoiceAssistantController.resolvePlan`), held
 * to the same caps — ElevenLabs' 12 000-byte wire budget, which is what
 * truncates; the other backends truncate nothing there.
 */
fun voicePromptDiagnostics(
    settings: VoiceSettings,
    language: String?,
    backend: String?,
): VoicePromptDiagnostics {
    val kind = VoiceBackendKind.fromId(backend)
    val composed = resolveComposedVoiceSystemPrompt(settings.toPersonalityPreferences(), language, kind)
    return VoicePromptDiagnostics(
        backend = backend,
        language = language,
        wireBudgetBytes = if (kind == VoiceBackendKind.ELEVENLABS) ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES else null,
        composedBytes = composed.wireBytes,
        truncated = composed.truncated,
        contextNotice = settings.contextNotice,
        fixturesPreview = voiceFixturesPreview(backend),
    )
}

data class VoiceSettingsUiState(
    val settings: VoiceSettings = VoiceSettings(),
    val isOwner: Boolean = false,
    val backendsLoaded: Boolean = false,
    val configuredBackends: List<String> = emptyList(),
    val effectiveBackend: String? = null,
    val providersLoaded: Boolean = false,
    val providers: List<TranscriptionProviderInfo> = emptyList(),
    val storedProviderId: String? = null,
    val language: String? = null,
    /** The Advanced page's read-only prompt card, kept in step with the layers above. */
    val diagnostics: VoicePromptDiagnostics = VoicePromptDiagnostics(),
    val voices: List<VoiceInfo> = VoiceCatalogs.ELEVENLABS_FALLBACK_VOICES,
    val playingVoiceId: String? = null,
    val credentials: TranscriptionCredentialStatus? = null,
    val credentialsBusy: Boolean = false,
    /** Blank where the failure carried no words of its own: the panel shows `saveFailed` then. */
    val credentialsError: String? = null,
    val credentialsNotice: CredentialNotice? = null,
    val maxDurationBusy: Boolean = false,
    val maxDurationError: String? = null,
    val maxDurationNotice: CredentialNotice? = null,
)

/** The credentials panel's request state, updated as one. */
private data class CredentialsRequestState(
    val status: TranscriptionCredentialStatus? = null,
    val busy: Boolean = false,
    val error: String? = null,
    val notice: CredentialNotice? = null,
    val maxDurationBusy: Boolean = false,
    val maxDurationError: String? = null,
    val maxDurationNotice: CredentialNotice? = null,
)

class VoiceSettingsViewModel(
    private val voicePrefs: VoicePrefs,
    private val dictationPrefs: DictationPrefs,
    private val voiceApi: VoiceApi,
    private val dictationApi: DictationApi,
    private val isOwner: Boolean = false,
    private val scope: CoroutineScope,
    private val previewPlayer: VoicePreviewPlayer? = null,
    private val resolveIsOwner: (suspend () -> Boolean)? = null,
) {
    private val ownerState = MutableStateFlow(isOwner)
    private val backendState = MutableStateFlow<Pair<Boolean, Pair<String?, List<String>>>>(false to (null to emptyList()))
    private val providersState = MutableStateFlow<Pair<Boolean, List<TranscriptionProviderInfo>>>(false to emptyList())
    private val playingVoiceId = MutableStateFlow<String?>(null)
    private val credentialsRequest = MutableStateFlow(CredentialsRequestState())

    private val mutableState = MutableStateFlow(VoiceSettingsUiState(isOwner = isOwner))
    val state: StateFlow<VoiceSettingsUiState> = mutableState.asStateFlow()

    private var started = false

    fun start() {
        if (started) return
        started = true
        if (resolveIsOwner != null) {
            scope.launch {
                val resolved = runCatching { resolveIsOwner.invoke() }.getOrDefault(false)
                ownerState.value = resolved
                if (resolved) refreshCredentials()
            }
        }
        scope.launch {
            combine(
                voicePrefs.settings,
                dictationPrefs.providerId,
                dictationPrefs.language,
                backendState,
                providersState,
            ) { s, provId, lang, backendPair, provPair ->
                val (bLoaded, bVal) = backendPair
                val (hubDefaultBackend, backends) = bVal
                val effectiveBackend = when {
                    s.backend != null && s.backend in backends -> s.backend
                    hubDefaultBackend != null && hubDefaultBackend in backends -> hubDefaultBackend
                    backends.isNotEmpty() -> backends.first()
                    else -> s.backend ?: hubDefaultBackend
                }
                val (pLoaded, providers) = provPair
                VoiceSettingsUiState(
                    settings = s,
                    isOwner = ownerState.value,
                    backendsLoaded = bLoaded,
                    configuredBackends = backends,
                    effectiveBackend = effectiveBackend,
                    providersLoaded = pLoaded,
                    providers = providers,
                    storedProviderId = provId,
                    language = lang,
                    diagnostics = voicePromptDiagnostics(s, lang, effectiveBackend),
                )
            }.combine(ownerState) { ui, owner ->
                ui.copy(isOwner = owner)
            }.combine(
                combine(playingVoiceId, credentialsRequest) { playing, request -> playing to request },
            ) { base, (playing, request) ->
                // ElevenLabs ConvAI is not wired natively (no WebRTC dependency), so its voices
                // screen is a read-only note: the catalog below only labels the stored pick.
                val voices = when (base.effectiveBackend) {
                    "gemini-live" -> VoiceCatalogs.GEMINI_LIVE_VOICES
                    "qwen-realtime" -> VoiceCatalogs.QWEN_REALTIME_VOICES
                    else -> VoiceCatalogs.ELEVENLABS_FALLBACK_VOICES
                }
                base.copy(
                    voices = voices,
                    playingVoiceId = playing,
                    credentials = request.status,
                    credentialsBusy = request.busy,
                    credentialsError = request.error,
                    credentialsNotice = request.notice,
                    maxDurationBusy = request.maxDurationBusy,
                    maxDurationError = request.maxDurationError,
                    maxDurationNotice = request.maxDurationNotice,
                )
            }.collect { next -> mutableState.value = next }
        }
        refreshBackends()
        refreshProviders()
        if (ownerState.value) refreshCredentials()
    }

    fun refreshBackends() {
        scope.launch {
            try {
                val res = voiceApi.getVoiceBackend()
                backendState.value = true to (res.backend to res.backends)
            } catch (c: CancellationException) {
                throw c
            } catch (_: Exception) {
                backendState.value = true to (null to emptyList())
            }
        }
    }

    fun refreshProviders() {
        scope.launch {
            try {
                val list = dictationApi.transcriptionProviders().providers
                providersState.value = true to list
            } catch (c: CancellationException) {
                throw c
            } catch (_: Exception) {
                providersState.value = true to emptyList()
            }
        }
    }

    fun refreshCredentials() {
        if (!ownerState.value) return
        scope.launch {
            val status = try {
                voiceApi.getTranscriptionCredentials()
            } catch (c: CancellationException) {
                throw c
            } catch (_: Exception) {
                null
            }
            credentialsRequest.update { it.copy(status = status) }
        }
    }

    fun setVoiceMode(mode: VoiceInputMode) = write { it.copy(voiceMode = mode) }
    fun setBackend(backend: String) = write { it.copy(backend = backend) }
    fun setVoice(voiceId: String?) {
        val backend = mutableState.value.effectiveBackend
        write { it.withVoiceId(backend, voiceId) }
    }

    fun setDictationProvider(id: String?) {
        scope.launch { dictationPrefs.setProviderId(id) }
    }

    fun setLanguage(code: String?) {
        scope.launch { dictationPrefs.setLanguage(code) }
    }

    fun setTranscriptionMode(mode: String) = write { it.copy(transcriptionMode = mode) }
    fun setProactiveOpening(brief: Boolean) = write { it.copy(proactiveOpening = brief) }
    fun setResponseLength(length: VoiceResponseLength) = write { it.copy(responseLength = length) }
    fun setPreset(preset: VoicePersonalityPreset) = write { it.copy(preset = preset) }

    // Web `useVoicePersonality`: the editors cap at the web's lengths, and the
    // three resets and the append work on the layers the composed prompt reads.
    fun setIdentity(identity: String) = write { it.copy(identity = identity.take(VOICE_IDENTITY_MAX_LENGTH)) }
    fun setCharacter(character: String) = write { it.copy(character = character.take(VOICE_CHARACTER_MAX_LENGTH)) }
    fun resetIdentity() = write { it.copy(identity = "") }
    fun resetCharacter() = write { it.copy(character = "") }
    fun resetVoicePersonalityLayers() = write { it.copy(identity = "", character = "") }
    fun appendPresetDeliveryToCharacter() = write { it.appendingPresetDelivery() }
    fun setGeminiAffectiveDialog(enabled: Boolean) = write { it.copy(geminiAffectiveDialog = enabled) }

    fun togglePreviewVoice(voice: VoiceInfo) {
        val player = previewPlayer ?: return
        if (voice.previewUrl.isBlank()) return
        if (playingVoiceId.value == voice.id) {
            stopPreview()
            return
        }
        setVoice(voice.id)
        player.stop()
        playingVoiceId.value = voice.id
        player.play(voice.previewUrl) {
            if (playingVoiceId.value == voice.id) playingVoiceId.value = null
        }
    }

    fun stopPreview() {
        previewPlayer?.stop()
        playingVoiceId.value = null
    }

    fun saveCredential(providerKey: String, credential: String) {
        val trimmed = credential.trim()
        if (trimmed.isEmpty()) return
        val patch = when (providerKey) {
            "openai" -> transcriptionCredentialsUpdate(openAi = OptionalField.Present(trimmed))
            "elevenlabs" -> transcriptionCredentialsUpdate(eleven = OptionalField.Present(trimmed))
            "groq" -> transcriptionCredentialsUpdate(groq = OptionalField.Present(trimmed))
            "deepgram" -> transcriptionCredentialsUpdate(deepgram = OptionalField.Present(trimmed))
            "gemini-live" -> transcriptionCredentialsUpdate(gemini = OptionalField.Present(trimmed))
            "qwen-realtime" -> transcriptionCredentialsUpdate(qwen = OptionalField.Present(trimmed))
            else -> return
        }
        applyCredentialPatch(patch)
    }

    /** Web `buildUpdate(true)`: null for each editable field, the rest left alone. */
    fun clearCredential(providerKey: String) {
        val status = credentialsRequest.value.status
        val patch = when (providerKey) {
            "openai" -> transcriptionCredentialsUpdate(openAi = OptionalField.Present(null))
            "elevenlabs" -> transcriptionCredentialsUpdate(eleven = OptionalField.Present(null))
            "groq" -> transcriptionCredentialsUpdate(groq = OptionalField.Present(null))
            "deepgram" -> transcriptionCredentialsUpdate(deepgram = OptionalField.Present(null))
            "gemini-live" -> transcriptionCredentialsUpdate(gemini = OptionalField.Present(null))
            "qwen-realtime" -> transcriptionCredentialsUpdate(qwen = OptionalField.Present(null))
            "openai-compatible" -> {
                val compatible = status?.openaiCompatible
                transcriptionCredentialsUpdate(
                    compatibleBaseUrl = if (compatible?.baseUrlEditable != false) OptionalField.Present(null) else OptionalField.Absent,
                    compatibleModel = if (compatible?.modelEditable != false) OptionalField.Present(null) else OptionalField.Absent,
                    compatibleCredential = if (compatible?.providerCredential?.editable != false) OptionalField.Present(null) else OptionalField.Absent,
                )
            }
            else -> return
        }
        applyCredentialPatch(patch, CredentialNotice.CLEARED)
    }

    /**
     * Web `buildUpdate(false)` for the OpenAI-compatible endpoint: an empty
     * field means "leave unchanged" (absent), never a clear — the panel seeds
     * the stored values so Save does not blank them. Clear sends the nulls.
     */
    fun saveOpenAiCompatible(baseUrl: String, model: String, credential: String) {
        val compatible = credentialsRequest.value.status?.openaiCompatible
        val key = credential.trim()
        applyCredentialPatch(
            transcriptionCredentialsUpdate(
                compatibleBaseUrl = presentIfEditable(baseUrl, compatible?.baseUrlEditable),
                compatibleModel = presentIfEditable(model, compatible?.modelEditable),
                compatibleCredential = if (compatible?.providerCredential?.editable == false) {
                    OptionalField.Absent
                } else if (key.isNotEmpty()) {
                    OptionalField.Present(key)
                } else {
                    OptionalField.Absent
                },
            ),
            CredentialNotice.SAVED,
        )
    }

    /** The trimmed value where it is editable and non-blank; absent otherwise, so the hub keeps what it has. */
    private fun presentIfEditable(value: String, editable: Boolean?): OptionalField<String?> =
        if (editable == false || value.isBlank()) OptionalField.Absent else OptionalField.Present(value.trim())

    /** Web `saveMaxDuration`: the panel validates first ([parseVoiceMaxDuration]); the hub's answer replaces the field. */
    fun saveElevenLabsMaxDuration(seconds: Int) {
        applyMaxDurationPatch(TranscriptionCredentialsUpdate(elevenLabsMaxDurationSeconds = OptionalField.Present(seconds)))
    }

    /** Web `resetMaxDuration`: null clears the hub's override, back to its default. */
    fun resetElevenLabsMaxDuration() {
        applyMaxDurationPatch(TranscriptionCredentialsUpdate(elevenLabsMaxDurationSeconds = OptionalField.Present(null)))
    }

    private fun applyMaxDurationPatch(patch: TranscriptionCredentialsUpdate) {
        if (!ownerState.value || credentialsRequest.value.maxDurationBusy) return
        credentialsRequest.update { it.copy(maxDurationBusy = true, maxDurationError = null, maxDurationNotice = null) }
        scope.launch {
            try {
                val next = voiceApi.updateTranscriptionCredentials(patch)
                credentialsRequest.update {
                    it.copy(status = next, maxDurationBusy = false, maxDurationNotice = CredentialNotice.MAX_DURATION_SAVED)
                }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                credentialsRequest.update { it.copy(maxDurationBusy = false, maxDurationError = e.message.orEmpty()) }
            }
        }
    }

    /** One credential change at a time; success clears the error and shows [notice], failure keeps the status. */
    private fun applyCredentialPatch(patch: TranscriptionCredentialsUpdate, notice: CredentialNotice = CredentialNotice.SAVED) {
        if (!ownerState.value || credentialsRequest.value.busy) return
        credentialsRequest.update { it.copy(busy = true, error = null, notice = null) }
        scope.launch {
            try {
                val next = voiceApi.updateTranscriptionCredentials(patch)
                credentialsRequest.update { it.copy(status = next, busy = false, notice = notice) }
                refreshBackends()
                refreshProviders()
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                credentialsRequest.update { it.copy(busy = false, error = e.message?.takeIf { msg -> msg.isNotBlank() } ?: "") }
            }
        }
    }

    private fun write(transform: (VoiceSettings) -> VoiceSettings) {
        scope.launch { voicePrefs.update(transform) }
    }
}
