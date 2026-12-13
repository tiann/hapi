package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6y_models.xml` — P6y's one sentence in the app's four languages:
 * why a change of the model list was refused because another gateway already
 * has that name (the hub's 409 `name-taken`, which the page answers in its own
 * words instead of quoting the hub's English).
 *
 * A table of its own (as p6t's model words are), so the four locales stay in step
 * here without touching `strings.xml`, which `RussianLocaleResourcesTest`
 * compares key for key. The sentence is the web's own
 * (`modelCatalog.error.nameTaken`), so the two clients say one thing.
 */
class P6yModelStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf("settings_models_error_name_taken")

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

    private fun table(localeDir: String, name: String = "strings_p6y_models.xml"): Map<String, String> {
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

    private fun webSentence(locale: String, key: String): String? {
        val root = repoRoot ?: return null
        val file = File(root, "web/src/lib/locales/$locale.ts")
        if (!file.isFile) return null
        return Regex("""'${Regex.escape(key)}':\s*(['"])((?:\\.|(?!\1).)*)\1""")
            .find(file.readText())
            ?.groupValues
            ?.get(2)
            ?.replace("\\'", "'")
            ?.replace("\\\"", "\"")
    }

    @Test
    fun `the four tables carry the same key`() {
        val english = table("values")
        assertEquals(keys, english.keys, "the table names other keys than p6y")
        for ((dir, _) in locales.drop(1)) {
            assertEquals(english.keys, table(dir).keys, "res/$dir/strings_p6y_models.xml names other keys than values")
        }
    }

    @Test
    fun `no p6y key is declared in another table`() {
        for ((dir, _) in locales) {
            assertTrue(
                table(dir, name = "strings.xml").keys.intersect(keys).isEmpty(),
                "res/$dir/strings.xml also declares a p6y key",
            )
            assertTrue(
                table(dir, name = "strings_p6t_models.xml").keys.intersect(keys).isEmpty(),
                "res/$dir/strings_p6t_models.xml also declares a p6y key",
            )
        }
    }

    @Test
    fun `every translation is its own words`() {
        val english = table("values")
        for ((key, sentence) in english) {
            assertTrue(sentence.isNotBlank(), "values/$key is blank")
            for ((dir, language) in locales.drop(1)) {
                val translated = table(dir).getValue(key)
                assertTrue(translated.isNotBlank(), "$language $key is blank")
                assertNotEquals(sentence, translated, "$language $key repeats English")
            }
        }
    }

    @Test
    fun `the sentence is the web's, in each of the four`() {
        val root = repoRoot ?: return // checked out without the web app: nothing to compare with
        for ((dir, locale) in locales) {
            val web = webSentence(locale, "modelCatalog.error.nameTaken") ?: continue
            assertEquals(web, table(dir).getValue("settings_models_error_name_taken"), "res/$dir against $locale")
        }
        assertTrue(root.isDirectory)
    }
}
