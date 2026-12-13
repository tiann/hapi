package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6a_session_ops.xml` — the rename dialog's title padlock and
 * clear-to-auto hint, and the delete dialog's stale-job confirmation, in the
 * app's four languages: the same keys in each table, each a well-formed
 * resource, and each sentence the web's own words
 * (`web/src/lib/locales/<locale>.ts`) under the web's key.
 */
class P6aSessionOpsStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The app's keys beside the web's. */
    private val shared = mapOf(
        "sessions_rename_title_lock" to "dialog.rename.titleLock",
        "sessions_rename_lock_title" to "dialog.rename.lockTitle",
        "sessions_rename_unlock_title" to "dialog.rename.unlockTitle",
        "sessions_rename_clear_hint" to "dialog.rename.clearHint",
    )

    /**
     * No placeholders: the delete dialog's stale-job sentences are gone with the
     * `canClearStale` branch they belonged to — the hub's delete refusal names a
     * *live* meter, which is not a record to remove (2026-12-11 audit, B).
     */
    private val placeholders = emptyMap<String, String>()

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
        val file = File(resDir, "$localeDir/strings_p6a_session_ops.xml")
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = document.getElementsByTagName("string")
        val table = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val name = element.getAttribute("name")
            assertTrue(table.put(name, element.textContent) == null, "$name is declared twice in res/$localeDir/strings_p6a_session_ops.xml")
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

    /** A sentence without its placeholders: the web's `{job}`, the app's `%N${'$'}s`. */
    private fun wordsOf(sentence: String): String = sentence.replace(Regex("""\{\w+}|%\d+\${'$'}s"""), "")

    @Test
    fun `the four tables carry the same keys, none blank`() {
        val english = androidTable("values")
        assertTrue(english.keys.containsAll(shared.keys), "a key of this batch is missing from values")
        for ((dir, _) in locales) {
            val table = androidTable(dir)
            assertEquals(english.keys, table.keys, "res/$dir/strings_p6a_session_ops.xml names other keys than values")
            for ((key, sentence) in table) assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
        }
    }

    @Test
    fun `the sentences are the web's words`() {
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
        for (key in shared.keys) {
            for ((dir, _) in locales.drop(1)) {
                assertTrue(androidTable(dir).getValue(key) != english.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }
}
