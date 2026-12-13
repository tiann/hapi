package app.hapi.protocol.voice

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The web's `voicePersonality.test.ts` and `voicePersonalitySession.test.ts`, read in Kotlin. */
class VoicePersonalityTest {

    private fun parse(json: String): VoicePersonalityPreferences = parseVoicePersonalityPreferences(Json.parseToJsonElement(json) as JsonObject)

    @Test
    fun `parse returns defaults for invalid input`() {
        val prefs = parseVoicePersonalityPreferences(null)
        assertEquals(VoicePersonalityPresetId.BALANCED, prefs.preset)
        assertEquals("", prefs.identity)
        assertEquals("", prefs.character)
        assertEquals(DEFAULT_VOICE_PERSONALITY, parse("{}"))
        assertEquals(DEFAULT_VOICE_PERSONALITY, parseVoicePersonalityPreferences(JsonObject(emptyMap())))
    }

    @Test
    fun `migrates legacy customPrompt into character`() {
        assertEquals("Call me G.", parse("""{"customPrompt":"Call me G."}""").character)
    }

    @Test
    fun `migrates non-monolith systemPrompt into character`() {
        val prefs = parse("""{"systemPrompt":"You are a pirate. Arr."}""")
        assertEquals("You are a pirate. Arr.", prefs.character)
        assertEquals("", prefs.legacySystemPrompt)
    }

    @Test
    fun `composed prompt always includes platform fixtures`() {
        val prefs = parse("""{"character":"You are a pirate. Arr."}""")
        val prompt = resolveComposedVoiceSystemPrompt(prefs).prompt
        assertTrue(prompt.contains("messageCodingAgent"))
        assertTrue(prompt.contains(VOICE_PLATFORM_FIXTURES.take(40)))
        assertTrue(prompt.contains("You are a pirate"))
        assertTrue(prompt.contains("Never refer to yourself as Gemini"))
        assertTrue(prompt.contains(VOICE_PROVIDER_GUARDRAILS))
    }

    @Test
    fun `resolveComposedVoiceSystemPrompt does not embed session context`() {
        val prompt = resolveComposedVoiceSystemPrompt(parse("""{"character":"Base."}""")).prompt
        assertFalse(prompt.contains("[Current Context]"))
        assertFalse(prompt.contains("Working on auth."))
    }

    @Test
    fun `getDefaultVoiceSystemPrompt matches bundled VOICE_SYSTEM_PROMPT`() {
        val prefs = parse("{}")
        assertEquals(VOICE_SYSTEM_PROMPT, getDefaultVoiceSystemPrompt())
        assertTrue(isDefaultVoicePersonality(prefs))
        assertEquals(VOICE_SYSTEM_PROMPT, buildResolvedVoiceSystemPrompt(prefs, backend = VoiceBackendKind.ELEVENLABS))
    }

    @Test
    fun `layers compose as fixtures, guardrails, identity, character`() {
        val prompt = composeVoiceAgentPrompt(VoicePromptLayerInput(" # Me ", "My character. ", "", ""))
        assertEquals("$VOICE_PLATFORM_FIXTURES\n\n$VOICE_PROVIDER_GUARDRAILS\n\n# Me\n\nMy character.", prompt)
        assertEquals(
            "$VOICE_PLATFORM_FIXTURES\n\n$VOICE_PROVIDER_GUARDRAILS\n\n$DEFAULT_VOICE_IDENTITY\n\n$DEFAULT_VOICE_CHARACTER",
            composeVoiceAgentPrompt(VoicePromptLayerInput("", "", "", "")),
        )
    }

    @Test
    fun `the preset delivery snippet joins the default character only while character is empty`() {
        val warm = composeVoiceAgentPrompt(voicePromptLayersFromPrefs(parse("""{"preset":"warm"}""")))
        assertEquals("$DEFAULT_VOICE_CHARACTER\n\n${getPresetDeliverySnippet(VoicePersonalityPresetId.WARM)}", warm.substringAfter("$DEFAULT_VOICE_IDENTITY\n\n"))
        val withCharacter = composeVoiceAgentPrompt(voicePromptLayersFromPrefs(parse("""{"preset":"warm","character":"Mine."}""")))
        assertTrue(withCharacter.endsWith("\n\nMine."))
        assertFalse(withCharacter.contains("[chuckles]"))
    }

    @Test
    fun `a legacy monolith stands in for the layers only while they are empty`() {
        val legacy = "$VOICE_SYSTEM_PROMPT\n\n# Extra\n\nBe brief."
        assertEquals(legacy, composeVoiceAgentPrompt(VoicePromptLayerInput("", "", " $legacy ", ""), "en"))
        assertEquals("$legacy$VOICE_CHINESE_LANGUAGE_BLOCK", composeVoiceAgentPrompt(VoicePromptLayerInput("", "", legacy, ""), "zh"))
        val withIdentity = composeVoiceAgentPrompt(VoicePromptLayerInput("# Me", "", legacy, ""), "zh")
        assertTrue(withIdentity.startsWith(VOICE_PLATFORM_FIXTURES))
        assertTrue(withIdentity.contains("# Me"))
        assertTrue(withIdentity.endsWith(VOICE_CHINESE_LANGUAGE_BLOCK))
    }

    @Test
    fun `language block follows the web's three shapes`() {
        assertEquals(VOICE_LANGUAGE_BLOCK_AUTO, buildVoiceLanguageBlock(null))
        assertEquals(VOICE_LANGUAGE_BLOCK_AUTO, buildVoiceLanguageBlock(""))
        assertEquals(VOICE_CHINESE_LANGUAGE_BLOCK, buildVoiceLanguageBlock("zh"))
        assertEquals(VOICE_CHINESE_LANGUAGE_BLOCK, buildVoiceLanguageBlock("zh-CN"))
        assertTrue(buildVoiceLanguageBlock("pt-br").contains("Always respond in Brazilian Portuguese."))
        assertTrue(buildVoiceLanguageBlock("en-US").contains("Always respond in en-US."))
        assertTrue(buildVoiceLanguageBlock("en").startsWith("\n\n# Language\n\nIMPORTANT: Always respond in English."))
    }

    @Test
    fun `backend decides whether an unset language gets a block`() {
        val gemini = resolveComposedVoiceSystemPrompt(DEFAULT_VOICE_PERSONALITY, backend = VoiceBackendKind.GEMINI_LIVE).prompt
        val qwen = resolveComposedVoiceSystemPrompt(DEFAULT_VOICE_PERSONALITY, backend = VoiceBackendKind.QWEN_REALTIME).prompt
        val eleven = resolveComposedVoiceSystemPrompt(DEFAULT_VOICE_PERSONALITY, backend = VoiceBackendKind.ELEVENLABS).prompt
        val none = resolveComposedVoiceSystemPrompt(DEFAULT_VOICE_PERSONALITY).prompt
        assertEquals(VOICE_SYSTEM_PROMPT + VOICE_LANGUAGE_BLOCK_AUTO, gemini)
        assertEquals(gemini, qwen)
        assertEquals(gemini, none)
        assertEquals(VOICE_SYSTEM_PROMPT, eleven)
        assertEquals(VOICE_SYSTEM_PROMPT + VOICE_CHINESE_LANGUAGE_BLOCK, resolveComposedVoiceSystemPrompt(DEFAULT_VOICE_PERSONALITY, "zh", VoiceBackendKind.ELEVENLABS).prompt)
    }

    @Test
    fun `response length instruction is appended last`() {
        val brief = resolveComposedVoiceSystemPrompt(parse("""{"responseLength":"brief"}"""), "en").prompt
        assertTrue(brief.endsWith("\n\n# Response length\n\nKeep all voice responses to 1–2 sentences. Be concise and direct."))
        assertTrue(brief.contains(buildVoiceLanguageBlock("en")))
        assertEquals("", getResponseLengthInstruction(VoiceResponseLengthOption.BALANCED))
    }

    @Test
    fun `elevenlabs wire budget truncates and reports`() {
        val prefs = parse("""{"identity":"${"é".repeat(9_000)}x"}""")
        val result = resolveComposedVoiceSystemPrompt(prefs, "en", VoiceBackendKind.ELEVENLABS)
        assertTrue(result.truncated)
        assertEquals(12_000, result.wireBytes)
        assertTrue(result.prompt.endsWith("[…truncated for voice transport…]"))
        val unlimited = resolveComposedVoiceSystemPrompt(prefs, "en", VoiceBackendKind.GEMINI_LIVE)
        assertFalse(unlimited.truncated)
        assertEquals(utf8ByteLength(unlimited.prompt), unlimited.wireBytes)
        val custom = resolveComposedVoiceSystemPrompt(prefs, maxWireBytes = 600)
        assertTrue(custom.truncated)
        assertTrue(custom.wireBytes <= 600)
    }

    @Test
    fun `resolveElevenLabsVoiceSettings uses preset sliders unless custom`() {
        val prefs = parse("""{"preset":"custom","elevenLabs":{"stability":0.42,"similarity_boost":0.8,"style":0.2,"speed":1.05,"use_speaker_boost":true}}""")
        assertEquals(0.42, resolveElevenLabsVoiceSettings(prefs).stability)
        val warm = resolveElevenLabsVoiceSettings(parse("""{"preset":"warm"}"""))
        assertEquals(getVoicePersonalityPreset(VoicePersonalityPresetId.WARM).elevenLabs, warm)
    }

    @Test
    fun `defines all preset ids`() {
        for (id in VoicePersonalityPresetId.entries) assertEquals(id, getVoicePersonalityPreset(id).id)
        assertTrue(getVoicePersonalityPreset(VoicePersonalityPresetId.CALM).elevenLabs.speed < 1.0)
        assertEquals("", getPresetDeliverySnippet(VoicePersonalityPresetId.BALANCED))
        assertEquals("", getPresetDeliverySnippet(VoicePersonalityPresetId.CUSTOM))
        assertTrue(getPresetDeliverySnippet(VoicePersonalityPresetId.CALM).startsWith("Speak slowly and deliberately."))
    }

    @Test
    fun `truncateUtf8ByteLength respects byte budget`() {
        assertEquals("hello 🎙️ world", truncateUtf8ByteLength("hello 🎙️ world", ELEVENLABS_WEBRTC_CONTEXT_MAX_BYTES))
        val huge = truncateUtf8ByteLength("a".repeat(50_000), 100)
        assertTrue(utf8ByteLength(huge) <= 100)
        assertTrue(huge.endsWith("\n\n[…truncated for voice transport…]"))
        assertEquals("", truncateUtf8ByteLength("abc", 0))
        assertEquals("", truncateUtf8ByteLength("abc", -1))
        // The budget counts bytes, not chars: 100 Chinese characters never fit in 100 bytes.
        val chinese = truncateUtf8ByteLength("中".repeat(100), 100)
        assertTrue(utf8ByteLength(chinese) <= 100)
        assertTrue(chinese.endsWith("[…truncated for voice transport…]"))
    }

    @Test
    fun `settings fixtures preview returns full platform rules by default`() {
        assertEquals(VOICE_PLATFORM_FIXTURES, getVoicePlatformFixturesPreview())
        assertTrue(getVoicePlatformFixturesPreview(40).contains("[…]"))
        assertTrue(getVoicePlatformFixturesPreview(40).length < VOICE_PLATFORM_FIXTURES.length)
    }

    @Test
    fun `clamps follow the web`() {
        assertEquals(0.0, clamp01(Double.NaN))
        assertEquals(1.0, clamp01(1.5))
        assertEquals(0.0, clamp01(-0.2))
        assertEquals(0.25, clamp01(0.25))
        assertEquals(1.0, clampSpeed(Double.NaN))
        assertEquals(1.2, clampSpeed(2.0))
        assertEquals(0.7, clampSpeed(0.1))
    }

    @Test
    fun `isDefaultVoicePersonality ignores whitespace and the sliders`() {
        assertTrue(isDefaultVoicePersonality(parse("""{"identity":"  ","character":"\u00A0"}""")))
        assertTrue(isDefaultVoicePersonality(parse("""{"identity":"\t","character":"\r\n","elevenLabs":{"stability":0.1},"gemini":{"affective_dialog":false}}""")))
        // The web's "default" is the balanced preset; a custom preset is a change even with nothing typed.
        assertFalse(isDefaultVoicePersonality(parse("""{"preset":"custom"}""")))
        assertFalse(isDefaultVoicePersonality(parse("""{"responseLength":"brief"}""")))
        assertFalse(isDefaultVoicePersonality(parse("""{"identity":"x"}""")))
    }

    @Test
    fun `proxy encoding is base64url without padding and cuts to 9000 raw bytes`() {
        assertEquals(9_000, PROXY_PROMPT_MAX_RAW_BYTES)
        val encoded = encodeVoiceSystemPromptForProxy("Hello, 世界")
        assertEquals("SGVsbG8sIOS4lueVjA", encoded)
        assertTrue(encoded.none { it == '+' || it == '/' || it == '=' })
        assertEquals("Hello, 世界", String(java.util.Base64.getUrlDecoder().decode(encoded), Charsets.UTF_8))
        assertEquals("", encodeVoiceSystemPromptForProxy(""))
        // 12 000 encoded chars = 9 000 raw bytes: the hub's own budget for the query parameter.
        val full = "a".repeat(9_000)
        assertEquals(full, truncatePromptForProxy(full))
        assertEquals(12_000, encodeVoiceSystemPromptForProxy(full).length)
        val over = truncatePromptForProxy("a".repeat(9_001))
        assertEquals(full, over)
        val aligned = truncatePromptForProxy("中".repeat(4_000))
        assertEquals("中".repeat(3_000), aligned)
        val mid = truncatePromptForProxy("a" + "中".repeat(4_499))
        assertEquals("中".repeat(2_999) + "\uFFFD", mid.substring(1))
        assertEquals(9_001, utf8ByteLength(mid))
    }

    @Test
    fun `utf8ByteLength and utf8Encode follow TextEncoder`() {
        assertEquals(0, utf8ByteLength(""))
        assertEquals(5, utf8ByteLength("hello"))
        assertEquals(2, utf8ByteLength("é"))
        assertEquals(3, utf8ByteLength("中"))
        assertEquals(7, utf8ByteLength("🎙️"))
        assertEquals(19, utf8ByteLength("hello 🎙️ world"))
        // A lone surrogate is the three-byte replacement character, never a `?` and never a paired read.
        assertEquals(3, utf8ByteLength("\uD83D"))
        assertEquals(3, utf8ByteLength("\uDE00"))
        assertEquals(7, utf8ByteLength("\uD83D\u0000\uDE00"))
        assertEquals("EF BF BD".replace(" ", "").lowercase(), hex(utf8Encode("\uD83D")))
        assertEquals("F0 9F 8E 99 EF B8 8F".replace(" ", "").lowercase(), hex(utf8Encode("🎙️")))
        assertEquals("hello 🎙️ world", String(utf8Encode("hello 🎙️ world"), Charsets.UTF_8))
    }

    @Test
    fun `parse migrates the legacy shapes and clamps sliders`() {
        val migrated = parse("""{"systemPrompt":${JsonPrimitive(VOICE_SYSTEM_PROMPT)}}""")
        assertEquals("", migrated.legacySystemPrompt)
        // A monolith behind a preamble still carries the fixtures: the web keeps it as the legacy override.
        val legacy = "Preamble.\n\n$VOICE_SYSTEM_PROMPT\n\n# Extra"
        val kept = parse("""{"systemPrompt":${JsonPrimitive(legacy)}}""")
        assertEquals(legacy, kept.legacySystemPrompt)
        // Anything that starts with the fixtures is the bundled monolith, extra sections or not.
        assertEquals("", parse("""{"systemPrompt":${JsonPrimitive("$VOICE_SYSTEM_PROMPT\n\n# Extra")}}""").legacySystemPrompt)
        val clamped = parse("""{"preset":"custom","elevenLabs":{"stability":1.5,"similarity_boost":-0.2,"style":0.25,"speed":0.1,"use_speaker_boost":true}}""")
        assertEquals(1.0, clamped.elevenLabs.stability)
        assertEquals(0.0, clamped.elevenLabs.similarityBoost)
        assertEquals(0.7, clamped.elevenLabs.speed)
        assertTrue(clamped.elevenLabs.useSpeakerBoost)
        assertFalse(parse("""{"gemini":{"affective_dialog":false}}""").geminiAffectiveDialog)
        assertFalse(parse("""{"gemini":{"affectiveDialog":false}}""").geminiAffectiveDialog)
        assertTrue(parse("""{"gemini":{"affective_dialog":"false"}}""").geminiAffectiveDialog)
        assertEquals(VOICE_IDENTITY_MAX_LENGTH, parse("""{"identity":"${"x".repeat(9_000)}"}""").identity.length)
        assertEquals(VOICE_CHARACTER_MAX_LENGTH, parse("""{"character":"${"y".repeat(17_000)}"}""").character.length)
    }

    @Test
    fun `wire budget hints and levers match the web`() {
        val noteKeys = VoiceBackendKind.entries.associateWith { getVoiceWireBudgetHint(it).wireNoteKey }
        assertEquals(
            mapOf(
                VoiceBackendKind.ELEVENLABS to "settings.voice.wireBudget.elevenlabs",
                VoiceBackendKind.GEMINI_LIVE to "settings.voice.wireBudget.gemini",
                VoiceBackendKind.QWEN_REALTIME to "settings.voice.wireBudget.qwen",
            ),
            noteKeys,
        )
        assertEquals(VOICE_SYSTEM_PROMPT_MAX_LENGTH, getVoiceWireBudgetHint(VoiceBackendKind.GEMINI_LIVE).storageMaxChars)
        val affective = VOICE_CONTROL_LEVERS.first { it.id == VoiceControlLeverId.AFFECTIVE_DIALOG }
        assertEquals(listOf(VoiceBackendKind.GEMINI_LIVE), affective.backends)
        assertTrue(leverAppliesToBackend(affective, VoiceBackendKind.GEMINI_LIVE))
        assertFalse(leverAppliesToBackend(affective, VoiceBackendKind.QWEN_REALTIME))
        assertNull(VoiceBackendKind.fromId("nope"))
        assertEquals(VoiceBackendKind.QWEN_REALTIME, VoiceBackendKind.fromId("qwen-realtime"))
    }

    private fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }
}
