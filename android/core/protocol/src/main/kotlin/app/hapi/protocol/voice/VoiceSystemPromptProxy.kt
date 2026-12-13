package app.hapi.protocol.voice

import java.util.Base64

/**
 * What the native sessions hand the hub proxy, ported from the web's
 * `voicePersonalitySession.ts` (`web/src/lib`): the composed prompt rides in
 * the `?systemPrompt=` query parameter, base64url of its UTF-8 bytes without
 * padding, cut to the proxy's query-param budget first so a long prompt is
 * trimmed rather than dropped by the hub (`decodeVoiceSystemPromptParam`).
 */

/** Base64url for Gemini/Qwen hub proxy (?systemPrompt=). */
fun encodeVoiceSystemPromptForProxy(prompt: String): String =
    Base64.getUrlEncoder().withoutPadding().encodeToString(utf8Encode(prompt))

// base64url: 3 raw bytes → 4 encoded chars, so 12 000 encoded chars ≈ 9 000 raw bytes.
const val PROXY_PROMPT_MAX_RAW_BYTES: Int = 12_000 * 3 / 4

/**
 * Truncate a string so that its UTF-8 byte length does not exceed the proxy
 * query-param cap. Cuts on a byte boundary; a character straddling the cut
 * decodes to U+FFFD, as the web's `TextDecoder` does.
 */
fun truncatePromptForProxy(prompt: String): String {
    val bytes = utf8Encode(prompt)
    if (bytes.size <= PROXY_PROMPT_MAX_RAW_BYTES) return prompt
    return String(bytes, 0, PROXY_PROMPT_MAX_RAW_BYTES, Charsets.UTF_8)
}

/** The composed prompt a session sends (`buildResolvedVoiceSystemPrompt`); the web's default backend is Gemini Live. */
fun buildResolvedVoiceSystemPrompt(
    prefs: VoicePersonalityPreferences,
    language: String? = null,
    backend: VoiceBackendKind = VoiceBackendKind.GEMINI_LIVE,
): String = resolveComposedVoiceSystemPrompt(prefs, language, backend).prompt
