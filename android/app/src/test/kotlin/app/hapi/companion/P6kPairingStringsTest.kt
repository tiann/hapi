package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * P6k: the pairing card's four tables — `strings_p6k_pairing.xml` in `values`
 * and the three translated locales (web `settings.companion.*` in
 * `CompanionPairing.tsx`): the same keys everywhere, well-formed resources,
 * no placeholders, and each translation its own words rather than the English
 * again. Like the other P6 batches the table lives outside `strings.xml`, so
 * these checks are the only thing keeping the four locales in step.
 */
class P6kPairingStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    private val pairingKeys = setOf(
        "settings_companion_title",
        "settings_companion_description",
        "settings_companion_reveal",
        "settings_companion_qr_content_description",
        "settings_companion_copy",
        "settings_companion_copied",
        "settings_companion_hide",
        "settings_companion_no_token",
    )

    /** The web's `settings.companion` group names: title, noToken, description, showQr, qrAriaLabel, copyLink, copied, hide. */
    private val table = "strings_p6k_pairing.xml"

    private val formatSpecifier = Regex("""%%|%(?:[1-9]\d*\${'$'})?[-#+ 0,(<]*\d*(?:\.\d+)?(?:[tT][A-Za-z]|[A-Za-z])""")

    private val resDir: File by lazy {
        var dir = File(System.getProperty("user.dir") ?: ".")
        repeat(6) {
            if (File(dir, "src/main/res/values/strings.xml").isFile) return@lazy File(dir, "src/main/res")
            dir = dir.parentFile ?: return@repeat
        }
        error("src/main/res not found from ${System.getProperty("user.dir")}")
    }

    private fun strings(localeDir: String, name: String = table): Map<String, String> {
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(resDir, "$localeDir/$name"))
        val nodes = document.getElementsByTagName("string")
        val strings = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val key = element.getAttribute("name")
            assertTrue(strings.put(key, element.textContent) == null, "$key is declared twice in res/$localeDir/$name")
        }
        return strings
    }

    @Test
    fun `the four tables carry the same pairing keys`() {
        val english = strings("values")
        assertEquals(pairingKeys, english.keys, "the batch table names other keys than the batch")
        for ((dir, _) in locales) {
            assertEquals(english.keys, strings(dir).keys, "res/$dir/$table names other keys than values")
        }
    }

    @Test
    fun `every pairing sentence is present and takes no arguments`() {
        for ((dir, _) in locales) {
            for ((key, sentence) in strings(dir)) {
                assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
                assertEquals(
                    emptyList(),
                    formatSpecifier.findAll(sentence.replace("\\${'$'}", "$")).map { it.value }.filterNot { it == "%%" }.toList(),
                    "$key carries a placeholder in res/$dir",
                )
            }
        }
    }

    @Test
    fun `no translation repeats the English sentence`() {
        val english = strings("values")
        for ((dir, locale) in locales) {
            if (locale == "en") continue
            for ((key, sentence) in strings(dir)) {
                assertNotEquals(english.getValue(key), sentence, "$key repeats English in res/$dir")
            }
        }
    }

    @Test
    fun `the pairing sentences are the card's own table and not strings_xml keys`() {
        val mainNames = strings("values", "strings.xml").keys
        assertEquals(emptySet(), pairingKeys.intersect(mainNames), "a pairing key is declared twice")
        for ((dir, _) in locales) {
            assertEquals(emptySet(), pairingKeys.intersect(strings(dir, "strings.xml").keys), "res/$dir/strings.xml repeats a pairing key")
        }
    }

    @Test
    fun `the no-token line names the token variable and the reveal line says it shows the code`() {
        assertTrue(
            strings("values").getValue("settings_companion_no_token").contains("CLI_API_TOKEN"),
            "the no-token line should name the token the hub wants pasted",
        )
        assertTrue(
            strings("values").getValue("settings_companion_reveal").contains("QR"),
            "the reveal button is the one that shows the QR",
        )
    }
}
