package app.hapi.protocol.voice

import kotlin.math.max
import kotlin.math.min
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull

/**
 * Voice personality / delivery controls shared by Settings and the realtime
 * sessions. Port of the web's `@hapi/protocol/voice-personality`
 * (`shared/src/voicePersonality.ts`) and of the language block the web keeps
 * in `@hapi/protocol/voice` (`shared/src/voice.ts`).
 *
 * @see docs/plans/voice-personality-config.md
 */

enum class VoicePersonalityPresetId(val id: String) {
    BALANCED("balanced"),
    WARM("warm"),
    CALM("calm"),
    DIRECT("direct"),
    CUSTOM("custom");

    companion object {
        fun fromId(raw: String?): VoicePersonalityPresetId = entries.firstOrNull { it.id == raw } ?: BALANCED
    }
}

enum class VoiceResponseLengthOption(val id: String) {
    BRIEF("brief"),
    BALANCED("balanced"),
    DETAILED("detailed");

    companion object {
        fun fromId(raw: String?): VoiceResponseLengthOption = entries.firstOrNull { it.id == raw } ?: BALANCED
    }
}

val RESPONSE_LENGTH_OPTIONS: List<VoiceResponseLengthOption> = VoiceResponseLengthOption.entries

/** The backends a voice session can run on; the ids are the hub's. */
enum class VoiceBackendKind(val id: String) {
    ELEVENLABS("elevenlabs"),
    GEMINI_LIVE("gemini-live"),
    QWEN_REALTIME("qwen-realtime");

    companion object {
        fun fromId(raw: String?): VoiceBackendKind? = entries.firstOrNull { it.id == raw }
    }
}

/** ElevenLabs ConvAI runtime TTS overrides (the web's snake_case fields, in camelCase here). */
data class ElevenLabsVoiceSettings(
    val stability: Double,
    val similarityBoost: Double,
    val style: Double,
    val speed: Double,
    val useSpeakerBoost: Boolean,
)

private val RESPONSE_LENGTH_INSTRUCTIONS: Map<VoiceResponseLengthOption, String> = mapOf(
    VoiceResponseLengthOption.BRIEF to "\n\n# Response length\n\nKeep all voice responses to 1–2 sentences. Be concise and direct.",
    VoiceResponseLengthOption.BALANCED to "",
    VoiceResponseLengthOption.DETAILED to "\n\n# Response length\n\nGive thorough responses when the topic warrants depth. Do not truncate if completeness is needed.",
)

fun getResponseLengthInstruction(length: VoiceResponseLengthOption): String =
    RESPONSE_LENGTH_INSTRUCTIONS.getValue(length)

data class VoicePersonalityPreferences(
    val preset: VoicePersonalityPresetId = VoicePersonalityPresetId.BALANCED,
    /** Who the assistant is (rebrand / overseer). Empty = bundled default identity. */
    val identity: String = "",
    /** Delivery, tone, preset overlays. Empty = default character + preset snippet. */
    val character: String = "",
    /**
     * The web's `systemPrompt`: the deprecated full monolith, kept only when it
     * still contains platform fixtures (legacy override). Editing identity or
     * character clears it there; the native editor never sets it.
     */
    val legacySystemPrompt: String = "",
    /** How long responses should be. BALANCED is the default (no extra instruction). */
    val responseLength: VoiceResponseLengthOption = VoiceResponseLengthOption.BALANCED,
    val elevenLabs: ElevenLabsVoiceSettings = DEFAULT_ELEVENLABS_VOICE_SETTINGS,
    /** The web's `gemini.affective_dialog`. */
    val geminiAffectiveDialog: Boolean = true,
)

const val VOICE_IDENTITY_MAX_LENGTH = 8_000
const val VOICE_CHARACTER_MAX_LENGTH = 16_000

/** Max stored prompt size (localStorage + Gemini WS query param budget). */
const val VOICE_SYSTEM_PROMPT_MAX_LENGTH = 48_000

/** ElevenLabs ConvAI WebRTC data channel limit per message (bytes). */
const val ELEVENLABS_WEBRTC_MAX_MESSAGE_BYTES = 65_535

/** Budget for session bootstrap in startSession dynamicVariables. */
const val ELEVENLABS_WEBRTC_CONTEXT_MAX_BYTES = 4_000

/** Budget per deferred context chunk (streamed after connect). */
const val VOICE_CONTEXT_STREAM_CHUNK_MAX_BYTES = 8_000

/** Budget for composed system prompt in agent overrides (+ tools JSON uses the rest). */
const val ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES = 12_000

/** Appended by [truncateUtf8ByteLength] where the text was cut; counted against the budget. */
const val VOICE_TRANSPORT_TRUNCATION_SUFFIX = "\n\n[…truncated for voice transport…]"

/**
 * UTF-8 as the web's `TextEncoder` writes it: a well-formed surrogate pair is
 * four bytes, a lone surrogate is the three-byte U+FFFD (never a `?` as the
 * JDK's encoder would write it) — the byte counts the web's budgets use.
 */
fun utf8Encode(text: String): ByteArray {
    val out = ByteArray(utf8ByteLength(text))
    var o = 0
    var i = 0
    while (i < text.length) {
        val c = text[i]
        val cp: Int = if (c.isHighSurrogate() && i + 1 < text.length && text[i + 1].isLowSurrogate()) {
            i++
            0x10000 + ((c.code - 0xD800) shl 10) + (text[i].code - 0xDC00)
        } else if (c.isSurrogate()) {
            0xFFFD
        } else {
            c.code
        }
        i++
        when {
            cp < 0x80 -> {
                out[o++] = cp.toByte()
            }
            cp < 0x800 -> {
                out[o++] = (0xC0 or (cp shr 6)).toByte()
                out[o++] = (0x80 or (cp and 0x3F)).toByte()
            }
            cp < 0x10000 -> {
                out[o++] = (0xE0 or (cp shr 12)).toByte()
                out[o++] = (0x80 or ((cp shr 6) and 0x3F)).toByte()
                out[o++] = (0x80 or (cp and 0x3F)).toByte()
            }
            else -> {
                out[o++] = (0xF0 or (cp shr 18)).toByte()
                out[o++] = (0x80 or ((cp shr 12) and 0x3F)).toByte()
                out[o++] = (0x80 or ((cp shr 6) and 0x3F)).toByte()
                out[o++] = (0x80 or (cp and 0x3F)).toByte()
            }
        }
    }
    return out
}

/** The web's `utf8ByteLength` (`TextEncoder().encode(text).length`). */
fun utf8ByteLength(text: String): Int {
    var bytes = 0
    var i = 0
    while (i < text.length) {
        val c = text[i]
        bytes += when {
            c.isHighSurrogate() && i + 1 < text.length && text[i + 1].isLowSurrogate() -> {
                i++
                4
            }
            c.isSurrogate() -> 3
            c.code < 0x80 -> 1
            c.code < 0x800 -> 2
            else -> 3
        }
        i++
    }
    return bytes
}

/** Trim UTF-8 text to a byte budget (for WebRTC / query-param limits). */
fun truncateUtf8ByteLength(text: String, maxBytes: Int): String {
    if (maxBytes <= 0) return ""
    if (utf8ByteLength(text) <= maxBytes) return text

    val suffixBytes = utf8ByteLength(VOICE_TRANSPORT_TRUNCATION_SUFFIX)
    val budget = max(0, maxBytes - suffixBytes)

    // The web's binary search over UTF-16 code units (JS `String.length`), the same unit Kotlin's `length` counts.
    var lo = 0
    var hi = text.length
    while (lo < hi) {
        val mid = (lo + hi + 1) / 2
        if (utf8ByteLength(text.substring(0, mid)) <= budget) lo = mid else hi = mid - 1
    }
    return text.substring(0, lo) + VOICE_TRANSPORT_TRUNCATION_SUFFIX
}

val DEFAULT_ELEVENLABS_VOICE_SETTINGS = ElevenLabsVoiceSettings(
    stability = 0.5,
    similarityBoost = 0.75,
    style = 0.1,
    speed = 1.0,
    useSpeakerBoost = false,
)

val DEFAULT_VOICE_PERSONALITY = VoicePersonalityPreferences()

fun voicePromptLayersFromPrefs(prefs: VoicePersonalityPreferences): VoicePromptLayerInput = VoicePromptLayerInput(
    identity = prefs.identity,
    character = prefs.character,
    legacySystemPrompt = prefs.legacySystemPrompt,
    presetDeliverySnippet = getPresetDeliverySnippet(prefs.preset),
)

/** Bundled composed prompt for the session language (editable copy baseline in Settings). */
fun getDefaultVoiceSystemPrompt(language: String? = null): String =
    composeVoiceAgentPrompt(voicePromptLayersFromPrefs(DEFAULT_VOICE_PERSONALITY)) +
        (language?.let(::buildVoiceLanguageBlock) ?: "")

data class VoicePromptComposeResult(
    val prompt: String,
    val truncated: Boolean,
    val wireBytes: Int,
)

/**
 * Effective composed system prompt for a voice session (all backends). Session
 * context is never embedded here. ElevenLabs has its own language field, so it
 * gets the block only for an explicit language; Gemini/Qwen always do
 * (null → the auto-detect block).
 */
fun resolveComposedVoiceSystemPrompt(
    prefs: VoicePersonalityPreferences,
    language: String? = null,
    backend: VoiceBackendKind? = null,
    maxWireBytes: Int? = null,
): VoicePromptComposeResult {
    val isElevenLabs = backend == VoiceBackendKind.ELEVENLABS
    var prompt = composeVoiceAgentPrompt(voicePromptLayersFromPrefs(prefs)) +
        (if (isElevenLabs) language?.let(::buildVoiceLanguageBlock).orEmpty() else buildVoiceLanguageBlock(language))
    prompt += getResponseLengthInstruction(prefs.responseLength)

    val maxBytes = maxWireBytes ?: if (isElevenLabs) ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES else null

    var truncated = false
    if (maxBytes != null && utf8ByteLength(prompt) > maxBytes) {
        prompt = truncateUtf8ByteLength(prompt, maxBytes)
        truncated = true
    }

    return VoicePromptComposeResult(prompt = prompt, truncated = truncated, wireBytes = utf8ByteLength(prompt))
}

fun isDefaultVoicePersonality(prefs: VoicePersonalityPreferences): Boolean =
    prefs.preset == VoicePersonalityPresetId.BALANCED &&
        jsTrim(prefs.identity).isEmpty() &&
        jsTrim(prefs.character).isEmpty() &&
        jsTrim(prefs.legacySystemPrompt).isEmpty() &&
        prefs.responseLength == VoiceResponseLengthOption.BALANCED

data class VoicePersonalityPresetDefinition(
    val id: VoicePersonalityPresetId,
    val labelKey: String,
    val descriptionKey: String,
    val promptAddition: String,
    val elevenLabs: ElevenLabsVoiceSettings,
)

val VOICE_PERSONALITY_PRESETS: List<VoicePersonalityPresetDefinition> = listOf(
    VoicePersonalityPresetDefinition(
        id = VoicePersonalityPresetId.BALANCED,
        labelKey = "settings.voice.character.preset.balanced",
        descriptionKey = "settings.voice.character.preset.balancedHint",
        promptAddition = """""",
        elevenLabs = ElevenLabsVoiceSettings(
            stability = 0.5,
            similarityBoost = 0.75,
            style = 0.1,
            speed = 1.0,
            useSpeakerBoost = false,
        ),
    ),
    VoicePersonalityPresetDefinition(
        id = VoicePersonalityPresetId.WARM,
        labelKey = "settings.voice.character.preset.warm",
        descriptionKey = "settings.voice.character.preset.warmHint",
        promptAddition = """Speak with natural warmth and personality. Use audio cues where they fit:
[chuckles] or [laughs] when something is genuinely funny,
[excited] when sharing something interesting,
[sighs] for wistful or empathetic moments,
[warm tone] as your default register.
One or two tags per response maximum — never performed, always earned.
Speak at a relaxed pace. Pause before considered answers.""",
        elevenLabs = ElevenLabsVoiceSettings(
            stability = 0.35,
            similarityBoost = 0.75,
            style = 0.3,
            speed = 0.97,
            useSpeakerBoost = true,
        ),
    ),
    VoicePersonalityPresetDefinition(
        id = VoicePersonalityPresetId.CALM,
        labelKey = "settings.voice.character.preset.calm",
        descriptionKey = "settings.voice.character.preset.calmHint",
        promptAddition = """Speak slowly and deliberately. [pauses] before important points.
Use [sighs] and [hesitates] naturally. Never rush.
Keep energy low and steady.""",
        elevenLabs = ElevenLabsVoiceSettings(
            stability = 0.75,
            similarityBoost = 0.75,
            style = 0.0,
            speed = 0.93,
            useSpeakerBoost = false,
        ),
    ),
    VoicePersonalityPresetDefinition(
        id = VoicePersonalityPresetId.DIRECT,
        labelKey = "settings.voice.character.preset.direct",
        descriptionKey = "settings.voice.character.preset.directHint",
        promptAddition = """Be concise. Skip pleasantries unless asked. No filler phrases.
Short answers. Confirm before elaborating.""",
        elevenLabs = ElevenLabsVoiceSettings(
            stability = 0.65,
            similarityBoost = 0.75,
            style = 0.05,
            speed = 1.08,
            useSpeakerBoost = false,
        ),
    ),
    VoicePersonalityPresetDefinition(
        id = VoicePersonalityPresetId.CUSTOM,
        labelKey = "settings.voice.character.preset.custom",
        descriptionKey = "settings.voice.character.preset.customHint",
        promptAddition = """""",
        elevenLabs = ElevenLabsVoiceSettings(
            stability = 0.5,
            similarityBoost = 0.75,
            style = 0.1,
            speed = 1.0,
            useSpeakerBoost = false,
        ),
    ),
)

fun getVoicePersonalityPreset(id: VoicePersonalityPresetId): VoicePersonalityPresetDefinition =
    VOICE_PERSONALITY_PRESETS.firstOrNull { it.id == id } ?: VOICE_PERSONALITY_PRESETS.first()

fun clamp01(value: Double): Double = if (value.isNaN()) 0.0 else min(1.0, max(0.0, value))

fun clampSpeed(value: Double): Double = if (value.isNaN()) 1.0 else min(1.2, max(0.7, value))

private fun isBundledMonolith(systemPrompt: String): Boolean {
    val trimmed = jsTrim(systemPrompt)
    if (trimmed.isEmpty()) return false
    return trimmed == VOICE_SYSTEM_PROMPT || trimmed.startsWith("# CRITICAL RULE")
}

/** The web's JS `Number()` as far as the stored sliders go: a boolean is 0/1, a non-number NaN. */
private fun JsonPrimitive?.jsNumberOrNull(default: Double): Double {
    val primitive = this ?: return default
    if (primitive is JsonNull) return default
    primitive.booleanOrNull?.let { return if (it) 1.0 else 0.0 }
    return primitive.doubleOrNull ?: Double.NaN
}

/**
 * The web's `parseVoicePersonalityPreferences` over the stored JSON object:
 * unknown values fall back to the defaults, a legacy `customPrompt` or a
 * note-shaped `systemPrompt` migrates into `character`, a bundled monolith is
 * dropped, sliders are clamped, and the lengths are capped.
 */
fun parseVoicePersonalityPreferences(raw: JsonObject?): VoicePersonalityPreferences {
    if (raw == null) return DEFAULT_VOICE_PERSONALITY
    val preset = VoicePersonalityPresetId.fromId(raw.stringOrNull("preset"))

    val el = raw["elevenLabs"] as? JsonObject ?: JsonObject(emptyMap())
    val gemini = raw["gemini"] as? JsonObject ?: JsonObject(emptyMap())

    var identity = raw.stringOrNull("identity")
    var character = raw.stringOrNull("character")
    var systemPrompt = raw.stringOrNull("systemPrompt")

    val legacyNotes = raw.stringOrNull("customPrompt")?.let(::jsTrim).orEmpty()
    if (legacyNotes.isNotEmpty() && jsTrim(character).isEmpty()) character = legacyNotes

    if (jsTrim(identity).isEmpty() && jsTrim(character).isEmpty() && jsTrim(systemPrompt).isNotEmpty()) {
        if (isBundledMonolith(systemPrompt)) {
            systemPrompt = ""
        } else if (systemPrompt.contains("# CRITICAL RULE")) {
            // Legacy full override — keep in legacySystemPrompt for composeVoiceAgentPrompt
        } else {
            character = systemPrompt
            systemPrompt = ""
        }
    }

    val responseLength = VoiceResponseLengthOption.fromId(raw.stringOrNull("responseLength"))

    return VoicePersonalityPreferences(
        preset = preset,
        identity = identity.take(VOICE_IDENTITY_MAX_LENGTH),
        character = character.take(VOICE_CHARACTER_MAX_LENGTH),
        legacySystemPrompt = systemPrompt.take(VOICE_SYSTEM_PROMPT_MAX_LENGTH),
        responseLength = responseLength,
        elevenLabs = ElevenLabsVoiceSettings(
            stability = clamp01((el["stability"] as? JsonPrimitive).jsNumberOrNull(DEFAULT_ELEVENLABS_VOICE_SETTINGS.stability)),
            similarityBoost = clamp01(
                ((el["similarity_boost"] ?: el["similarityBoost"]) as? JsonPrimitive)
                    .jsNumberOrNull(DEFAULT_ELEVENLABS_VOICE_SETTINGS.similarityBoost),
            ),
            style = clamp01((el["style"] as? JsonPrimitive).jsNumberOrNull(DEFAULT_ELEVENLABS_VOICE_SETTINGS.style)),
            speed = clampSpeed((el["speed"] as? JsonPrimitive).jsNumberOrNull(DEFAULT_ELEVENLABS_VOICE_SETTINGS.speed)),
            useSpeakerBoost =
                ((el["use_speaker_boost"] ?: el["useSpeakerBoost"]) as? JsonPrimitive).jsBooleanOrNull(DEFAULT_ELEVENLABS_VOICE_SETTINGS.useSpeakerBoost),
        ),
        geminiAffectiveDialog = ((gemini["affective_dialog"] ?: gemini["affectiveDialog"]) as? JsonPrimitive).jsBooleanOrNull(true),
    )
}

/**
 * JS `x !== false` over the stored value: a missing value is the default; a
 * boolean is itself; a string is its truthiness, so `"false"` counts as true
 * (the web's `affective_dialog !== false` reads the string that way too).
 */
private fun JsonPrimitive?.jsBooleanOrNull(default: Boolean): Boolean {
    val primitive = this ?: return default
    if (primitive is JsonNull) return default
    if (!primitive.isString) primitive.booleanOrNull?.let { return it }
    val d = primitive.doubleOrNull
    if (d != null) return d != 0.0 && !d.isNaN()
    return primitive.content.isNotEmpty()
}

private fun JsonObject.stringOrNull(key: String): String = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: ""

/** Optional delivery snippet from the selected preset (merged into character layer when character empty). */
fun getPresetDeliverySnippet(presetId: VoicePersonalityPresetId): String =
    jsTrim(getVoicePersonalityPreset(presetId).promptAddition)

/** Effective ElevenLabs sliders — custom preset uses stored values; others use preset defaults unless preset is custom. */
fun resolveElevenLabsVoiceSettings(prefs: VoicePersonalityPreferences): ElevenLabsVoiceSettings =
    if (prefs.preset == VoicePersonalityPresetId.CUSTOM) prefs.elevenLabs else getVoicePersonalityPreset(prefs.preset).elevenLabs

enum class VoiceControlLeverId(val id: String) {
    CHARACTER_PRESET("character_preset"),
    VOICE_IDENTITY("voice_identity"),
    VOICE_CHARACTER("voice_character"),
    VOICE_FIXTURES("voice_fixtures"),
    SPEAKING_RATE("speaking_rate"),
    EXPRESSIVENESS("expressiveness"),
    STABILITY("stability"),
    SIMILARITY_BOOST("similarity_boost"),
    SPEAKER_BOOST("speaker_boost"),
    AFFECTIVE_DIALOG("affective_dialog"),
}

data class VoiceControlLever(val id: VoiceControlLeverId, val backends: List<VoiceBackendKind>)

/** Levers exposed in Settings → Advanced voice (common vs backend-specific). */
val VOICE_CONTROL_LEVERS: List<VoiceControlLever> = listOf(
    VoiceControlLever(VoiceControlLeverId.CHARACTER_PRESET, VoiceBackendKind.entries),
    VoiceControlLever(VoiceControlLeverId.VOICE_IDENTITY, VoiceBackendKind.entries),
    VoiceControlLever(VoiceControlLeverId.VOICE_CHARACTER, VoiceBackendKind.entries),
    VoiceControlLever(VoiceControlLeverId.VOICE_FIXTURES, VoiceBackendKind.entries),
    VoiceControlLever(VoiceControlLeverId.SPEAKING_RATE, VoiceBackendKind.entries),
    VoiceControlLever(VoiceControlLeverId.EXPRESSIVENESS, VoiceBackendKind.entries),
    VoiceControlLever(VoiceControlLeverId.STABILITY, listOf(VoiceBackendKind.ELEVENLABS)),
    VoiceControlLever(VoiceControlLeverId.SIMILARITY_BOOST, listOf(VoiceBackendKind.ELEVENLABS)),
    VoiceControlLever(VoiceControlLeverId.SPEAKER_BOOST, listOf(VoiceBackendKind.ELEVENLABS)),
    VoiceControlLever(VoiceControlLeverId.AFFECTIVE_DIALOG, listOf(VoiceBackendKind.GEMINI_LIVE)),
)

fun leverAppliesToBackend(lever: VoiceControlLever, backend: VoiceBackendKind): Boolean = backend in lever.backends

data class VoiceWireBudgetHint(val storageMaxChars: Int, val wireNoteKey: String)

fun getVoiceWireBudgetHint(backend: VoiceBackendKind): VoiceWireBudgetHint = VoiceWireBudgetHint(
    storageMaxChars = VOICE_SYSTEM_PROMPT_MAX_LENGTH,
    wireNoteKey = when (backend) {
        VoiceBackendKind.ELEVENLABS -> "settings.voice.wireBudget.elevenlabs"
        VoiceBackendKind.GEMINI_LIVE -> "settings.voice.wireBudget.gemini"
        VoiceBackendKind.QWEN_REALTIME -> "settings.voice.wireBudget.qwen"
    },
)
