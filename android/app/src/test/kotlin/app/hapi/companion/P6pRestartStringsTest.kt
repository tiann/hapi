package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6p_restart.xml` — "restart all sessions" on the Machines page, in
 * the app's four languages: the header's count and button, the confirm with its
 * `includeBusy` tick, the run's progress and its six statuses, the twenty
 * reasons the hub's plan leaves a session alone, and the errors — 45 sentences,
 * the web's own (`web/src/lib/locales/en.ts`, `settings.machines.restartAll.*`).
 *
 * The one sentence the web has no key for is the app's: `403` means the account
 * is not the hub's owner, and the web says the hub's English sentence there. It
 * is carried by the main table (`machines_restart_owner_only`), beside the
 * other Machines strings.
 */
class P6pRestartStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "restart_all_button",
        "restart_all_machine_button",
        "restart_all_online_count",
        "restart_all_title",
        "restart_all_description",
        "restart_all_interrupt_busy",
        "restart_all_confirm",
        "restart_all_confirming",
        "restart_all_progress_title",
        "restart_all_starting",
        "restart_all_progress",
        "restart_all_progress_count",
        "restart_all_status_queued",
        "restart_all_status_ending",
        "restart_all_status_resuming",
        "restart_all_status_restarted",
        "restart_all_status_skipped",
        "restart_all_status_failed",
        "restart_all_skip_other",
        "restart_all_skip_not_running",
        "restart_all_skip_not_dsh",
        "restart_all_skip_not_runner_started",
        "restart_all_skip_machine_offline",
        "restart_all_skip_busy_turn",
        "restart_all_skip_session_job_running",
        "restart_all_skip_archived",
        "restart_all_skip_stop_in_flight",
        "restart_all_skip_runner_not_on_installed_build",
        "restart_all_skip_permission_needed",
        "restart_all_skip_pty",
        "restart_all_skip_shared_process",
        "restart_all_skip_no_resume_target",
        "restart_all_skip_agent_request_pending",
        "restart_all_skip_derived_tool_work",
        "restart_all_skip_history_action_in_flight",
        "restart_all_skip_archived_fork_pending",
        "restart_all_skip_opencode_rewind_pending",
        "restart_all_skip_runner_build_changed",
        "restart_all_skip_over_cap",
        "restart_all_skip_not_idle",
        "restart_all_cancel",
        "restart_all_cancelling",
        "restart_all_cancelled_note",
        "restart_all_retry_failed",
        "restart_all_error",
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

    private fun table(localeDir: String, name: String = "strings_p6p_restart.xml"): Map<String, String> {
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
    fun `the four tables carry the same 45 keys`() {
        val english = table("values")
        assertEquals(45, english.size, "the batch table is the web's 45 restart sentences")
        assertEquals(keys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            assertEquals(english.keys, table(dir).keys, "res/$dir/strings_p6p_restart.xml names other keys than values")
        }
    }

    @Test
    fun `no batch key is also declared in strings_xml`() {
        for ((dir, _) in locales) {
            val main = table(dir, name = "strings.xml")
            val clash = main.keys.intersect(keys)
            assertTrue(clash.isEmpty(), "res/$dir/strings.xml also declares $clash")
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
                assertEquals(args, formatSpecifier.findAll(translated).map { it.value }.toList(), "$language $key format arguments")
                // A sentence of arguments and punctuation only ("%1$d/%2$d") is the same in every language.
                if (formatSpecifier.replace(sentence, "").any(Char::isLetter)) {
                    assertNotEquals(sentence, translated, "$language $key repeats English")
                }
            }
        }
    }

    @Test
    fun `the one sentence that names a machine carries it in every language`() {
        for ((dir, language) in locales) {
            val sentence = table(dir).getValue("restart_all_skip_permission_needed")
            assertEquals(listOf("%1\$s"), formatSpecifier.findAll(sentence).map { it.value }.toList(), "$language permission sentence")
        }
    }

    @Test
    fun `the owner-only sentence is in every main table, and is not the English one`() {
        val english = table("values", name = "strings.xml").getValue("machines_restart_owner_only")
        assertTrue(english.isNotBlank())
        assertTrue(formatSpecifier.findAll(english).none(), "the owner-only sentence takes no argument")
        for ((dir, language) in locales.drop(1)) {
            val translated = table(dir, name = "strings.xml").getValue("machines_restart_owner_only")
            assertTrue(translated.isNotBlank(), "$language owner-only sentence is blank")
            assertNotEquals(english, translated, "$language repeats the English owner-only sentence")
        }
    }
}
