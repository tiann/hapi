package app.hapi.protocol.voice

/**
 * The language instruction the web appends to the composed prompt
 * (`buildVoiceLanguageBlock` in `shared/src/voice.ts`): ElevenLabs has a
 * language field of its own; Gemini and Qwen get the block in the prompt.
 */

/** Bundled default composed prompt (fixtures + default identity/character). */
val VOICE_SYSTEM_PROMPT: String = composeVoiceAgentPrompt(VoicePromptLayerInput(identity = "", character = "", legacySystemPrompt = "", presetDeliverySnippet = ""))

/** When no language is selected: mirror the user's detected speech language. */
val VOICE_LANGUAGE_BLOCK_AUTO: String = """

# Language

Detect the language the user is speaking and respond in that same language.
Maintain it consistently throughout the session — do not drift between turns.
If the language cannot be determined, default to English."""

/** BCP-47 code → spoken language name (for explicit-language block). */
private val LANGUAGE_NAMES: Map<String, String> = mapOf(
    "en" to "English",
    "es" to "Spanish",
    "fr" to "French",
    "de" to "German",
    "ja" to "Japanese",
    "ko" to "Korean",
    "pt" to "Portuguese",
    "pt-br" to "Brazilian Portuguese",
    "it" to "Italian",
    "ar" to "Arabic",
    "ru" to "Russian",
    "hi" to "Hindi",
    "th" to "Thai",
    "vi" to "Vietnamese",
    "id" to "Indonesian",
    "nl" to "Dutch",
    "sv" to "Swedish",
    "no" to "Norwegian",
    "da" to "Danish",
    "fi" to "Finnish",
    "pl" to "Polish",
    "tr" to "Turkish",
    "bg" to "Bulgarian",
    "ro" to "Romanian",
    "cs" to "Czech",
    "el" to "Greek",
    "ms" to "Malay",
    "tl" to "Filipino",
    "uk" to "Ukrainian",
    "hu" to "Hungarian",
    "hr" to "Croatian",
    "sk" to "Slovak",
)

/**
 * Returns the language instruction block to append to the composed prompt.
 * - Explicit `zh` → Chinese block
 * - Other explicit code → "Always respond in [Language]"
 * - null/auto → "detect from user speech and maintain it"
 */
fun buildVoiceLanguageBlock(language: String?): String {
    if (language.isNullOrEmpty()) return VOICE_LANGUAGE_BLOCK_AUTO
    if (language == "zh" || language.startsWith("zh-")) return VOICE_CHINESE_LANGUAGE_BLOCK
    val name = LANGUAGE_NAMES[language] ?: language
    return """

# Language

IMPORTANT: Always respond in $name. Maintain $name consistently throughout
the session — do not drift to a different language between turns.
Use English only for proper nouns, code identifiers, and technical terms with
no $name equivalent."""
}
