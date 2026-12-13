package app.hapi.companion

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P6w's words in the app's four languages: whose key a gateway's key is, and
 * what the storage chart says to a reader.
 *
 * The app's four `res/values…/strings.xml` tables are the one place a sentence
 * lives; a key missing from one of them is a page that falls back to English on
 * a Japanese phone. The two sentences the web already has are held to the web's
 * own words here (`web/src/lib/locales/<locale>.ts`), and the ones it builds in
 * code — the holder's "name · Online", the chart's description — are held to
 * their placeholders instead, so a translation cannot silently swallow an
 * argument.
 */
class P6wStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** Sentences the web has too, and the key it has them under. */
    private val shared = mapOf(
        "settings_models_gateway_key_on" to "modelCatalog.gateway.keyOn",
        "settings_models_gateway_key_nowhere" to "modelCatalog.gateway.keyNowhere",
    )

    /** Sentences this version added that the web builds in code: placeholders only. */
    private val own = listOf(
        "settings_models_gateway_key_holder",
        "settings_models_gateway_key_holders",
        "settings_storage_pie_description",
        "settings_storage_pie_slice",
        "settings_storage_pie_separator",
        "settings_storage_legend_selected",
        "settings_storage_legend_not_selected",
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

    /** A sentence without its placeholders: the web's `{name}`, the app's `%N$s`. */
    private fun wordsOf(sentence: String): String = sentence.replace(Regex("""\{\w+}|%\d+\${'$'}s"""), "")

    private fun webSentences(locale: String): Map<String, String> {
        val text = File(repoRoot, "web/src/lib/locales/$locale.ts").readText()
        return Regex("""'([\w.-]+)':\s*(['"])((?:\\.|(?!\2).)*)\2[,\n]""")
            .findAll(text)
            .associate { it.groupValues[1] to it.groupValues[3].replace("\\'", "'").replace("\\\"", "\"") }
    }

    /** The placeholders of a sentence, in order (`%1$s`, `%2$s`, …). */
    private fun placeholdersOf(sentence: String): List<String> =
        Regex("""%\d+\${'$'}s""").findAll(sentence).map { it.value }.toList()

    @Test
    fun `every P6w sentence is in all four languages`() {
        for ((dir, _) in locales) {
            val table = androidSentences(dir)
            for (key in shared.keys + own) {
                assertTrue(!table[key].isNullOrBlank(), "$key is missing or blank in res/$dir")
            }
        }
    }

    @Test
    fun `the sentences the web has are the web's words`() {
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
    fun `a translated sentence is not the English again`() {
        val english = androidSentences("values")
        for ((dir, _) in locales.drop(1)) {
            val table = androidSentences(dir)
            for (key in own + shared.keys) {
                // Three of these are nothing but placeholders and punctuation — the list
                // separator, a slice's "name share", the holder's "name · state" — so a
                // locale may well spell them exactly as English does: only words count.
                val englishValue = english.getValue(key)
                if (wordsOf(englishValue).none { it.isLetter() }) continue
                assertTrue(table.getValue(key) != englishValue, "$key in res/$dir repeats the English")
            }
        }
    }

    @Test
    fun `a translation keeps the placeholders it is given`() {
        val english = androidSentences("values")
        for (key in shared.keys + own) {
            val expected = placeholdersOf(english.getValue(key))
            for ((dir, _) in locales.drop(1)) {
                assertEquals(
                    expected,
                    placeholdersOf(androidSentences(dir).getValue(key)),
                    "$key lost or reordered a placeholder in res/$dir",
                )
            }
        }
    }

    @Test
    fun `the storage chart's description reads title then slices`() {
        // What `storagePieDescription` builds: the title, then each slice as name + share,
        // joined — so both arguments have to survive every translation.
        assertEquals(listOf("%1\$s", "%2\$s"), placeholdersOf(androidSentences("values").getValue("settings_storage_pie_description")))
        assertEquals(listOf("%1\$s", "%2\$s"), placeholdersOf(androidSentences("values").getValue("settings_storage_pie_slice")))
        // The holder line is "name · online/offline", in that order.
        assertEquals(listOf("%1\$s", "%2\$s"), placeholdersOf(androidSentences("values").getValue("settings_models_gateway_key_holder")))
        // The agent's key line takes the agent's name and nothing else.
        assertEquals(listOf("%1\$s"), placeholdersOf(androidSentences("values").getValue("settings_models_gateway_key_on")))
    }
}
