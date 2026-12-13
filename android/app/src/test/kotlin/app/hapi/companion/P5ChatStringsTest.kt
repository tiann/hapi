package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p5_chat.xml` — the conversation's P5 sentences in the app's four
 * languages: the same keys in each table, each a well-formed resource, and
 * each sentence the web's own words (`web/src/lib/locales/<locale>.ts`)
 * where the web has it under a key.
 */
class P5ChatStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The app's keys beside the web's. */
    private val shared = mapOf(
        "runner_skew_restart_needs_newer_binary" to "runner.skew.banner.restartNeedsNewerBinary",
        "runner_skew_restart_needs_supervisor" to "runner.skew.banner.restartNeedsSupervisor",
        "chat_link_open_description" to "dialog.uri.description",
        "chat_link_always_allow" to "dialog.uri.alwaysAllow",
        "model_error_banner_title" to "session.modelError.banner.title",
        "model_error_banner_subtitle_transient" to "session.modelError.banner.subtitle.transient",
        "model_error_banner_subtitle_non_transient" to "session.modelError.banner.subtitle.nonTransient",
        "model_error_banner_claimed_done" to "session.modelError.banner.claimedDone",
        "model_error_banner_mid_execution" to "session.modelError.banner.midExecution",
        "model_error_banner_recovered_title" to "session.modelError.banner.recoveredTitle",
        "model_error_banner_recovered_body" to "session.modelError.banner.recoveredBody",
        "model_error_banner_bridge_failed_title" to "session.modelError.banner.bridgeFailedTitle",
        "model_error_banner_bridge_failed_body" to "session.modelError.banner.bridgeFailedBody",
        "model_error_banner_bridge_retry" to "session.modelError.banner.bridgeRetry",
        "model_error_banner_bridging" to "session.modelError.banner.bridging",
        "model_error_banner_bridge_failed" to "session.modelError.banner.bridgeFailed",
        "model_error_banner_view_raw" to "session.modelError.banner.viewRaw",
        "chat_config_show_more_models" to "composer.modelPicker.showMore",
        "tool_goal_empty" to "tool.goal.empty",
        "tool_goal_tokens" to "tool.goal.tokens",
        "tool_goal_budget" to "tool.goal.budget",
        "tool_goal_unlimited" to "tool.goal.unlimited",
        "tool_goal_budget_used" to "tool.goal.budgetUsed",
        "tool_goal_thread" to "tool.goal.thread",
        "tool_goal_created" to "tool.goal.created",
        "tool_goal_updated" to "tool.goal.updated",
        "tool_goal_raw" to "tool.goal.raw",
        "tool_goal_requested" to "tool.goal.requested",
        "tool_goal_requested_status" to "tool.goal.requestedStatus",
        "session_status_goal_budget_limited_camel" to "session.status.goal.budgetLimited",
        "session_status_goal_usage_limited_camel" to "session.status.goal.usageLimited",
    )

    /** Sentences of the app's own, under no web key: in all four, and translated. */
    private val own = listOf("chat_session_not_found_returning")

    /** Their placeholders: one positional each, as Android writes the web's `{name}`. */
    private val placeholders = mapOf(
        "chat_link_always_allow" to "%1\\\$s",
        "model_error_banner_title" to "%1\\\$s",
        "model_error_banner_recovered_title" to "%1\\\$s",
        "model_error_banner_bridge_failed_title" to "%1\\\$s",
        "tool_goal_tokens" to "%1\\\$s",
        "tool_goal_budget" to "%1\\\$s",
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

    /** The table as parsed resources: a malformed file, a doubled key or a bare ampersand is red here. */
    private fun androidTable(localeDir: String): Map<String, String> {
        val file = File(resDir, "$localeDir/strings_p5_chat.xml")
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = document.getElementsByTagName("string")
        val table = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val name = element.getAttribute("name")
            assertTrue(table.put(name, element.textContent) == null, "$name is declared twice in res/$localeDir/strings_p5_chat.xml")
        }
        return table
    }

    private fun webSentences(locale: String): Map<String, String> {
        val text = File(repoRoot, "web/src/lib/locales/$locale.ts").readText()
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
    fun `the four tables carry the same keys, none blank`() {
        val english = androidTable("values")
        assertTrue(english.keys.containsAll(shared.keys + own), "a key of this batch is missing from values")
        for ((dir, _) in locales) {
            val table = androidTable(dir)
            assertEquals(english.keys, table.keys, "res/$dir/strings_p5_chat.xml names other keys than values")
            for ((key, sentence) in table) assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
        }
    }

    @Test
    fun `the sentences both apps have are the web's words`() {
        val root = repoRoot ?: return // checked out without the web app: nothing to compare with
        for ((dir, locale) in locales) {
            val android = androidTable(dir)
            val web = webSentences(locale)
            for ((key, webKey) in shared) {
                // The web falls back to English where a locale lacks a key: nothing of its own to hold the app to.
                val webValue = web[webKey] ?: continue
                assertEquals(wordsOf(webValue), wordsOf(android.getValue(key)), "$key against $webKey in $locale")
            }
        }
        assertTrue(root.isDirectory)
    }

    @Test
    fun `placeholders are positional and the translated sentences are not the English again`() {
        val english = androidTable("values")
        for ((key, placeholder) in placeholders) {
            for ((dir, _) in locales) {
                assertTrue(androidTable(dir).getValue(key).contains(Regex(placeholder)), "$key lacks $placeholder in res/$dir")
            }
        }
        for (key in own) {
            for ((dir, _) in locales.drop(1)) {
                assertTrue(androidTable(dir).getValue(key) != english.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }
}
