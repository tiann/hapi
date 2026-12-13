package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import org.w3c.dom.Element

/**
 * P6p's seven sentences, as the four tables carry them: the header's
 * "Changing…" and its tooltip (web `session.modelChange.pending` /
 * `pendingTooltip`), a tool group's two words about the activity before it
 * (web `toolGroup.loadingOlderHistory` / `historyUnavailable`), a partly-landed
 * Archive all (web `dialog.archiveAll.failed`), and a delete prompt waiting on
 * its own archive (web `dialog.delete.waitingForArchive` /
 * `waitingForArchiveDescription`).
 *
 * Same keys in each table, the same placeholders everywhere, and every
 * translation its own words.
 */
class P6pChatStatesStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "chat_header_model_changing",
        "chat_header_model_changing_tooltip",
        "chat_group_loading_earlier",
        "chat_group_history_unavailable",
        "sessions_archive_all_failed",
        "sessions_delete_waiting_for_archive",
        "sessions_delete_waiting_for_archive_description",
    )

    private val placeholder = Regex("""%\d+\${'$'}[a-zA-Z]""")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String): Map<String, String> {
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(File(resDir, "$localeDir/strings.xml"))
        val nodes = document.getElementsByTagName("string")
        val table = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val key = element.getAttribute("name")
            check(table.put(key, element.textContent) == null) { "$key is declared twice in res/$localeDir/strings.xml" }
        }
        return table
    }

    @Test
    fun `the four tables carry every one of these sentences`() {
        val english = table("values")
        keys.forEach { key ->
            assertEquals(true, english.containsKey(key), "values/strings.xml has no $key")
            assertEquals(false, english.getValue(key).isBlank(), "values/strings.xml leaves $key blank")
        }
        for ((dir, _) in locales) {
            val localeTable = table(dir)
            keys.forEach { key ->
                assertEquals(true, localeTable.containsKey(key), "res/$dir/strings.xml has no $key")
                assertEquals(false, localeTable.getValue(key).isBlank(), "res/$dir/strings.xml leaves $key blank")
            }
        }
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
        // The batch sentence counts both halves: how many of how many.
        for ((dir, _) in locales) {
            assertEquals(
                setOf("%1\$d", "%2\$d"),
                placeholder.findAll(table(dir).getValue("sessions_archive_all_failed")).map { it.value }.toSet(),
                "res/$dir: the archive-all sentence says n and M",
            )
        }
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
}
