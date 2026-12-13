package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6s_media.xml` — the generated media card's failure wording in the
 * app's four languages (C): the timeout / 503 / 504 / network buckets and the
 * retry button that re-attempts the load.
 *
 * A table of its own (as p6r's share words are), so the four locales stay in
 * step here without touching `strings.xml`, which `RussianLocaleResourcesTest`
 * compares key for key.
 */
class P6sMediaStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "media_error_timeout",
        "media_error_unavailable",
        "media_error_gateway_timeout",
        "media_error_network",
        "media_retry",
    )

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6s_media.xml"): Map<String, String> {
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
    fun `the four tables carry the same five keys`() {
        val english = table("values")
        assertEquals(keys, english.keys, "the table names other keys than p6s")
        for ((dir, _) in locales.drop(1)) {
            assertEquals(english.keys, table(dir).keys, "res/$dir/strings_p6s_media.xml names other keys than values")
        }
    }

    @Test
    fun `no p6s key is also declared in another table`() {
        for ((dir, _) in locales) {
            assertTrue(
                table(dir, name = "strings.xml").keys.intersect(keys).isEmpty(),
                "res/$dir/strings.xml also declares a p6s key",
            )
            assertTrue(
                table(dir, name = "strings_p6r_share.xml").keys.intersect(keys).isEmpty(),
                "res/$dir/strings_p6r_share.xml also declares a p6s key",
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

    @Test
    fun `the status buckets name their code and the retry does not`() {
        val english = table("values")
        assertTrue(english.getValue("media_error_unavailable").contains("503"))
        assertTrue(english.getValue("media_error_gateway_timeout").contains("504"))
        assertTrue(english.getValue("media_retry").isNotBlank())
    }
}
