package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6j_chat.xml` — the message list's attachment size line, the
 * details popup's sentences (the web writes those in English; the app says
 * them in its four languages) and the branch-source banner, which is the web
 * `SessionChat.tsx` block's own words (`branch.source` / `branch.filesNotice`
 * / `branch.uncertain`). The same keys in each table, a well-formed resource,
 * no key declared twice, the same placeholders everywhere, and every
 * translation its own words.
 *
 * The one exception is `chat_metadata_tokens_per_second`: `tok/s` is the
 * unit symbol every language shows, so it is expected to repeat.
 */
class P6jChatStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "chat_branch_source",
        "chat_branch_source_open",
        "chat_branch_source_session",
        "chat_branch_source_message",
        "chat_branch_source_count",
        "chat_branch_files_notice",
        "chat_branch_uncertain",
        "chat_metadata_tokens_per_second",
        "chat_metadata_round",
        "chat_metadata_duration",
        "chat_metadata_model",
        "chat_metadata_models",
        "chat_metadata_model_tier_suffix",
        "chat_metadata_tier",
        "chat_metadata_message_tokens",
        "chat_metadata_turn",
        "chat_metadata_turns",
        "chat_metadata_round_tokens",
        "chat_metadata_cached_input",
        "chat_metadata_cost",
        "chat_metadata_agy_tokens",
        "chat_metadata_agy_tokens_breakdown",
        "chat_metadata_agy_input",
        "chat_metadata_agy_output",
        "chat_metadata_agy_thinking",
    )

    /**
     * Not words: the unit symbol (`tok/s`) and the bare parenthesised tier
     * frame are the same in every language.
     */
    private val unitSymbols = setOf("chat_metadata_tokens_per_second", "chat_metadata_model_tier_suffix")

    private val placeholder = Regex("""%\d+\${'$'}[a-zA-Z]""")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6j_chat.xml"): Map<String, String> {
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
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6j_chat.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
            }
        }
        // The main table is compared with the Russian one elsewhere: this batch stays out of it.
        val mainNames = table("values", "strings.xml").keys
        assertEquals(emptySet(), english.keys.intersect(mainNames), "a key of this batch is declared twice")
    }

    @Test
    fun `a translation keeps the placeholders of the English sentence`() {
        val english = table("values")
        for ((dir, _) in locales) {
            val localeTable = table(dir)
            for (key in keys) {
                assertEquals(
                    english.getValue(key).let { sentence -> placeholder.findAll(sentence).map { it.value }.toSet() },
                    localeTable.getValue(key).let { sentence -> placeholder.findAll(sentence).map { it.value }.toSet() },
                    "res/$dir: $key does not name the same placeholders as values",
                )
            }
        }
    }

    @Test
    fun `the translations are the app's own words, not the English again`() {
        val english = table("values")
        for ((dir, _) in locales.drop(1)) {
            val localeTable = table(dir)
            for (key in keys - unitSymbols) {
                assertNotEquals(english.getValue(key), localeTable.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }

    @Test
    fun `the round line carries its three facts and the agy breakdown its three counters`() {
        for ((dir, _) in locales) {
            val localeTable = table(dir)
            // Round: duration · turns · tok/s — three placeholders.
            assertEquals(
                setOf("%1\$s", "%2\$s", "%3\$s"),
                placeholder.findAll(localeTable.getValue("chat_metadata_round_tokens")).map { it.value }.toSet(),
                "res/$dir: the round token line says total, input and output",
            )
            assertEquals(
                setOf("%1\$s", "%2\$s"),
                placeholder.findAll(localeTable.getValue("chat_metadata_agy_tokens_breakdown")).map { it.value }.toSet(),
                "res/$dir: agy's breakdown rides beside its total",
            )
            // The cached-input share keeps its literal percent sign for `String.format`.
            assertTrue(
                localeTable.getValue("chat_metadata_cached_input").contains("%%"),
                "res/$dir: the cached-input line must escape its percent sign",
            )
        }
    }
}
