package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6h_a11y.xml` — what a reader is told of the wide workspace's panes
 * and of the handle between them, of a shared turn's copy/save buttons, and of
 * the share picker's tail, in the app's four languages: the same keys in each
 * table, a well-formed resource, `%1$d` as the only placeholder, and every
 * translation its own words (no locale repeats the English). Its own table, so
 * `strings.xml` and the Russian comparison of it stay out of the batch.
 */
class P6hA11yStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "wide_sidebar_resize_label",
        "wide_files_resize_label",
        "wide_pane_width_dp",
        "wide_pane_widen",
        "wide_pane_narrow",
        "chat_share_turn_copy",
        "chat_share_turn_copied",
        "chat_share_turn_save",
        "chat_share_turn_saving",
        "share_search_for_more",
    )

    /** The two rows that carry a number: the rail's width and the hidden-session count. */
    private val placeholders = setOf("wide_pane_width_dp", "share_search_for_more")

    private val formatSpecifier = Regex("""%%|%(?:[1-9]\d*\${'$'})?[-#+ 0,(<]*\d*(?:\.\d+)?(?:[tT][A-Za-z]|[A-Za-z])""")

    private val argumentSpecifier = Regex("""%\d+\${'$'}[sd]""")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6h_a11y.xml"): Map<String, String> {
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
    fun `the four tables carry the same batch keys and none of them in strings_xml`() {
        val english = table("values")
        assertEquals(keys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            val localeTable = table(dir)
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6h_a11y.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                assertEquals(
                    if (key in placeholders) listOf("%1\$d") else emptyList(),
                    argumentSpecifier.findAll(sentence).map { it.value }.toList(),
                    "$key carries other placeholders in res/$dir",
                )
                assertEquals(arguments(english.getValue(key)), arguments(sentence), "$key format arguments in res/$dir")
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
                assertNotEquals(english.getValue(key), localeTable.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }

    @Test
    fun `the pane and handle labels follow the web's wording`() {
        // Web `sessions.sidebar.resize` / `session.files.resize` / `share.searchForMore`.
        val english = table("values")
        assertEquals("Resize the session list", english.getValue("wide_sidebar_resize_label"))
        assertEquals("Resize the file panel", english.getValue("wide_files_resize_label"))
        assertEquals("%1\$d more active sessions — search to find them.", english.getValue("share_search_for_more"))
        assertEquals("Widen", english.getValue("wide_pane_widen"))
        assertEquals("Narrow", english.getValue("wide_pane_narrow"))
    }
}
