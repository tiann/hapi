package app.hapi.companion.feature.settings

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import app.hapi.protocol.voice.VOICE_CHARACTER_MAX_LENGTH
import app.hapi.protocol.voice.VoicePersonalityPresetId
import app.hapi.protocol.voice.VoicePersonalityPreferences
import app.hapi.protocol.voice.VoiceResponseLengthOption
import app.hapi.protocol.voice.getPresetDeliverySnippet
import app.hapi.protocol.voice.isDefaultVoicePersonality
import app.hapi.protocol.voice.jsTrim
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update

enum class VoiceInputMode(val storageKey: String) {
    ASSISTANT("assistant"),
    DICTATION("dictation");

    companion object {
        fun fromStorageKey(raw: String?): VoiceInputMode =
            entries.firstOrNull { it.storageKey == raw } ?: DICTATION
    }
}

enum class VoiceResponseLength(val storageKey: String) {
    BRIEF("brief"),
    BALANCED("balanced"),
    DETAILED("detailed");

    companion object {
        fun fromStorageKey(raw: String?): VoiceResponseLength =
            entries.firstOrNull { it.storageKey == raw } ?: BALANCED
    }
}

enum class VoicePersonalityPreset(val storageKey: String) {
    BALANCED("balanced"),
    WARM("warm"),
    CALM("calm"),
    DIRECT("direct"),
    CUSTOM("custom");

    companion object {
        fun fromStorageKey(raw: String?): VoicePersonalityPreset =
            entries.firstOrNull { it.storageKey == raw } ?: BALANCED
    }
}

/** The protocol module's ids, which share the web's storage keys. */
fun VoicePersonalityPreset.toPresetId(): VoicePersonalityPresetId = VoicePersonalityPresetId.fromId(storageKey)
fun VoiceResponseLength.toResponseLengthOption(): VoiceResponseLengthOption = VoiceResponseLengthOption.fromId(storageKey)

internal fun normalizeVoiceTranscriptionMode(raw: String?): String = if (raw == "realtime") "realtime" else "standard"

data class VoiceSettings(
    val voiceMode: VoiceInputMode = VoiceInputMode.DICTATION,
    val backend: String? = null,
    val elevenLabsVoiceId: String? = null,
    val geminiVoiceId: String? = null,
    val qwenVoiceId: String? = null,
    val transcriptionMode: String = "standard",
    val proactiveOpening: Boolean = false,
    val responseLength: VoiceResponseLength = VoiceResponseLength.BALANCED,
    val preset: VoicePersonalityPreset = VoicePersonalityPreset.BALANCED,
    val identity: String = "",
    val character: String = "",
    /** Web `prefs.gemini.affective_dialog`: `enableAffectiveDialog` on the Gemini Live setup. */
    val geminiAffectiveDialog: Boolean = true,
    /**
     * Web `VOICE_CONTEXT_NOTICE_STORAGE_KEY` (`voiceContextStream.ts`): what the
     * last prepared voice session said of its context — the history streamed
     * after connect, or shortened to fit the backend's wire. Device-side, so
     * [DataStoreVoicePrefs.writeTransferable] never moves it; the Advanced
     * page's card shows it, and a session with nothing to say clears it.
     */
    val contextNotice: String? = null,
) {
    fun voiceIdFor(backend: String?): String? = when (backend) {
        "gemini-live" -> geminiVoiceId
        "qwen-realtime" -> qwenVoiceId
        else -> elevenLabsVoiceId
    }

    fun withVoiceId(backend: String?, voiceId: String?): VoiceSettings = when (backend) {
        "gemini-live" -> copy(geminiVoiceId = voiceId)
        "qwen-realtime" -> copy(qwenVoiceId = voiceId)
        else -> copy(elevenLabsVoiceId = voiceId)
    }

    /** The layers a session composes (`resolveComposedVoiceSystemPrompt`); the native editor never sets a legacy monolith. */
    fun toPersonalityPreferences(): VoicePersonalityPreferences = VoicePersonalityPreferences(
        preset = preset.toPresetId(),
        identity = identity,
        character = character,
        responseLength = responseLength.toResponseLengthOption(),
        geminiAffectiveDialog = geminiAffectiveDialog,
    )

    /** Web `isDefaultVoicePersonality`: the balanced preset with nothing typed, at the balanced response length. */
    val isDefaultPersonality: Boolean
        get() = isDefaultVoicePersonality(toPersonalityPreferences())

    /** Web `getPresetDeliverySnippet`: the selected preset's delivery text, empty for balanced and custom. */
    val presetDeliverySnippet: String
        get() = getPresetDeliverySnippet(preset.toPresetId())
}

/**
 * Web `appendPresetDeliveryToCharacter`: the selected preset's delivery text
 * joins the character layer once (so the character keeps it when the preset
 * changes), within the web's length cap; balanced and custom have nothing to add.
 */
fun VoiceSettings.appendingPresetDelivery(): VoiceSettings {
    val snippet = jsTrim(presetDeliverySnippet)
    if (snippet.isEmpty()) return this
    val base = jsTrim(character)
    val merged = when {
        base.contains(snippet) -> base
        base.isNotEmpty() -> "$base\n\n$snippet"
        else -> snippet
    }
    return copy(character = merged.take(VOICE_CHARACTER_MAX_LENGTH))
}

interface VoicePrefs {
    val settings: Flow<VoiceSettings>
    suspend fun update(transform: (VoiceSettings) -> VoiceSettings)

    /**
     * Web `storeVoiceContextNotice` (`voiceContextStream.ts`): the last voice
     * session's context sentence, in its own key — a settings write neither
     * carries nor clears it. Blank removes the key, as the web's does.
     */
    suspend fun setContextNotice(notice: String?)
}

class InMemoryVoicePrefs(initial: VoiceSettings = VoiceSettings()) : VoicePrefs {
    private val state = MutableStateFlow(initial)
    override val settings: StateFlow<VoiceSettings> = state.asStateFlow()
    override suspend fun update(transform: (VoiceSettings) -> VoiceSettings) {
        state.update(transform)
    }

    override suspend fun setContextNotice(notice: String?) {
        val kept = notice?.trim()?.takeIf { it.isNotEmpty() }
        state.update { it.copy(contextNotice = kept) }
    }
}

class DataStoreVoicePrefs(private val dataStore: DataStore<Preferences>) : VoicePrefs {

    override val settings: Flow<VoiceSettings> = dataStore.data
        .catch { e -> if (e is IOException) emit(emptyPreferences()) else throw e }
        .map(::read)
        .distinctUntilChanged()

    override suspend fun update(transform: (VoiceSettings) -> VoiceSettings) {
        dataStore.edit { prefs ->
            val next = transform(read(prefs))
            writeTransferable(prefs, next)
            // The web's `gemini.affective_dialog` rides in its residual; this stays device-side.
            prefs[GEMINI_AFFECTIVE_DIALOG_KEY] = next.geminiAffectiveDialog
        }
    }

    override suspend fun setContextNotice(notice: String?) {
        val kept = notice?.trim()?.takeIf { it.isNotEmpty() }
        dataStore.edit { prefs ->
            if (kept == null) prefs.remove(CONTEXT_NOTICE_KEY) else prefs[CONTEXT_NOTICE_KEY] = kept
        }
    }

    companion object {
        internal fun read(prefs: Preferences): VoiceSettings = VoiceSettings(
            voiceMode = VoiceInputMode.fromStorageKey(prefs[MODE_KEY]),
            backend = prefs[BACKEND_KEY]?.takeIf { it.isNotBlank() },
            elevenLabsVoiceId = prefs[ELEVENLABS_VOICE_KEY]?.takeIf { it.isNotBlank() },
            geminiVoiceId = prefs[GEMINI_VOICE_KEY]?.takeIf { it.isNotBlank() },
            qwenVoiceId = prefs[QWEN_VOICE_KEY]?.takeIf { it.isNotBlank() },
            transcriptionMode = normalizeVoiceTranscriptionMode(prefs[TRANSCRIPTION_MODE_KEY]),
            proactiveOpening = prefs[PROACTIVE_KEY] ?: false,
            responseLength = VoiceResponseLength.fromStorageKey(prefs[RESPONSE_LENGTH_KEY]),
            preset = VoicePersonalityPreset.fromStorageKey(prefs[PRESET_KEY]),
            identity = prefs[IDENTITY_KEY].orEmpty(),
            character = prefs[CHARACTER_KEY].orEmpty(),
            // The web's default: on unless switched off.
            geminiAffectiveDialog = prefs[GEMINI_AFFECTIVE_DIALOG_KEY] ?: true,
            contextNotice = prefs[CONTEXT_NOTICE_KEY]?.takeIf { it.isNotBlank() },
        )

        /**
         * Every path that writes these settings — a toggle here, a settings import — also drops
         * the two keys P6e removed, so a value an earlier build stored never lingers.
         */
        internal fun writeTransferable(prefs: MutablePreferences, next: VoiceSettings) {
            prefs[MODE_KEY] = next.voiceMode.storageKey
            if (next.backend.isNullOrBlank()) prefs.remove(BACKEND_KEY) else prefs[BACKEND_KEY] = next.backend
            if (next.elevenLabsVoiceId.isNullOrBlank()) prefs.remove(ELEVENLABS_VOICE_KEY) else prefs[ELEVENLABS_VOICE_KEY] = next.elevenLabsVoiceId
            if (next.geminiVoiceId.isNullOrBlank()) prefs.remove(GEMINI_VOICE_KEY) else prefs[GEMINI_VOICE_KEY] = next.geminiVoiceId
            if (next.qwenVoiceId.isNullOrBlank()) prefs.remove(QWEN_VOICE_KEY) else prefs[QWEN_VOICE_KEY] = next.qwenVoiceId
            prefs[TRANSCRIPTION_MODE_KEY] = normalizeVoiceTranscriptionMode(next.transcriptionMode)
            prefs[PROACTIVE_KEY] = next.proactiveOpening
            prefs[RESPONSE_LENGTH_KEY] = next.responseLength.storageKey
            prefs[PRESET_KEY] = next.preset.storageKey
            prefs[IDENTITY_KEY] = next.identity
            prefs[CHARACTER_KEY] = next.character
            prefs.remove(LEGACY_SOUND_CHIMES_KEY)
            prefs.remove(LEGACY_DIAGNOSTIC_LOG_KEY)
        }

        val MODE_KEY = stringPreferencesKey("voice_input_mode")
        val BACKEND_KEY = stringPreferencesKey("voice_backend")
        val ELEVENLABS_VOICE_KEY = stringPreferencesKey("voice_elevenlabs_id")
        val GEMINI_VOICE_KEY = stringPreferencesKey("voice_gemini_id")
        val QWEN_VOICE_KEY = stringPreferencesKey("voice_qwen_id")
        val TRANSCRIPTION_MODE_KEY = stringPreferencesKey("voice_transcription_mode")
        val PROACTIVE_KEY = booleanPreferencesKey("voice_proactive_opening")
        val RESPONSE_LENGTH_KEY = stringPreferencesKey("voice_response_length")
        val PRESET_KEY = stringPreferencesKey("voice_personality_preset")
        val IDENTITY_KEY = stringPreferencesKey("voice_personality_identity")
        val CHARACTER_KEY = stringPreferencesKey("voice_personality_character")
        val GEMINI_AFFECTIVE_DIALOG_KEY = booleanPreferencesKey("voice_gemini_affective_dialog")

        /**
         * Web `VOICE_CONTEXT_NOTICE_STORAGE_KEY`, the localStorage key it replaces. Its
         * own key on purpose: [writeTransferable] never names it, so a settings write
         * (or a backup import through [update]) leaves the last session's notice alone.
         */
        val CONTEXT_NOTICE_KEY = stringPreferencesKey("voice_context_notice")

        /**
         * P6e: the "Connect & turn chimes" and "Diagnostic transcript log" switches had no
         * reader anywhere — no chime was played and no transcript was collected — and the web
         * has no matching setting, so both left [VoiceSettings]. The keys are named only so
         * [writeTransferable] can purge what earlier builds stored.
         */
        val LEGACY_SOUND_CHIMES_KEY = booleanPreferencesKey("voice_sound_chimes")
        val LEGACY_DIAGNOSTIC_LOG_KEY = booleanPreferencesKey("voice_diagnostic_log")
    }
}
