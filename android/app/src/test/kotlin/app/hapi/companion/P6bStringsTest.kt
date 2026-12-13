package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * The P6b batch's sentences in the app's four languages: the hub's switches on
 * the General page (batch 53), the agents block below them (batch 54), the
 * composer status line's two connection words, the file viewer's diff tab, the
 * pairing page's language switch, and the five push channel names — the last
 * two are what the language rebuild (P6b) actually reads.
 *
 * The sentences the web also has are its own words
 * (`web/src/lib/locales/<locale>.ts`); a locale that left a web key in English
 * has nothing of its own to hold the app to, and is skipped there.
 */
class P6bStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The app's keys beside the web's. */
    private val shared = mapOf(
        "settings_github_pr_awareness" to "settings.general.githubPrAwareness",
        "settings_github_pr_awareness_desc" to "settings.general.githubPrAwareness.desc",
        "settings_github_pr_awareness_env_pinned" to "settings.general.githubPrAwareness.envPinned",
        "settings_peer_tools_description" to "settings.general.peerTools.description",
        "settings_section_developer_mode" to "settings.general.developerMode.title",
        "settings_developer_mode_description" to "settings.general.developerMode.description",
        "settings_telemetry" to "settings.general.developerMode.telemetry",
        "settings_telemetry_desc" to "settings.general.developerMode.telemetry.desc",
        "settings_telemetry_env_pinned" to "settings.general.developerMode.envPinned",
        "settings_titles_description" to "settings.general.sessionTitles.description",
        "settings_section_agents" to "settings.general.agents.title",
        "settings_agents_description" to "settings.general.agents.description",
        "settings_spawn_agent" to "settings.general.peerSpawn.agent",
        "settings_spawn_permission_mode" to "settings.general.peerSpawn.permissionMode",
        "settings_spawn_model" to "settings.general.peerSpawn.model",
        "settings_spawn_model_desc" to "settings.general.peerSpawn.model.desc",
        "chat_status_online" to "misc.online",
        "chat_status_offline" to "misc.offline",
        "files_viewer_diff" to "diff.title",
    )

    /** Android-only copy: the language switch's label and the five channel names/descriptions. */
    private val androidOnly = listOf(
        "settings_language",
        "channel_permission_requests",
        "channel_permission_requests_desc",
        "channel_input_requests",
        "channel_input_requests_desc",
        "channel_model_errors",
        "channel_model_errors_desc",
        "channel_ready",
        "channel_ready_desc",
        "channel_other",
        "channel_other_desc",
    )

    /** The Display page's removed "Active sessions only" switch — no table may keep its copy. */
    private val removed = listOf("settings_display_active_only", "settings_display_active_only_description")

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

    /** The table as parsed resources: a malformed file, a doubled key or a bare ampersand is red here. */
    private fun androidTable(localeDir: String): Map<String, String> {
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(resDir, "$localeDir/strings.xml"))
        val nodes = document.getElementsByTagName("string")
        val table = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val name = element.getAttribute("name")
            assertTrue(table.put(name, element.textContent) == null, "$name is declared twice in res/$localeDir/strings.xml")
        }
        return table
    }

    private fun webSentences(locale: String): Map<String, String> {
        val root = repoRoot ?: return emptyMap()
        val text = File(root, "web/src/lib/locales/$locale.ts").readText()
        return Regex("""'([\w.-]+)':\s*(['"])((?:\\.|(?!\2).)*)\2[,\n]""")
            .findAll(text)
            // As TypeScript reads its own literal: `\\u2014` and the rest are the characters they name.
            .associate { match ->
                match.groupValues[1] to match.groupValues[3]
                    .replace(Regex("""\\u([0-9a-fA-F]{4})""")) { escape -> escape.groupValues[1].toInt(16).toChar().toString() }
                    .replace("\\'", "'").replace("\\\"", "\"")
            }
    }

    /** A sentence without its placeholders: the web's `{name}`, the app's `%N${'$'}s`. */
    private fun wordsOf(sentence: String): String = sentence.replace(Regex("""\{\w+}|%\d+\${'$'}s"""), "")

    @Test
    fun `the four tables carry this batch's keys and none of them is blank`() {
        val english = androidTable("values")
        for (key in shared.keys + androidOnly) {
            assertNotNull(english[key], "$key is missing from values")
        }
        for ((dir, _) in locales) {
            val table = androidTable(dir)
            for (key in shared.keys + androidOnly) {
                assertTrue(table.getValue(key).isNotBlank(), "$key is blank in res/$dir")
            }
            for (key in removed) {
                assertTrue(key !in table, "$key is still declared in res/$dir")
            }
        }
        // The language switch reuses the Settings label instead of adding a fifth
        // spelling of "Language" (the four web locales already have it).
        assertTrue(androidTable("values").getValue("settings_language").isNotBlank())
    }

    @Test
    fun `the sentences both apps have are the web's words`() {
        if (repoRoot == null) return // checked out without the web app: nothing to compare with
        val webEnglish = webSentences("en")
        for ((dir, locale) in locales) {
            val android = androidTable(dir)
            val web = webSentences(locale)
            for ((key, webKey) in shared) {
                // The web falls back to English where a locale lacks a key: nothing of its own to hold the app to.
                val webValue = web[webKey] ?: continue
                if (webValue == webEnglish[webKey]) continue
                assertEquals(wordsOf(webValue), wordsOf(android.getValue(key)), "$key against $webKey in $locale")
            }
        }
    }

    @Test
    fun `the status line's connection words are translated in every non-English locale`() {
        // The web's own zh-CN left these two in English, so the table comparison
        // above cannot hold the app to anything here: assert the words directly.
        assertEquals("online", androidTable("values").getValue("chat_status_online"))
        assertEquals("offline", androidTable("values").getValue("chat_status_offline"))
        for ((dir, _) in locales.drop(1)) {
            assertNotEquals("online", androidTable(dir).getValue("chat_status_online"), "chat_status_online in res/$dir")
            assertNotEquals("offline", androidTable(dir).getValue("chat_status_offline"), "chat_status_offline in res/$dir")
        }
    }

    @Test
    fun `every non-English locale translates the batch rather than repeating the English`() {
        val english = androidTable("values")
        val webEnglish = webSentences("en")
        for ((dir, locale) in locales.drop(1)) {
            val table = androidTable(dir)
            val web = webSentences(locale)
            for (key in shared.keys + androidOnly) {
                // Where the web itself kept the English (ja "Agent", zh "online"), the app matches it.
                val webKey = shared[key]
                if (webKey != null && web[webKey] != null && web[webKey] == webEnglish[webKey]) continue
                assertNotEquals(english.getValue(key), table.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }
}
