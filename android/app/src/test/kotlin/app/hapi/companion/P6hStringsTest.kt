package app.hapi.companion

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * The P6h sentences in the app's four languages (the four
 * `res/values…/strings.xml` tables), pinned to the web's own where the web has
 * them (`web/src/lib/locales/<locale>.ts`): the machine-health detail the
 * filter menu draws, the search's include/exclude words and its exclusion
 * empty state, the scratchlist lens's loading/failure lines, the smooth
 * animation switch, and the model catalog's agent statuses and flavor names.
 * A key missing from one language, or a sentence that drifted from the web's,
 * is red here.
 */
class P6hStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The app's keys beside the web's, for the sentences both have. */
    private val shared = mapOf(
        // The machine-health detail (web `MachineHealthIndicator`'s tooltip body).
        "sessions_machine_health_load" to "machine.health.tooltip.loadShort",
        "sessions_machine_health_uptime" to "machine.health.uptimeCompact",
        "sessions_machine_health_status_healthy" to "machine.health.status.healthy",
        "sessions_machine_health_status_elevated" to "machine.health.status.elevated",
        "sessions_machine_health_status_high" to "machine.health.status.high",
        "sessions_machine_health_status_unknown" to "machine.health.status.unknown",
        // The search's include/exclude control.
        "sessions_search_scope_default" to "sessions.search.scope.default",
        "sessions_search_scope_exclude" to "sessions.search.scope.exclude",
        "sessions_search_scope_toggle" to "sessions.search.scope.toggle",
        // The scratchlist lens's read.
        "sessions_filter_loading_scratchlist" to "sessions.filter.loading",
        "sessions_filter_error_scratchlist" to "sessions.filter.error",
        "sessions_filter_retry" to "sessions.filter.retry",
        // The smooth list animations switch.
        "settings_display_smooth_indicators" to "settings.display.smoothIndicators",
        "settings_display_smooth_indicators_description" to "settings.display.smoothIndicators.desc",
        // The model catalog's machines: flavor names, then what each does with an agent.
        "settings_models_flavor_claude" to "settings.models.flavor.claude",
        "settings_models_flavor_dsh" to "settings.models.flavor.dsh",
        "settings_models_agent_status_managed" to "modelCatalog.machine.agentStatus.managed",
        "settings_models_agent_status_routes" to "modelCatalog.machine.agentStatus.routes",
        "settings_models_agent_status_legacy" to "modelCatalog.machine.agentStatus.legacy",
        "settings_models_agent_status_unconfigured" to "modelCatalog.machine.agentStatus.unconfigured",
        "settings_models_agent_status_unsupported" to "modelCatalog.machine.agentStatus.unsupported",
        "settings_models_agent_status_old_runner" to "modelCatalog.machine.agentStatus.old-runner",
        "settings_models_agent_status_not_collected" to "modelCatalog.machine.agentStatus.not-collected",
    )

    /**
     * Sentences the app writes in its own shape: the disk line names both sizes
     * and the `df` Use%, and the exclusion empty state says what was excluded.
     * Their words are the app's own, but every language must have them, and no
     * language may fall back to the English.
     */
    private val own = listOf(
        "sessions_machine_health_disk",
        "sessions_filter_loading_scratchlist",
        "sessions_search_no_results_exclude",
    )

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private val repoRoot: File? by lazy {
        var dir: File? = resDir
        repeat(6) {
            dir = dir?.parentFile
            if (dir != null && File(dir, "web/src/lib/locales/en.ts").isFile) return@lazy dir
        }
        null
    }

    private fun androidSentences(localeDir: String): Map<String, String> {
        val text = File(resDir, "$localeDir/strings.xml").readText()
        return Regex("""<string name="([^"]+)">(.*?)</string>""", setOf(RegexOption.DOT_MATCHES_ALL))
            .findAll(text)
            .associate { it.groupValues[1] to it.groupValues[2].replace("\\'", "'").replace("\\\"", "\"") }
    }

    /** A sentence without its placeholders: the web's `{name}`, the app's `%N$s` / `%N$d`. */
    private fun wordsOf(sentence: String): String =
        sentence.replace(Regex("""\{\w+}|%\d+\${'$'}[sd]"""), "").trim()

    private fun webSentences(locale: String): Map<String, String> {
        val text = File(repoRoot, "web/src/lib/locales/$locale.ts").readText()
        return Regex("""'([\w.-]+)':\s*(['"])((?:\\.|(?!\2).)*)\2[,\n]""")
            .findAll(text)
            .associate { it.groupValues[1] to it.groupValues[3].replace("\\'", "'").replace("\\\"", "\"") }
    }

    @Test
    fun `every new sentence is in all four languages`() {
        for ((dir, _) in locales) {
            val table = androidSentences(dir)
            for (key in shared.keys + own) {
                assertTrue(!table[key].isNullOrBlank(), "$key is missing or blank in res/$dir")
            }
        }
    }

    @Test
    fun `the sentences both apps have are the web's words`() {
        val root = repoRoot ?: return // checked out without the web app: nothing to compare with
        for ((dir, locale) in locales) {
            val android = androidSentences(dir)
            val web = webSentences(locale)
            for ((key, webKey) in shared) {
                // The web falls back to English where a locale lacks a key: nothing of its own to hold the app to.
                val webValue = web[webKey] ?: continue
                val androidValue = android[key] ?: continue
                assertEquals(wordsOf(webValue), wordsOf(androidValue), "$key against $webKey in $locale")
            }
        }
        assertTrue(root.isDirectory)
    }

    @Test
    fun `the app's own sentences are translated, not the English again`() {
        val english = androidSentences("values")
        for (dir in locales.map { it.first }.drop(1)) {
            val table = androidSentences(dir)
            for (key in own) {
                assertNotEquals(english.getValue(key), table.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }

    @Test
    fun `the exclusion empty state is not the default mode's wording`() {
        for ((dir, _) in locales) {
            val table = androidSentences(dir)
            assertNotEquals(
                table.getValue("sessions_search_no_results"),
                table.getValue("sessions_search_no_results_exclude"),
                "$dir says the same thing for both search modes",
            )
        }
    }
}