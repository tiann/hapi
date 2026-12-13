package app.hapi.protocol.voice

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * The Kotlin port against the web's own output: every case here was produced
 * by the web's modules (`bun android/scripts/voice-personality-golden.ts`
 * writes `src/test/resources/voice/personality-golden.json`), so a prompt the
 * native sessions compose is the one the web composes for the same
 * preferences, language and backend — byte for byte, through the proxy
 * encoding too.
 */
class VoicePersonalityGoldenTest {

    private val golden: JsonObject by lazy {
        val stream = checkNotNull(VoicePersonalityGoldenTest::class.java.getResourceAsStream("/voice/personality-golden.json")) {
            "voice/personality-golden.json is missing from the test resources"
        }
        stream.use { Json.parseToJsonElement(it.readBytes().decodeToString()).jsonObject }
    }

    private fun JsonObject.caseObject(key: String): JsonObject = getValue(key).jsonObject

    private fun JsonElement.string(): String = jsonPrimitive.content

    private fun JsonElement.int(): Int = jsonPrimitive.doubleOrNull!!.toInt()

    private fun JsonElement.bool(): Boolean = checkNotNull(jsonPrimitive.booleanOrNull)

    private fun JsonObject.string(key: String): String = getValue(key).string()

    private fun JsonObject.int(key: String): Int = getValue(key).int()

    private fun JsonObject.bool(key: String): Boolean = getValue(key).bool()

    private fun preferencesOf(raw: JsonElement?): VoicePersonalityPreferences =
        parseVoicePersonalityPreferences(if (raw == null || raw is JsonNull) null else raw.jsonObject)

    private fun backendOf(raw: JsonElement?): VoiceBackendKind? =
        if (raw == null || raw is JsonNull) null else VoiceBackendKind.fromId(raw.string())

    private fun languageOf(raw: JsonElement?): String? = if (raw == null || raw is JsonNull) null else raw.string()

    @Test
    fun `composed prompts are the web's, case by case`() {
        val cases = golden.getValue("cases").jsonArray
        assertTrue(cases.size >= 20, "the golden carries ${cases.size} cases")
        for (case in cases) {
            val obj = case.jsonObject
            val id = obj.string("id")
            val prefs = preferencesOf(obj["prefs"])
            val result = resolveComposedVoiceSystemPrompt(prefs, languageOf(obj["language"]), backendOf(obj["backend"]))
            val expected = obj.caseObject("expected")
            assertEquals(expected.string("prompt"), result.prompt, "$id prompt")
            assertEquals(expected.bool("truncated"), result.truncated, "$id truncated")
            assertEquals(expected.int("wireBytes"), result.wireBytes, "$id wireBytes")
            assertEquals(expected.bool("isDefault"), isDefaultVoicePersonality(prefs), "$id isDefault")
            assertEquals(
                expected.string("proxyEncoded"),
                encodeVoiceSystemPromptForProxy(truncatePromptForProxy(result.prompt)),
                "$id proxyEncoded",
            )
        }
    }

    @Test
    fun `the bundled prompt and the default prompts are the web's`() {
        assertEquals(golden.string("bundledSystemPrompt"), VOICE_SYSTEM_PROMPT)
        val defaults = golden.caseObject("defaultVoiceSystemPrompt")
        assertEquals(defaults.string("none"), getDefaultVoiceSystemPrompt())
        assertEquals(defaults.string("en"), getDefaultVoiceSystemPrompt("en"))
        assertEquals(defaults.string("zh"), getDefaultVoiceSystemPrompt("zh"))
        // The resolved prompt of a session adds the auto-detect block on the default (Gemini/Qwen) backends.
        assertEquals(VOICE_SYSTEM_PROMPT + VOICE_LANGUAGE_BLOCK_AUTO, buildResolvedVoiceSystemPrompt(DEFAULT_VOICE_PERSONALITY))
        assertEquals(defaults.string("zh"), buildResolvedVoiceSystemPrompt(DEFAULT_VOICE_PERSONALITY, language = "zh", backend = VoiceBackendKind.QWEN_REALTIME))
    }

    @Test
    fun `language blocks are the web's`() {
        val blocks = golden.caseObject("languageBlocks")
        for ((key, value) in blocks) {
            val language = if (key == "auto") null else key
            assertEquals(value.string(), buildVoiceLanguageBlock(language), "block for $key")
        }
        assertEquals(blocks.getValue("auto").string(), VOICE_LANGUAGE_BLOCK_AUTO)
    }

    @Test
    fun `the preset table is the web's`() {
        val presets = golden.caseObject("presets")
        assertEquals(presets.keys.toList(), VOICE_PERSONALITY_PRESETS.map { it.id.id })
        for (definition in VOICE_PERSONALITY_PRESETS) {
            val expected = presets.caseObject(definition.id.id)
            assertEquals(expected.string("labelKey"), definition.labelKey, "${definition.id} labelKey")
            assertEquals(expected.string("descriptionKey"), definition.descriptionKey, "${definition.id} descriptionKey")
            assertEquals(expected.string("promptAddition"), definition.promptAddition, "${definition.id} promptAddition")
        }
        val backendIds = golden.getValue("backendIds").jsonArray.map { it.string() }.toSet()
        assertEquals(backendIds, VoiceBackendKind.entries.map { it.id }.toSet())
    }

    @Test
    fun `utf8ByteLength counts as TextEncoder encodes`() {
        for ((id, value) in golden.caseObject("utf8ByteLength")) {
            val text = utf8Samples.getValue(id)
            assertEquals(value.int(), utf8ByteLength(text), "utf8ByteLength($id)")
            assertEquals(value.int(), utf8Encode(text).size, "utf8Encode($id).size")
        }
    }

    @Test
    fun `truncateUtf8ByteLength lands where the web's does`() {
        val cases = golden.getValue("truncateUtf8ByteLength").jsonArray
        for (case in cases) {
            val obj = case.jsonObject
            val id = obj.string("id")
            val text = obj.string("text")
            val maxBytes = obj.int("maxBytes")
            val expected = obj.string("expected")
            assertEquals(expected, truncateUtf8ByteLength(text, maxBytes), "$id")
            // A budget under the suffix's own size still returns the suffix — the web's behavior too.
            assertTrue(utf8ByteLength(expected) <= maxOf(maxBytes, utf8ByteLength(VOICE_TRANSPORT_TRUNCATION_SUFFIX)), "$id exceeds its budget")
        }
    }

    @Test
    fun `truncatePromptForProxy cuts at the 9000-byte proxy budget as the web's does`() {
        assertEquals(9_000, PROXY_PROMPT_MAX_RAW_BYTES)
        val cases = golden.getValue("truncatePromptForProxy").jsonArray
        for (case in cases) {
            val obj = case.jsonObject
            val id = obj.string("id")
            val text = obj.string("text")
            val expected = obj.string("expected")
            assertEquals(expected, truncatePromptForProxy(text), "$id")
            assertEquals(obj.int("expectedBytes"), utf8ByteLength(expected), "$id bytes")
            assertEquals(expected, truncatePromptForProxy(expected), "$id is idempotent")
        }
    }

    @Test
    fun `parseVoicePersonalityPreferences migrates and clamps as the web's does`() {
        val cases = golden.getValue("parse").jsonArray
        for (case in cases) {
            val obj = case.jsonObject
            val id = obj.string("id")
            val actual = preferencesOf(obj["raw"])
            val expected = obj.caseObject("expected")
            assertEquals(expected.string("preset"), actual.preset.id, "$id preset")
            assertEquals(expected.string("identity"), actual.identity, "$id identity")
            assertEquals(expected.string("character"), actual.character, "$id character")
            assertEquals(expected.string("systemPrompt"), actual.legacySystemPrompt, "$id systemPrompt")
            assertEquals(expected.string("responseLength"), actual.responseLength.id, "$id responseLength")
            val el = expected.caseObject("elevenLabs")
            assertEquals(el.string("stability").toDouble(), actual.elevenLabs.stability, "$id stability")
            assertEquals(el.string("similarity_boost").toDouble(), actual.elevenLabs.similarityBoost, "$id similarity_boost")
            assertEquals(el.string("style").toDouble(), actual.elevenLabs.style, "$id style")
            assertEquals(el.string("speed").toDouble(), actual.elevenLabs.speed, "$id speed")
            assertEquals(el.bool("use_speaker_boost"), actual.elevenLabs.useSpeakerBoost, "$id use_speaker_boost")
            assertEquals(expected.caseObject("gemini").bool("affective_dialog"), actual.geminiAffectiveDialog, "$id affective_dialog")
        }
    }

    @Test
    fun `fixtures preview is the web's`() {
        val previews = golden.caseObject("fixturesPreview")
        assertEquals(previews.string("full"), getVoicePlatformFixturesPreview())
        assertEquals(previews.string("full"), VOICE_PLATFORM_FIXTURES)
        assertEquals(previews.string("forty"), getVoicePlatformFixturesPreview(40))
        assertEquals(previews.string("zero"), getVoicePlatformFixturesPreview(0))
        assertEquals(previews.string("beyond"), getVoicePlatformFixturesPreview(1_000_000))
        assertEquals(golden.string("fixturesPrefix"), VOICE_PLATFORM_FIXTURES.take(40))
    }

    /** The texts behind `utf8ByteLength` in the golden: the samples the web's TextEncoder measured. */
    private val utf8Samples: Map<String, String> = mapOf(
        "empty" to "",
        "ascii" to "hello",
        "two-byte" to "é",
        "three-byte" to "中",
        "emoji-pair" to "🎙️",
        "lone-high-surrogate" to "\uD83D",
        "lone-low-surrogate" to "\uDE00",
        "two-lone-surrogates" to "\uD83D\u0000\uDE00",
        "mixed" to "hello 🎙️ world",
    )

}
