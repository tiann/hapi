package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6l_files.xml` — the composer toolbar's terminal item and the files
 * page's missing-workspace sentence, in the app's four languages. The same keys
 * in each table, a well-formed resource, no key declared twice, and every
 * translation its own words (no locale repeats the English). The item's name is
 * the Web's (`settings.chat.composerToolbar.item.terminal`, and the button
 * itself says `composer.terminal`, which the app's `chat_open_terminal` already
 * carries); the missing-workspace sentence is the app's own — the web hides the
 * entry instead of explaining it (`SessionChat.tsx:2679`).
 */
class P6lFilesStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "settings_chat_toolbar_item_terminal",
        "files_missing_workspace",
    )

    /** None of these sentences carries a placeholder. */
    private val formatSpecifier = Regex("""%%|%(?:[1-9]\d*\${'$'})?[-#+ 0,(<]*\d*(?:\.\d+)?(?:[tT][A-Za-z]|[A-Za-z])""")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6l_files.xml"): Map<String, String> {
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
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6l_files.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                assertEquals(emptyList(), formatSpecifier.findAll(sentence).map { it.value }.toList(), "$key carries a placeholder in res/$dir")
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
    fun `the missing-workspace sentence is a sentence, not a label`() {
        // Every language's sentence outruns the page title it stands under.
        val titles = table("values", "strings.xml")
        val filesTitle = titles.getValue("files_title")
        assertTrue(table("values").getValue("files_missing_workspace").length > filesTitle.length)
    }
}
