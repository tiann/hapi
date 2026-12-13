package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6e_voice.xml` — the voice P6e batch's two sentences in the app's four
 * languages: the same keys in each table, each a well-formed resource, the
 * provider label as the one placeholder, and every translation its own words
 * (no locale repeats the English). These are the app's own sentences — the web
 * has neither — so a separate table keeps `strings.xml` and its Russian
 * comparison out of it.
 */
class P6eVoiceStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "settings_voice_transcription_standard_fallback",
        "settings_voice_elevenlabs_convai_unavailable",
    )

    /** The one sentence that names its provider. */
    private val placeholders = mapOf("settings_voice_transcription_standard_fallback" to "%1\$s")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6e_voice.xml"): Map<String, String> {
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(resDir, "$localeDir/$name"))
        val nodes = document.getElementsByTagName("string")
        val table = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val key = element.getAttribute("name")
            assertTrue(table.put(key, element.textContent) == null, "$key is declared twice in res/$localeDir/$name")
        }
        return table
    }

    @Test
    fun `the four tables carry the same keys and none of them in strings_xml`() {
        val english = table("values")
        assertEquals(keys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            val localeTable = table(dir)
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6e_voice.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                assertEquals(
                    placeholders[key]?.let { listOf(it) } ?: emptyList(),
                    Regex("""%\d+\${'$'}s""").findAll(sentence).map { it.value }.toList(),
                    "$key carries other placeholders in res/$dir",
                )
            }
        }
        // The main table is compared with the Russian one elsewhere: this batch stays out of it.
        val mainNames = table("values", "strings.xml").keys
        assertEquals(emptySet(), english.keys.intersect(mainNames), "a key of this batch is declared twice")
    }

    @Test
    fun `the translations are the app's own words, not the English again`() {
        val english = table("values")
        for ((dir, _) in locales.drop(1)) {
            val localeTable = table(dir)
            for (key in keys) {
                assertTrue(localeTable.getValue(key) != english.getValue(key), "$key in res/$dir repeats the English")
            }
            // "ElevenLabs" and "WebRTC" are brands: only the words around them are translated.
            assertTrue(
                localeTable.getValue("settings_voice_elevenlabs_convai_unavailable").contains("ElevenLabs"),
                "the ElevenLabs note in res/$dir lost the brand name",
            )
        }
    }
}
