package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6h_chat.xml` — the chat's settings sheet and composer line in the
 * app's four languages: the two numbered modes (codex collaboration, copilot
 * agent), the pending requests the line lists, and the context readout behind
 * its meter. The same keys in each table, a well-formed resource, the same
 * format arguments as the English, and every translation its own words (no
 * locale repeats the English). The sentences are the web's
 * (`misc.collaborationMode`, `misc.copilotAgentMode`, `misc.moreQuestions`,
 * `misc.contextCache` / `contextUsed` / `contextUsedTokens` /
 * `contextRemaining`), in the app's own casing, so a separate table keeps
 * `strings.xml` and its Russian comparison out of it.
 */
class P6hChatStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "chat_config_collaboration_mode",
        "chat_config_copilot_agent_mode",
        "chat_status_more_questions",
        "chat_context_cache",
        "chat_context_used",
        "chat_context_used_tokens",
        "chat_context_remaining",
    )

    /** The one row with a count, and the three that carry two arguments. */
    private val argumentSpecifiers = mapOf(
        "chat_status_more_questions" to listOf("%1\$d"),
        "chat_context_cache" to listOf("%1\$s"),
        "chat_context_used" to listOf("%1\$s", "%2\$d"),
        "chat_context_used_tokens" to listOf("%1\$s"),
        "chat_context_remaining" to listOf("%1\$s", "%2\$d"),
        "chat_config_collaboration_mode" to emptyList(),
        "chat_config_copilot_agent_mode" to emptyList(),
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

    private fun table(localeDir: String, name: String = "strings_p6h_chat.xml"): Map<String, String> {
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
    fun `the four tables carry the same keys and none of them in strings_xml`() {
        val english = table("values")
        assertEquals(keys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            val localeTable = table(dir)
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6h_chat.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                assertEquals(
                    argumentSpecifiers.getValue(key),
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
    fun `the pending-row words the list reuses are already in every language`() {
        // The rows lead with the two words the line already says of a lone request.
        for ((dir, _) in locales) {
            val main = table(dir, "strings.xml")
            for (key in listOf("chat_status_awaiting_answer", "chat_status_approval_required")) {
                assertTrue(main[key]?.isNotBlank() == true, "$key is missing from res/$dir/strings.xml")
            }
        }
    }
}
