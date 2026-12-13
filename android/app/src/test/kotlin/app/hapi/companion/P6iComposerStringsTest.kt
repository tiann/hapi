package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p6i_composer.xml` — the composer's expand button and the session
 * list's two first-sighting explainers in the app's four languages. The same
 * keys in each table, a well-formed resource, no key declared twice, and every
 * translation its own words (no locale repeats the English). The sentences are
 * the Web's (`composer.expand` / `composer.collapse`,
 * `settings.chat.composerToolbar.item.expand`, `sessions.view.fueTitle` /
 * `fueBody`, `sessions.search.scope.fueTitle` / `fueBody`, `fue.newFeatureDot`,
 * `fue.gotIt`, `fue.closeAriaLabel`), in the app's own casing, so a separate
 * table keeps `strings.xml` and its Russian comparison out of it.
 */
class P6iComposerStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val keys = setOf(
        "chat_composer_expand",
        "chat_composer_collapse",
        "settings_chat_toolbar_item_expand",
        "sessions_view_fue_title",
        "sessions_view_fue_body",
        "sessions_search_scope_fue_title",
        "sessions_search_scope_fue_body",
        "fue_new_feature_dot",
        "fue_got_it",
        "fue_close_aria_label",
    )

    /** None of these sentences carries a placeholder. */
    private val formatSpecifier = Regex("""%%|%(?:[1-9]\d*\${'$'})?[-#+ 0,(<]*\d*(?:\.\d+)?(?:[tT][A-Za-z]|[A-Za-z])""")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun table(localeDir: String, name: String = "strings_p6i_composer.xml"): Map<String, String> {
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
    fun `the four tables carry the same keys and none of them in strings_xml`() {
        val english = table("values")
        assertEquals(keys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            val localeTable = table(dir)
            assertEquals(english.keys, localeTable.keys, "res/$dir/strings_p6i_composer.xml names other keys than values")
            for ((key, sentence) in localeTable) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                assertEquals(emptyList(), formatSpecifier.findAll(sentence).map { it.value }.toList(), "$key carries a placeholder in res/$dir")
            }
        }
        // The main table is compared with the Russian one elsewhere: this batch stays out of it.
        val mainNames = table("values", "strings.xml").keys
        assertEquals(emptySet(), english.keys.intersect(mainNames), "a key of this batch is declared twice")
    }

    @Test
    fun `the translations are the app's own words, not the English again`() {
        val english = table("values")
        for ((dir, _) in locales.drop(1)) {
            val localeTable = table(dir)
            for (key in keys) {
                assertNotEquals(english.getValue(key), localeTable.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }

    @Test
    fun `the two explainer bodies say what the badges are about`() {
        // A body names the affordance it explains: a sort/filter sentence for the
        // menu's badge, a search sentence for the endcap's — in every language.
        for ((dir, _) in locales) {
            val localeTable = table(dir)
            // A sentence, not a label: every language's body outruns its title.
            for (body in listOf("sessions_view_fue_body", "sessions_search_scope_fue_body")) {
                val title = body.removeSuffix("_body") + "_title"
                assertTrue(
                    localeTable.getValue(body).length > localeTable.getValue(title).length,
                    "res/$dir: $body says more than its title",
                )
            }
        }
    }
}
