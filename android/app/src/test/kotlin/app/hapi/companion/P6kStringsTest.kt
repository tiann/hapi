package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * The P6k session-list batch, in the app's four languages: the row's reopen
 * wait and the Cursor automatic-retry setting's own sentences
 * (`strings_p6k_sessions.xml`), plus the two sentences of the shortcuts page
 * this batch re-words — the conflict note and what "composer only" means.
 *
 * The web has words for every one of them, so the app is held to the web's:
 * `session.restoring`, `settings.chat.modelErrors`, the automatic-retry
 * switch's description and its dedicated `syncFailed` sentence, and
 * `settings.shortcuts.conflict` / `settings.shortcuts.composerOnly`.
 */
class P6kStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The batch table's keys, and the web sentence each one is. */
    private val batch = mapOf(
        "sessions_reopen_restoring" to "session.restoring",
        "settings_section_model_errors" to "settings.chat.modelErrors",
        "settings_cursor_retry_desc" to "settings.chat.autoBridgeTransientModelErrors.description",
        "settings_cursor_retry_sync_failed" to "settings.chat.autoBridgeTransientModelErrors.syncFailed",
    )

    /** Sentences already in `strings.xml` that this batch re-words, and the web's own. */
    private val reworded = mapOf(
        "settings_shortcuts_conflict" to "settings.shortcuts.conflict",
        "settings_shortcuts_composer_only" to "settings.shortcuts.composerOnly",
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

    private val repoRoot: File? by lazy {
        var dir: File? = resDir
        repeat(6) {
            dir = dir?.parentFile
            if (dir != null && File(dir, "web/src/lib/locales/en.ts").isFile) return@lazy dir
        }
        null
    }

    private fun table(localeDir: String, name: String): Map<String, String> {
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder()
            .parse(File(resDir, "$localeDir/$name"))
        val nodes = document.getElementsByTagName("string")
        val table = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val key = element.getAttribute("name")
            assertTrue(table.put(key, element.textContent) == null, "$key is declared twice in res/$localeDir/$name")
        }
        return table
    }

    /** The web's table for one locale, as the characters its literals name. */
    private fun webSentences(locale: String): Map<String, String> {
        val root = repoRoot ?: return emptyMap()
        val text = File(root, "web/src/lib/locales/$locale.ts").readText()
        return Regex("""'([\w.-]+)':\s*(['"])((?:\\.|(?!\2).)*)\2[,\n]""")
            .findAll(text)
            .associate { match ->
                match.groupValues[1] to match.groupValues[3]
                    .replace(Regex("""\\u([0-9a-fA-F]{4})""")) { escape ->
                        escape.groupValues[1].toInt(16).toChar().toString()
                    }
                    .replace("\\'", "'").replace("\\\"", "\"")
            }
    }

    /**
     * A sentence's words: its placeholders and the quotation marks each
     * language wraps a name in are not words. The web writes `{action}` where
     * Android writes `%1$s`, and each quotes it its own way.
     */
    private fun wordsOf(sentence: String): String = sentence
        .replace(formatSpecifier, "")
        .replace(Regex("""\{\w+}"""), "")
        .replace(Regex("[«»“”\"'「」『』]"), "")
        .replace(Regex("""\s+"""), " ")
        .trim()

    private fun arguments(text: String): List<String> = formatSpecifier
        .findAll(text.replace("\\${'$'}", "$"))
        .map { it.value }
        .filterNot { it == "%%" }
        .toList()

    @Test
    fun `the four tables carry the same batch keys and none of them in strings_xml`() {
        val english = table("values", "strings_p6k_sessions.xml")
        assertEquals(batch.keys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            val localeTable = table(dir, "strings_p6k_sessions.xml")
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6k_sessions.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                // None of these sentences takes an argument: the row's own
                // words arrive as its content description, the rest stand alone.
                assertEquals(emptyList(), arguments(sentence), "$key carries a placeholder in res/$dir")
            }
        }
        val mainNames = table("values", "strings.xml").keys
        assertEquals(emptySet(), english.keys.intersect(mainNames), "a key of this batch is declared twice")
    }

    @Test
    fun `the batch sentences are the web's words in all four languages`() {
        val root = repoRoot ?: return // checked out without the web app: nothing to compare with
        for ((dir, locale) in locales) {
            val android = table(dir, "strings_p6k_sessions.xml")
            val web = webSentences(locale)
            for ((key, webKey) in batch) {
                // A locale the web has not filled falls back to English there;
                // nothing of its own to hold the app to.
                val webValue = web[webKey] ?: continue
                assertEquals(wordsOf(webValue), wordsOf(android.getValue(key)), "$key against $webKey in $locale")
            }
        }
        assertTrue(root.isDirectory)
    }

    @Test
    fun `the translations are the app's own words, not the English again`() {
        val english = table("values", "strings_p6k_sessions.xml")
        for ((dir, _) in locales.drop(1)) {
            val localeTable = table(dir, "strings_p6k_sessions.xml")
            for (key in english.keys) {
                assertNotEquals(english.getValue(key), localeTable.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }

    @Test
    fun `the shortcut conflict says the action it is assigned to, and composer-only says where it works`() {
        // The web has both sentences (`settings.shortcuts.conflict` /
        // `settings.shortcuts.composerOnly`); the app says them in its four
        // languages and keeps the placeholder the action's name is written into.
        val root = repoRoot
        for ((dir, locale) in locales) {
            val main = table(dir, "strings.xml")
            for ((key, webKey) in reworded) {
                val sentence = main[key].orEmpty()
                assertTrue(sentence.isNotBlank(), "$key is missing or blank in res/$dir")
                // The conflict note names the action in one placeholder (the
                // web's `{action}`); the composer-only note takes none.
                val expected = if (key == "settings_shortcuts_conflict") listOf("%1\$s") else emptyList()
                assertEquals(expected, arguments(sentence), "$key placeholders in res/$dir")
                val webValue = root?.let { webSentences(locale)[webKey] }
                if (webValue != null) {
                    assertEquals(
                        wordsOf(webValue),
                        wordsOf(sentence),
                        "$key against $webKey in $locale",
                    )
                }
            }
        }
        // The English and Chinese wording the web uses, said out loud: the
        // conflict note is about the action the shortcut already belongs to,
        // and composer-only is about the chat input having focus.
        assertEquals("Already assigned to “%1\$s”.", table("values", "strings.xml").getValue("settings_shortcuts_conflict"))
        assertEquals("已分配给“%1\$s”。", table("values-zh-rCN", "strings.xml").getValue("settings_shortcuts_conflict"))
        assertEquals(
            "Works only while the chat input is focused.",
            table("values", "strings.xml").getValue("settings_shortcuts_composer_only"),
        )
        assertEquals(
            "仅在聊天输入框获得焦点时生效。",
            table("values-zh-rCN", "strings.xml").getValue("settings_shortcuts_composer_only"),
        )
    }

    @Test
    fun `a failed Cursor retry write says the setting was left unchanged, not the transport's words`() {
        val english = table("values", "strings_p6k_sessions.xml")
        assertEquals(
            "Could not update every active Cursor session. Setting was left unchanged.",
            english.getValue("settings_cursor_retry_sync_failed"),
        )
        assertEquals(
            "未能同步到所有活跃的 Cursor 会话，设置未更改。",
            table("values-zh-rCN", "strings_p6k_sessions.xml").getValue("settings_cursor_retry_sync_failed"),
        )
        // The switch explains itself, and the section is named (web "Model errors").
        assertEquals("Model errors", english.getValue("settings_section_model_errors"))
        assertTrue(english.getValue("settings_cursor_retry_desc").contains("Cursor sessions"))
    }
}
