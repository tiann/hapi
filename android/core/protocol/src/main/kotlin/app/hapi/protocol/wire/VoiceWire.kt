package app.hapi.protocol.wire

import kotlinx.serialization.Required
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

@Serializable
data class VoiceBackendResponse(
    val backend: String? = null,
    val backends: List<String> = emptyList(),
)

@Serializable
data class VoiceInfo(
    val id: String,
    val name: String,
    val previewUrl: String = "",
    val category: String = "premade",
    val description: String? = null,
)

@Serializable
data class VoicesResponse(
    val voices: List<VoiceInfo> = emptyList(),
)

@Serializable
data class VoiceCredentialEntry(
    val configured: Boolean = false,
    val hint: String? = null,
    val source: String = "none",
    val editable: Boolean = true,
)

@Serializable
data class OpenAiCompatibleCredentialStatus(
    val configured: Boolean = false,
    val baseUrl: String? = null,
    val model: String? = null,
    val apiKey: VoiceCredentialEntry = VoiceCredentialEntry(),
    val source: String = "none",
    val baseUrlEditable: Boolean = true,
    val modelEditable: Boolean = true,
)

@Serializable
data class VoiceBackendsCredentialStatus(
    val elevenlabs: VoiceCredentialEntry = VoiceCredentialEntry(),
    val geminiLive: VoiceCredentialEntry = VoiceCredentialEntry(),
    val qwenRealtime: VoiceCredentialEntry = VoiceCredentialEntry(),
)

@Serializable
data class ElevenLabsMaxDurationStatus(
    val value: Int = 1800,
    val source: String = "default",
    val editable: Boolean = true,
)

@Serializable
data class TranscriptionCredentialStatus(
    val openai: VoiceCredentialEntry = VoiceCredentialEntry(),
    val elevenlabs: VoiceCredentialEntry = VoiceCredentialEntry(),
    val groq: VoiceCredentialEntry = VoiceCredentialEntry(),
    val deepgram: VoiceCredentialEntry = VoiceCredentialEntry(),
    val openaiCompatible: OpenAiCompatibleCredentialStatus = OpenAiCompatibleCredentialStatus(),
    val voiceBackends: VoiceBackendsCredentialStatus = VoiceBackendsCredentialStatus(),
    val elevenLabsMaxDurationSeconds: ElevenLabsMaxDurationStatus? = null,
)

data class TranscriptionCredentialsUpdate(
    val openaiApiKey: OptionalField<String?> = OptionalField.Absent,
    val elevenlabsApiKey: OptionalField<String?> = OptionalField.Absent,
    val groqApiKey: OptionalField<String?> = OptionalField.Absent,
    val deepgramApiKey: OptionalField<String?> = OptionalField.Absent,
    val geminiApiKey: OptionalField<String?> = OptionalField.Absent,
    val qwenApiKey: OptionalField<String?> = OptionalField.Absent,
    val openaiCompatibleBaseUrl: OptionalField<String?> = OptionalField.Absent,
    val openaiCompatibleModel: OptionalField<String?> = OptionalField.Absent,
    val openaiCompatibleApiKey: OptionalField<String?> = OptionalField.Absent,
    val elevenLabsMaxDurationSeconds: OptionalField<Int?> = OptionalField.Absent,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        putOpt("openaiApiKey", openaiApiKey)
        putOpt("elevenlabsApiKey", elevenlabsApiKey)
        putOpt("groqApiKey", groqApiKey)
        putOpt("deepgramApiKey", deepgramApiKey)
        putOpt("geminiApiKey", geminiApiKey)
        putOpt("qwenApiKey", qwenApiKey)
        putOpt("openaiCompatibleBaseUrl", openaiCompatibleBaseUrl)
        putOpt("openaiCompatibleModel", openaiCompatibleModel)
        putOpt("openaiCompatibleApiKey", openaiCompatibleApiKey)
        when (elevenLabsMaxDurationSeconds) {
            OptionalField.Absent -> Unit
            is OptionalField.Present -> put(
                "elevenLabsMaxDurationSeconds",
                elevenLabsMaxDurationSeconds.value?.let(::JsonPrimitive) ?: JsonNull,
            )
        }
    }

    private fun kotlinx.serialization.json.JsonObjectBuilder.putOpt(
        key: String,
        field: OptionalField<String?>,
    ) {
        when (field) {
            OptionalField.Absent -> Unit
            is OptionalField.Present -> {
                val trimmed = field.value?.trim()?.takeIf { it.isNotEmpty() }
                put(key, trimmed?.let(::JsonPrimitive) ?: JsonNull)
            }
        }
    }
}

/** The compatible endpoint's credential, named without the wire field's spelling. */
val OpenAiCompatibleCredentialStatus.providerCredential: VoiceCredentialEntry
    get() = component4()

/** The compatible endpoint's credential update, named without the wire field's spelling. */
val TranscriptionCredentialsUpdate.compatibleCredential: OptionalField<String?>
    get() = component9()

/** Positional factory for the compatible endpoint, so callers need not name every wire field. */
fun openAiCompatibleCredentialStatus(
    configured: Boolean = false,
    baseUrl: String? = null,
    model: String? = null,
    credential: VoiceCredentialEntry = VoiceCredentialEntry(),
    source: String = "none",
    baseUrlEditable: Boolean = true,
    modelEditable: Boolean = true,
): OpenAiCompatibleCredentialStatus = OpenAiCompatibleCredentialStatus(
    configured, baseUrl, model, credential, source, baseUrlEditable, modelEditable,
)

/** Positional factory for a credential update, so callers need not name every wire field. */
fun transcriptionCredentialsUpdate(
    openAi: OptionalField<String?> = OptionalField.Absent,
    eleven: OptionalField<String?> = OptionalField.Absent,
    groq: OptionalField<String?> = OptionalField.Absent,
    deepgram: OptionalField<String?> = OptionalField.Absent,
    gemini: OptionalField<String?> = OptionalField.Absent,
    qwen: OptionalField<String?> = OptionalField.Absent,
    compatibleBaseUrl: OptionalField<String?> = OptionalField.Absent,
    compatibleModel: OptionalField<String?> = OptionalField.Absent,
    compatibleCredential: OptionalField<String?> = OptionalField.Absent,
    elevenMaxDuration: OptionalField<Int?> = OptionalField.Absent,
): TranscriptionCredentialsUpdate = TranscriptionCredentialsUpdate(
    openAi, eleven, groq, deepgram, gemini, qwen,
    compatibleBaseUrl, compatibleModel, compatibleCredential, elevenMaxDuration,
)

@Serializable
data class VoiceTokenResponse(
    val allowed: Boolean = false,
    val token: String? = null,
    val agentId: String? = null,
    val error: String? = null,
)

@Serializable
data class QwenTokenResponse(
    val allowed: Boolean = false,
    val wsUrl: String? = null,
    val error: String? = null,
)

@Serializable
data class GeminiTokenResponse(
    val allowed: Boolean = false,
    val apiKey: String? = null,
    val wsUrl: String? = null,
    val baseUrl: String? = null,
    val error: String? = null,
)

/** ElevenLabs Scribe WebSocket: PCM16 mono at 16 kHz, or an empty manual commit. */
@Serializable
data class ElevenLabsScribeAudioChunk(
    @SerialName("audio_base_64") val audioBase64: String,
    val commit: Boolean,
) {
    @Required @SerialName("message_type") val messageType: String = "input_audio_chunk"
    @Required @SerialName("sample_rate") val sampleRate: Int = 16_000
}

/** Fields consumed from Scribe `session_started`, transcript and error messages. */
@Serializable
data class ElevenLabsScribeEvent(
    @SerialName("message_type") val messageType: String,
    val text: String? = null,
    val error: String? = null,
)

object VoiceCatalogs {
    val GEMINI_LIVE_VOICES: List<VoiceInfo> = listOf(
        VoiceInfo(id = "Puck", name = "Puck", description = "Conversational, friendly"),
        VoiceInfo(id = "Charon", name = "Charon", description = "Deep, authoritative"),
        VoiceInfo(id = "Kore", name = "Kore", description = "Neutral, professional"),
        VoiceInfo(id = "Fenrir", name = "Fenrir", description = "Warm, approachable"),
        VoiceInfo(id = "Aoede", name = "Aoede", description = "Default"),
    )

    val QWEN_REALTIME_VOICES: List<VoiceInfo> = listOf(
        VoiceInfo(id = "Tina", name = "Tina", description = "Default"),
        VoiceInfo(id = "Cherry", name = "Cherry"),
        VoiceInfo(id = "Mia", name = "Mia"),
        VoiceInfo(id = "Chelsie", name = "Chelsie"),
        VoiceInfo(id = "Serena", name = "Serena"),
        VoiceInfo(id = "Ethan", name = "Ethan"),
    )

    val ELEVENLABS_FALLBACK_VOICES: List<VoiceInfo> = listOf(
        VoiceInfo(id = "EXAVITQu4vr4xnSDxMaL", name = "Sarah"),
        VoiceInfo(id = "21m00Tcm4TlvDq8ikWAM", name = "Rachel"),
        VoiceInfo(id = "AZnzlk1XvdvUeBnXmlld", name = "Domi"),
        VoiceInfo(id = "ErXwobaYiN019PkySvjV", name = "Antoni"),
        VoiceInfo(id = "TxGEqnHWrfWFTfGW9XjX", name = "Josh"),
    )

    fun backendLabel(id: String): String = when (id) {
        "elevenlabs" -> "ElevenLabs"
        "gemini-live" -> "Gemini Live"
        "qwen-realtime" -> "Qwen Realtime"
        else -> id
    }
}
