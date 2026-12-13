package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p5_voice.xml` — the voice P5 batch's sentences in the app's four
 * languages: the same keys in each table, each a well-formed resource, and
 * every sentence is the web's own words
 * (`web/src/lib/locales/<locale>.ts`) under a key that names the one thing
 * that file must not repeat: `strings.xml` (RussianLocaleResourcesTest
 * compares that one table with the Russian one).
 */
class P5VoiceStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The app's keys beside the web's. */
    private val shared = mapOf(
        "settings_voice_advanced_hint" to "settings.voice.advanced.hint",
        "settings_voice_customized_badge" to "settings.voice.advanced.customizedBadge",
        "settings_voice_identity_layer_hint" to "settings.voice.identity.hint",
        "settings_voice_identity_reset" to "settings.voice.identity.reset",
        "settings_voice_identity_default" to "settings.voice.identity.default",
        "settings_voice_identity_customized" to "settings.voice.identity.customized",
        "settings_voice_character_layer_hint" to "settings.voice.character.promptHint",
        "settings_voice_character_reset" to "settings.voice.character.reset",
        "settings_voice_character_append_preset" to "settings.voice.character.appendPreset",
        "settings_voice_layers_reset_all" to "settings.voice.layers.resetAll",
        "settings_voice_layers_composed_note" to "settings.voice.layers.composedNote",
        "settings_voice_preset_sliders_hint" to "settings.voice.character.presetSlidersHint",
        "settings_voice_preset_balanced_hint" to "settings.voice.character.preset.balancedHint",
        "settings_voice_preset_warm_hint" to "settings.voice.character.preset.warmHint",
        "settings_voice_preset_calm_hint" to "settings.voice.character.preset.calmHint",
        "settings_voice_preset_direct_hint" to "settings.voice.character.preset.directHint",
        "settings_voice_preset_custom_hint" to "settings.voice.character.preset.customHint",
        "settings_voice_tuning_gemini" to "settings.voice.tuning.gemini",
        "settings_voice_tuning_affective_dialog" to "settings.voice.tuning.affectiveDialog",
        "settings_voice_tuning_affective_dialog_hint" to "settings.voice.tuning.affectiveDialogHint",
        "settings_voice_tuning_qwen_hint" to "settings.voice.tuning.qwenHint",
        "settings_voice_tuning_select_backend" to "settings.voice.tuning.selectBackend",
    )

    /** Sentences of the app's own: none — this batch is the web's persona and sounds controls word for word. */
    private val own = emptyList<String>()

    /** Their placeholders: this batch's sentences have none. */
    private val placeholders = emptyMap<String, String>()

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private val repoRoot: File? by lazy {
        var dir: File? = resDir
        repeat(6) {
            dir = dir?.parentFile
            if (dir != null && File(dir, "web/src/lib/locales/en.ts").isFile) return@lazy dir
        }
        null
    }

    /** The table as parsed resources: a malformed file, a doubled key or a bare ampersand is red here. */
    private fun androidTable(localeDir: String): Map<String, String> {
        val file = File(resDir, "$localeDir/strings_p5_voice.xml")
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = document.getElementsByTagName("string")
        val table = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val name = element.getAttribute("name")
            assertTrue(table.put(name, element.textContent) == null, "$name is declared twice in res/$localeDir/strings_p5_voice.xml")
        }
        return table
    }

    private fun webSentences(locale: String): Map<String, String> {
        val text = File(repoRoot, "web/src/lib/locales/$locale.ts").readText()
        return Regex("""'([\w.-]+)':\s*(['"])((?:\\.|(?!\2).)*)\2[,\n]""")
            .findAll(text)
            // As TypeScript reads its own literal: `\\u2014` and the rest are the characters they name.
            .associate { match ->
                match.groupValues[1] to match.groupValues[3]
                    .replace(Regex("""\\u([0-9a-fA-F]{4})""")) { escape -> escape.groupValues[1].toInt(16).toChar().toString() }
                    .replace("\\'", "'").replace("\\\"", "\"")
            }
    }

    /** A sentence without its placeholders: the web's `{name}`, the app's `%N${'$'}s`. */
    private fun wordsOf(sentence: String): String = sentence.replace(Regex("""\{\w+}|%\d+\${'$'}s"""), "")

    @Test
    fun `the four tables carry the same keys, none blank, and none of them in strings_xml`() {
        val english = androidTable("values")
        assertTrue(english.keys.containsAll(shared.keys + own), "a key of this batch is missing from values")
        for ((dir, _) in locales) {
            val table = androidTable(dir)
            assertEquals(english.keys, table.keys, "res/$dir/strings_p5_voice.xml names other keys than values")
            for ((key, sentence) in table) assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
        }
        // The shared table is compared key by key with the Russian one: this batch stays out of it.
        val mainTable = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(resDir, "values/strings.xml"))
        val mainNames = (0 until mainTable.getElementsByTagName("string").length).map { (mainTable.getElementsByTagName("string").item(it) as Element).getAttribute("name") }.toSet()
        assertEquals(emptySet(), english.keys.intersect(mainNames), "a key of this batch is declared twice")
    }

    @Test
    fun `the sentences both apps have are the web's words`() {
        val root = repoRoot ?: return // checked out without the web app: nothing to compare with
        for ((dir, locale) in locales) {
            val android = androidTable(dir)
            val web = webSentences(locale)
            for ((key, webKey) in shared) {
                // The web falls back to English where a locale lacks a key: nothing of its own to hold the app to.
                val webValue = web[webKey] ?: continue
                assertEquals(wordsOf(webValue), wordsOf(android.getValue(key)), "$key against $webKey in $locale")
            }
        }
        assertTrue(root.isDirectory)
    }

    @Test
    fun `the translated sentences are the web's own, not the English again`() {
        val english = androidTable("values")
        // The web translates every sentence of this batch except the brand line: so does the app.
        for ((dir, _) in locales.drop(1)) {
            val table = androidTable(dir)
            for (key in shared.keys - "settings_voice_tuning_gemini") {
                assertTrue(table.getValue(key) != english.getValue(key), "$key in res/$dir repeats the English")
            }
            assertEquals("Gemini Live", table.getValue("settings_voice_tuning_gemini"))
        }
        // No placeholders in this batch: the sentences are plain words, so none can drift in translation.
        for ((dir, _) in locales) {
            for ((key, sentence) in androidTable(dir)) assertTrue('%' !in sentence, "$key carries a placeholder in res/$dir")
        }
    }
}
