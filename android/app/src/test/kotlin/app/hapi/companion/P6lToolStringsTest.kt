package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6l_tools.xml` — the DSH tools' card titles, the read result's
 * "File content" label, and the inspector's timing labels, in the app's four
 * languages: the same keys in each table, well-formed resources, no key
 * declared twice, every translation its own words (no locale repeats the
 * English), and `Job: %1$s` keeping its argument everywhere.
 *
 * The web carries the tool titles in `knownTools.tsx` (and the semantic ones
 * under `tool.semanticTitle.*`/`tool.jobOutput.*`/…), the read label inside
 * `_results.tsx`:466, and the timing labels under `tool.startedAt` /
 * `tool.completedAt` / `tool.duration` (`ToolCard.tsx`:186-188); the four
 * tables are this batch's own, so `strings.xml` is left alone.
 */
class P6lToolStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "tool_run_code",
        "tool_workflow",
        "tool_plugin_manager",
        "tool_plugin_market",
        "tool_job_output",
        "tool_job_named",
        "tool_job_list",
        "tool_cordis_inspect_list",
        "tool_cordis_inspect_query",
        "tool_create_goal",
        "tool_get_goal",
        "tool_update_goal",
        "tool_file_content",
        "tool_started_at",
        "tool_completed_at",
        "tool_duration",
    )

    /** The only sentence here that takes an argument is `Job: %1$s`. */
    private val argumentedKeys = setOf("tool_job_named")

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
    fun `the four tables carry the same tool keys and none of them in strings_xml`() {
        val english = table("values", "strings_p6l_tools.xml")
        assertEquals(keys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            val localeTable = table(dir, "strings_p6l_tools.xml")
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6l_tools.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                val expected = if (key in argumentedKeys) listOf("%1\$s") else emptyList()
                assertEquals(expected, arguments(sentence), "$key format arguments in res/$dir")
            }
        }
        val mainNames = table("values", "strings.xml").keys
        assertEquals(emptySet(), english.keys.intersect(mainNames), "a key of this batch is declared twice")
    }

    @Test
    fun `every translation is its own words`() {
        val english = table("values", "strings_p6l_tools.xml")
        for ((dir, _) in locales.filter { it.first != "values" }) {
            val localeTable = table(dir, "strings_p6l_tools.xml")
            for ((key, sentence) in english) {
                assertNotEquals(sentence, localeTable.getValue(key), "$key repeats English in res/$dir")
            }
        }
    }
}
