package app.hapi.companion

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P6l first-sighting sentences in the app's four languages: the composer's
 * `@`-mention, scratchlist and terminal explainers, and the rename dialog's
 * title-lock one. A key missing from one language, a blank translation, or a
 * translation that dropped a format argument is red here — the badges are
 * drawn from these tables, so a hole is a badge with nothing to say.
 */
class P6lFueStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The eight keys of the four features (title + body each). */
    private val keys = listOf(
        "composer_rich_mentions_fue_title",
        "composer_rich_mentions_fue_body",
        "composer_scratchlist_fue_title",
        "composer_scratchlist_fue_body",
        "composer_terminal_fue_title",
        "composer_terminal_fue_body",
        "sessions_rename_title_lock_fue_title",
        "sessions_rename_title_lock_fue_body",
    )

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings_p6l_fue.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun strings(localeDir: String): Map<String, String> {
        val text = File(resDir, "$localeDir/strings_p6l_fue.xml").readText()
        return Regex("""<string name="([^"]+)">(.*?)</string>""", setOf(RegexOption.DOT_MATCHES_ALL))
            .findAll(text)
            .associate { it.groupValues[1] to it.groupValues[2] }
    }

    @Test
    fun `every first-sighting sentence is in all four languages`() {
        for ((dir, _) in locales) {
            val table = strings(dir)
            for (key in keys) {
                val value = table[key]
                assertTrue(!value.isNullOrBlank(), "$key is missing or blank in res/$dir")
                // None of these sentences takes an argument: a stray `%` would be
                // a format string the call sites do not pass.
                assertTrue(!Regex("""%[0-9]""").containsMatchIn(value), "$key in res/$dir takes an argument")
            }
            // The batch is exactly these eight keys.
            assertEquals(keys.toSet(), table.keys, "res/$dir has unexpected keys")
        }
    }

    @Test
    fun `no translation repeats the English`() {
        val english = strings("values")
        for ((dir, _) in locales.drop(1)) {
            val table = strings(dir)
            for (key in keys) {
                assertTrue(table[key] != english[key], "$key in res/$dir is the English sentence")
            }
        }
    }
}
