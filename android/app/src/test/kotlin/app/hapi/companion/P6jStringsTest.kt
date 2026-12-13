package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * The P6j batch's two tables — `strings_p6j_voice.xml` (the Advanced page's
 * last-session notice row and its read-only fixtures fold) and
 * `strings_p6j_tasks.xml` (the clock panel's forms saying a create is out) — in
 * the app's four languages: the same keys in each table, well-formed resources,
 * and every translation its own words (no locale repeats the English).
 *
 * The web carries the voice sentences under `settings.voice.contextNotice` and
 * `settings.voice.fixtures.*`; the clock panel's line has no web counterpart
 * (the web only disables the button), so the four tables are this batch's own
 * and `strings.xml` is left alone.
 */
class P6jStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val voiceKeys = setOf(
        "settings_voice_context_notice",
        "settings_voice_fixtures_title",
        "settings_voice_fixtures_hint",
    )

    private val taskKeys = setOf("tasks_creating")

    /** No sentence here takes an argument: the notice's own words arrive as the row's value. */
    private val formatSpecifier = Regex("""%%|%(?:[1-9]\d*\${'$'})?[-#+ 0,(<]*\d*(?:\.\d+)?(?:[tT][A-Za-z]|[A-Za-z])""")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String): Map<String, String> {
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

    private fun arguments(text: String): List<String> = formatSpecifier
        .findAll(text.replace("\\${'$'}", "$"))
        .map { it.value }
        .filterNot { it == "%%" }
        .sorted()
        .toList()

    @Test
    fun `the four tables carry the same voice keys and none of them in strings_xml`() {
        val english = table("values", "strings_p6j_voice.xml")
        assertEquals(voiceKeys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            val localeTable = table(dir, "strings_p6j_voice.xml")
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6j_voice.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                assertEquals(emptyList(), arguments(sentence), "$key carries a placeholder in res/$dir")
            }
        }
        val mainNames = table("values", "strings.xml").keys
        assertEquals(emptySet(), english.keys.intersect(mainNames), "a key of this batch is declared twice")
    }

    @Test
    fun `the four tables carry the same task keys and none of them in strings_xml`() {
        val english = table("values", "strings_p6j_tasks.xml")
        assertEquals(taskKeys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            val localeTable = table(dir, "strings_p6j_tasks.xml")
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6j_tasks.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                assertEquals(emptyList(), arguments(sentence), "$key carries a placeholder in res/$dir")
            }
        }
        val mainNames = table("values", "strings.xml").keys
        assertEquals(emptySet(), english.keys.intersect(mainNames), "a key of this batch is declared twice")
    }

    @Test
    fun `the translations are the app's own words, not the English again`() {
        for (name in listOf("strings_p6j_voice.xml", "strings_p6j_tasks.xml")) {
            val english = table("values", name)
            for ((dir, _) in locales.drop(1)) {
                val localeTable = table(dir, name)
                for (key in english.keys) {
                    assertNotEquals(english.getValue(key), localeTable.getValue(key), "$key in res/$dir repeats the English")
                }
            }
        }
    }

    /** The web's own words for the three voice sentences, so the card reads in the app's voice. */
    @Test
    fun `the voice sentences are the web's`() {
        val english = table("values", "strings_p6j_voice.xml")
        assertEquals("Last voice session", english.getValue("settings_voice_context_notice"))
        assertEquals("Platform rules (read-only)", english.getValue("settings_voice_fixtures_title"))
        assertEquals(
            "Shipped with the app: tools, routing, TTS rules. Updated when you upgrade HAPI — not editable here.",
            english.getValue("settings_voice_fixtures_hint"),
        )
    }
}
