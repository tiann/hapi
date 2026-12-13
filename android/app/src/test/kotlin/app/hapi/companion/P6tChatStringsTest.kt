package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6t_chat.xml` — P6t's two sentences in the app's four languages:
 * the row a folded Codex diff leaves in its card, and the label the full-screen
 * diagram opens under.
 *
 * A table of its own (as p6s's chat words are), so the four locales stay in
 * step here without touching `strings.xml`, which `RussianLocaleResourcesTest`
 * compares key for key.
 */
class P6tChatStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "chat_tool_diff_folded",
        "mermaid_open_fullscreen",
    )

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6t_chat.xml"): Map<String, String> {
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(File(resDir, "$localeDir/$name"))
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
    fun `the four tables carry the same two keys`() {
        val english = table("values")
        assertEquals(keys, english.keys, "the table names other keys than p6t")
        for ((dir, _) in locales.drop(1)) {
            assertEquals(english.keys, table(dir).keys, "res/$dir/strings_p6t_chat.xml names other keys than values")
        }
    }

    @Test
    fun `no p6t key is also declared in another table`() {
        for ((dir, _) in locales) {
            assertTrue(
                table(dir, name = "strings.xml").keys.intersect(keys).isEmpty(),
                "res/$dir/strings.xml also declares a p6t key",
            )
            for (other in listOf("strings_p6s_chat.xml", "strings_p6r_chat.xml", "strings_p6q_chat.xml")) {
                assertTrue(
                    table(dir, name = other).keys.intersect(keys).isEmpty(),
                    "res/$dir/$other also declares a p6t key",
                )
            }
        }
    }

    @Test
    fun `every translation is its own words`() {
        val english = table("values")
        for ((key, sentence) in english) {
            assertTrue(sentence.isNotBlank(), "values/$key is blank")
            for ((dir, language) in locales.drop(1)) {
                val translated = table(dir).getValue(key)
                assertTrue(translated.isNotBlank(), "$language $key is blank")
                assertNotEquals(sentence, translated, "$language $key repeats English")
            }
        }
    }
}
