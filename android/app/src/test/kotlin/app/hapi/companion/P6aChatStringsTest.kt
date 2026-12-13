package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6a_chat.xml` — the sentences of a model picker's long list (its
 * filter, and a gateway's heading) in the app's four languages: the same keys
 * in each table, each a well-formed resource with its numbers, and each
 * sentence the web's own words (`web/src/lib/locales/<locale>.ts`) under the
 * web's key.
 */
class P6aChatStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The app's keys beside the web's. */
    private val shared = mapOf(
        "chat_config_model_filter_placeholder" to "composer.modelPicker.filterPlaceholder",
        "chat_config_model_filter_empty" to "composer.modelPicker.filterEmpty",
        "chat_config_gateway_unreachable" to "composer.modelPicker.groupUnreachable",
        "chat_config_gateway_unreachable_reason" to "composer.modelPicker.groupUnreachableReason",
    )

    /** How many models a gateway holds, declined as Android does; the web's `{count} models`. */
    private val gatewayModels = "chat_config_gateway_models" to "composer.modelPicker.gatewayModels"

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

    /** The table as parsed resources: a malformed file or a doubled key is red here. */
    private fun document(localeDir: String): Element =
        DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(resDir, "$localeDir/strings_p6a_chat.xml")).documentElement

    private fun strings(localeDir: String): Map<String, String> {
        val nodes = document(localeDir).getElementsByTagName("string")
        val table = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val name = element.getAttribute("name")
            assertTrue(table.put(name, element.textContent) == null, "$name is declared twice in res/$localeDir/strings_p6a_chat.xml")
        }
        return table
    }

    /** Plurals by key, each its forms by quantity. */
    private fun plurals(localeDir: String): Map<String, Map<String, String>> {
        val nodes = document(localeDir).getElementsByTagName("plurals")
        val table = LinkedHashMap<String, Map<String, String>>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val name = element.getAttribute("name")
            assertTrue(!table.containsKey(name), "$name is declared twice in res/$localeDir/strings_p6a_chat.xml")
            val items = element.getElementsByTagName("item")
            val forms = LinkedHashMap<String, String>()
            for (item in 0 until items.length) {
                val form = items.item(item) as Element
                forms[form.getAttribute("quantity")] = form.textContent
            }
            table[name] = forms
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

    /** A sentence without its placeholders: the web's `{name}`, the app's `%N$s`, `%N$d` and `%d`. */
    private fun wordsOf(sentence: String): String =
        sentence.replace(Regex("""\{\w+}|%\d+\$[sd]|%d"""), "").trim()

    @Test
    fun `the four tables carry the same string and plural keys, none blank`() {
        val english = strings("values")
        assertTrue(english.keys.containsAll(shared.keys), "a key of this batch is missing from values")
        val englishPlurals = plurals("values")
        assertTrue(englishPlurals.containsKey(gatewayModels.first), "the gateway count is missing from values")
        for ((dir, _) in locales) {
            assertEquals(english.keys, strings(dir).keys, "res/$dir/strings_p6a_chat.xml names other strings than values")
            assertEquals(englishPlurals.keys, plurals(dir).keys, "res/$dir/strings_p6a_chat.xml names other plurals than values")
            for ((key, sentence) in strings(dir)) assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
            for ((key, forms) in plurals(dir)) {
                assertTrue(forms.isNotEmpty(), "$key has no form in res/$dir")
                for ((quantity, form) in forms) assertTrue(form.isNotBlank(), "$key/$quantity is blank in res/$dir")
            }
        }
    }

    @Test
    fun `the sentences both apps have are the web's words`() {
        val root = repoRoot ?: return // checked out without the web app: nothing to compare with
        for ((dir, locale) in locales) {
            val android = strings(dir)
            val web = webSentences(locale)
            for ((key, webKey) in shared) {
                // The web falls back to English where a locale lacks a key: nothing of its own to hold the app to.
                val webValue = web[webKey] ?: continue
                assertEquals(wordsOf(webValue), wordsOf(android.getValue(key)), "$key against $webKey in $locale")
            }
            // The gateway count: the web writes a label ("{count} models", "Моделей: {count}") and does not decline; the
            // app declines where the language does, so only the English and the two that have no plural form are its words.
            val webCount = web[gatewayModels.second] ?: continue
            val forms = plurals(dir).getValue(gatewayModels.first)
            if (locale == "en" || locale == "zh-CN" || locale == "ja") {
                assertEquals(wordsOf(webCount), wordsOf(forms.getValue("other")), "${gatewayModels.first} against ${gatewayModels.second} in $locale")
            }
        }
        assertTrue(root.isDirectory)
    }

    @Test
    fun `the count sentences take a number, the reason sentence a reason and a number, and Russian declines the count`() {
        for ((dir, _) in locales) {
            val android = strings(dir)
            assertTrue(android.getValue("chat_config_gateway_unreachable").contains("%1\$d"), "the count in res/$dir")
            assertTrue(
                android.getValue("chat_config_gateway_unreachable_reason").contains("%1\$s · %2\$d"),
                "the reason and the count in res/$dir",
            )
            val forms = plurals(dir).getValue(gatewayModels.first)
            for ((quantity, form) in forms) assertTrue(form.contains("%1\$d"), "${gatewayModels.first}/$quantity in res/$dir")
        }
        // One model, two models, five models: declined by each language's rules, with every form the platform asks of Russian.
        assertEquals(mapOf("one" to "%1\$d model", "other" to "%1\$d models"), plurals("values").getValue(gatewayModels.first))
        val russian = plurals("values-ru").getValue(gatewayModels.first)
        assertEquals(setOf("one", "few", "many", "other"), russian.keys)
        assertEquals("%1\$d модель", russian["one"])
        assertEquals("%1\$d модели", russian["few"])
        assertEquals("%1\$d моделей", russian["many"])
    }
}
