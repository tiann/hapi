package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6w_restart.xml` — the sentence a batch restart says when the hub has
 * dropped the run it was watching but remembers how it ended (`410 run_expired`,
 * P6w), in the app's four languages: the same keys in every table, each a
 * well-formed resource with no placeholders, and each translation its own words.
 *
 * The web has the same sentence in all four of its locales
 * (`settings.machines.restartAll.error.runExpired`), which is where the
 * translations come from — the app's tables are its copy of that table.
 */
class P6wRestartStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf("restart_error_run_expired")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6w_restart.xml"): Map<String, String> {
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
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6w_restart.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                assertEquals(
                    emptyList(),
                    Regex("""%\d+\${'$'}s""").findAll(sentence).map { it.value }.toList(),
                    "$key carries a placeholder the sentence does not have",
                )
            }
        }
        // The rest of the restart words live in the earlier batches; a key declared in two tables is one the
        // resource merger would pick by file order.
        for (name in listOf("strings.xml", "strings_p6q_restart.xml", "strings_p6t_restart.xml")) {
            assertEquals(emptySet(), english.keys.intersect(table("values", name).keys), "$name declares this batch's key too")
        }
    }

    @Test
    fun `the translations are the app's own words, not the English again`() {
        val english = table("values")
        for ((dir, _) in locales.drop(1)) {
            val localeTable = table(dir)
            for (key in keys) {
                assertTrue(localeTable.getValue(key) != english.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }
}
