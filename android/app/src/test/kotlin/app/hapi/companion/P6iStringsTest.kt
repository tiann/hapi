package app.hapi.companion

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The settings index's live-summary sentences (P6i) in the app's four
 * languages: the voice backend line, how many machines are online, the disk
 * figure and the token total — plus the plural the machine count needs. A key
 * missing from one language, a blank translation, or a translation that
 * dropped a format argument is red here.
 */
class P6iStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The app's own sentences (the web has no live form of them to hold them to). */
    private val sentences = mapOf(
        "settings_hub_voice_live" to listOf("%1\$s"),
        "settings_hub_storage_live" to listOf("%1\$s"),
        "settings_hub_usage_live" to listOf("%1\$s", "%2\$s"),
    )

    private val plural = "settings_hub_machines_live"

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun strings(localeDir: String): Map<String, String> {
        val text = File(resDir, "$localeDir/strings.xml").readText()
        return Regex("""<string name="([^"]+)">(.*?)</string>""", setOf(RegexOption.DOT_MATCHES_ALL))
            .findAll(text)
            .associate { it.groupValues[1] to it.groupValues[2] }
    }

    private fun pluralItems(localeDir: String, name: String): Map<String, String> {
        val text = File(resDir, "$localeDir/strings.xml").readText()
        val block = Regex("""<plurals name="$name">(.*?)</plurals>""", setOf(RegexOption.DOT_MATCHES_ALL))
            .find(text)?.groupValues?.get(1) ?: return emptyMap()
        return Regex("""<item quantity="([^"]+)">(.*?)</item>""", setOf(RegexOption.DOT_MATCHES_ALL))
            .findAll(block)
            .associate { it.groupValues[1] to it.groupValues[2] }
    }

    private fun arguments(sentence: String): List<String> =
        Regex("""%[1-9]\d*\${'$'}[sd]""").findAll(sentence).map { it.value }.sorted().toList()

    @Test
    fun `every live summary sentence is in all four languages`() {
        for ((dir, _) in locales) {
            val table = strings(dir)
            for ((key, args) in sentences) {
                val value = table[key]
                assertTrue(!value.isNullOrBlank(), "$key is missing or blank in res/$dir")
                assertEquals(args, arguments(value), "$key format arguments in res/$dir")
            }
            val forms = pluralItems(dir, plural)
            assertTrue(forms.isNotEmpty(), "$plural is missing in res/$dir")
            forms.forEach { (quantity, value) ->
                assertTrue(value.isNotBlank(), "$plural/$quantity is blank in res/$dir")
                assertEquals(listOf("%1\$d"), arguments(value), "$plural/$quantity format arguments in res/$dir")
            }
        }
    }

    @Test
    fun `Russian covers every plural quantity and no language repeats the English`() {
        val russian = pluralItems("values-ru", plural)
        assertEquals(setOf("one", "few", "many", "other"), russian.keys, "$plural Russian quantities")

        val english = strings("values")
        for ((dir, _) in locales.drop(1)) {
            val table = strings(dir)
            for (key in sentences.keys) {
                assertTrue(table[key] != english[key], "$key repeats the English in res/$dir")
            }
        }
    }
}
