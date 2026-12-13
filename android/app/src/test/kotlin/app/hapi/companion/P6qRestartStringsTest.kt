package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6q_restart.xml` — restarting one session, and the words the batch
 * dialog was missing, in the app's four languages: the question and its answer,
 * the seven gates p6p had no sentence for (`restart_too_soon`, `run_cancelled`,
 * `run_timed_out`, `busy`, `no_machine`, `end_in_flight`, `session_not_found`),
 * the ten codes a row fails with, the refusals the endpoints answer by `code` or
 * by status, and "keep watching".
 *
 * The batch table (`strings_p6p_restart.xml`, the web's 45) is left exactly as
 * it was: its own test pins it, and a page that added keys there would be a page
 * whose two halves disagree about what the batch says.
 */
class P6qRestartStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        // One session: the menu row, the question, and the answer's words.
        "restart_one_menu",
        "restart_one_title",
        "restart_one_description",
        "restart_one_confirm",
        "restart_one_confirming",
        "restart_one_busy",
        // The seven gates the batch had no words for.
        "restart_all_skip_restart_too_soon",
        "restart_all_skip_run_cancelled",
        "restart_all_skip_run_timed_out",
        "restart_all_skip_busy",
        "restart_all_skip_no_machine",
        "restart_all_skip_end_in_flight",
        "restart_all_skip_session_not_found",
        // The ten codes a failed row can carry.
        "restart_all_failed_restart_too_soon",
        "restart_all_failed_restart_disabled",
        "restart_all_failed_restart_in_flight_failed",
        "restart_all_failed_restart_failed",
        "restart_all_failed_mark_not_written",
        "restart_all_failed_process_end_refused",
        "restart_all_failed_socket_left",
        "restart_all_failed_process_not_ended",
        "restart_all_failed_session_not_resumed",
        "restart_all_failed_invalid_permission_mode",
        // What a refused ask says, by code and then by status.
        "restart_error_namespace_forbidden",
        "restart_error_restart_disabled",
        "restart_error_run_in_progress",
        "restart_error_run_not_found",
        "restart_error_run_not_running",
        "restart_error_body_too_large",
        "restart_error_invalid_permission_mode",
        "restart_error_restart_too_soon",
        "restart_error_session_not_found",
        "restart_error_unauthorized",
        "restart_error_bad_request",
        "restart_error_server",
        "restart_error_watch",
        "restart_error_cancel",
        "restart_all_keep_watching",
    )

    private val formatSpecifier = Regex("""%%|%(?:[1-9]\d*\${'$'})?[-#+ 0,(<]*\d*(?:\.\d+)?(?:[tT][A-Za-z]|[A-Za-z])""")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6q_restart.xml"): Map<String, String> {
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
    fun `the four tables carry the same 38 keys`() {
        val english = table("values")
        assertEquals(38, english.size, "6 for one session + 7 skips + 10 failures + 14 refusals + keep watching")
        assertEquals(keys, english.keys, "the table names other keys than p6q")
        for ((dir, language) in locales.drop(1)) {
            assertEquals(english.keys, table(dir).keys, "res/$dir/strings_p6q_restart.xml names other keys than values")
        }
    }

    @Test
    fun `no p6q key is also declared in the main table or in the batch table`() {
        for ((dir, _) in locales) {
            assertTrue(
                table(dir, name = "strings.xml").keys.intersect(keys).isEmpty(),
                "res/$dir/strings.xml also declares a p6q key",
            )
            // The batch's own 45 stay the batch's: p6p's test pins that table's size, and two tables that both declare a
            // skip would be two answers to one question.
            assertTrue(
                table(dir, name = "strings_p6p_restart.xml").keys.intersect(keys).isEmpty(),
                "res/$dir/strings_p6p_restart.xml also declares a p6q key",
            )
        }
    }

    @Test
    fun `every translation is its own words and keeps the format arguments`() {
        val english = table("values")
        for ((key, sentence) in english) {
            assertTrue(sentence.isNotBlank(), "values/$key is blank")
            val args = formatSpecifier.findAll(sentence).map { it.value }.toList()
            for ((dir, language) in locales.drop(1)) {
                val translated = table(dir).getValue(key)
                assertTrue(translated.isNotBlank(), "$language $key is blank")
                assertEquals(
                    args,
                    formatSpecifier.findAll(translated).map { it.value }.toList(),
                    "$language $key format arguments",
                )
                // A sentence of arguments and punctuation only ("%1$d/%2$d") is the same in every language.
                if (formatSpecifier.replace(sentence, "").any(Char::isLetter)) {
                    assertNotEquals(sentence, translated, "$language $key repeats English")
                }
            }
        }
    }

    @Test
    fun `the one sentence that names a session carries it in every language`() {
        for ((dir, language) in locales) {
            val sentence = table(dir).getValue("restart_one_description")
            assertEquals(
                listOf("%1\$s"),
                formatSpecifier.findAll(sentence).map { it.value }.toList(),
                "$language session-name sentence",
            )
        }
    }

    @Test
    fun `the seven gates and the ten failures are all names of their own`() {
        // One key per code, no code twice: the words are looked up by the hub's code, and a typo is a code with no words.
        val skipCodes = listOf(
            "restart_too_soon",
            "run_cancelled",
            "run_timed_out",
            "busy",
            "no_machine",
            "end_in_flight",
            "session_not_found",
        )
        val failureCodes = listOf(
            "restart_too_soon",
            "restart_disabled",
            "restart_in_flight_failed",
            "restart_failed",
            "mark_not_written",
            "process_end_refused",
            "socket_left",
            "process_not_ended",
            "session_not_resumed",
            "invalid_permission_mode",
        )
        for ((dir, language) in locales) {
            val table = table(dir)
            for (code in skipCodes) {
                assertTrue("restart_all_skip_$code" in table, "$language has no skip words for $code")
            }
            for (code in failureCodes) {
                assertTrue("restart_all_failed_$code" in table, "$language has no failure words for $code")
            }
        }
    }
}
