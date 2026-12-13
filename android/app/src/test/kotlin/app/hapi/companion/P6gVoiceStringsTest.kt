package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6g_voice.xml` — the Advanced voice page's read-only prompt card in
 * the app's four languages: the same keys in each table, a well-formed
 * resource, `%1$d` as the only placeholder, and every translation its own
 * words (no locale repeats the English). The card reports what the web's
 * `VoiceDiagnosticsControls` reports; the sentences are the app's own, so a
 * separate table keeps `strings.xml` and its Russian comparison out of it.
 *
 * The batch also repaired five Russian leftovers of the web-sourced table —
 * `new_session_type_worktree`, the two file-viewer fold labels, the share
 * footer and the per-path search empty state — which are checked here against
 * the English they used to repeat.
 */
class P6gVoiceStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "settings_voice_diagnostics_title",
        "settings_voice_diagnostics_hint",
        "settings_voice_diagnostics_provider",
        "settings_voice_diagnostics_none",
        "settings_voice_diagnostics_language",
        "settings_voice_diagnostics_budget",
        "settings_voice_diagnostics_budget_wire",
        "settings_voice_diagnostics_budget_storage",
        "settings_voice_diagnostics_composed",
        "settings_voice_diagnostics_composed_bytes",
        "settings_voice_diagnostics_trimming",
        "settings_voice_diagnostics_trimmed",
        "settings_voice_diagnostics_intact",
    )

    /** The three rows that carry a number. */
    private val placeholders = setOf(
        "settings_voice_diagnostics_budget_wire",
        "settings_voice_diagnostics_budget_storage",
        "settings_voice_diagnostics_composed_bytes",
    )

    /** The five English leftovers of `values-ru/strings.xml` this batch translated. */
    private val repairedRussian = listOf(
        "new_session_type_worktree",
        "files_viewer_expand_error",
        "files_viewer_collapse_error",
        "chat_share_turn_footer",
        "files_search_no_match_path",
    )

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

    private fun table(localeDir: String, name: String = "strings_p6g_voice.xml"): Map<String, String> {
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
    fun `the four tables carry the same diagnostics keys and none of them in strings_xml`() {
        val english = table("values")
        assertEquals(keys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            val localeTable = table(dir)
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6g_voice.xml names other keys than values")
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
    fun `the five Russian leftovers are translated and keep their format arguments`() {
        val english = table("values", "strings.xml")
        val russian = table("values-ru", "strings.xml")
        for (key in repairedRussian) {
            val source = english.getValue(key)
            val text = russian.getValue(key)
            assertTrue(text.isNotBlank(), "$key is blank in res/values-ru")
            assertNotEquals(source, text, "$key still reads English in res/values-ru")
            assertEquals(arguments(source), arguments(text), "$key format arguments in res/values-ru")
        }
    }
}
