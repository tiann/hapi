package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6r_share.xml` — the shared card's preview actions in the app's
 * four languages: the preview's own description, the code copy, and the
 * wrap/no-wrap pair the preview toggles.
 *
 * A table of its own (as p6h's share words are), so the four locales stay in
 * step here without touching `strings.xml`, which `RussianLocaleResourcesTest`
 * compares key for key.
 */
class P6rShareStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "chat_share_turn_preview",
        "chat_share_turn_copy_code",
        "chat_share_turn_wrap_off",
        "chat_share_turn_wrap_on",
    )

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6r_share.xml"): Map<String, String> {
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
    fun `the four tables carry the same four keys`() {
        val english = table("values")
        assertEquals(keys, english.keys, "the table names other keys than p6r")
        for ((dir, _) in locales.drop(1)) {
            assertEquals(english.keys, table(dir).keys, "res/$dir/strings_p6r_share.xml names other keys than values")
        }
    }

    @Test
    fun `no p6r key is also declared in another share table`() {
        for ((dir, _) in locales) {
            assertTrue(
                table(dir, name = "strings.xml").keys.intersect(keys).isEmpty(),
                "res/$dir/strings.xml also declares a p6r key",
            )
            assertTrue(
                table(dir, name = "strings_p6h_a11y.xml").keys.intersect(keys).isEmpty(),
                "res/$dir/strings_p6h_a11y.xml also declares a p6r key",
            )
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
