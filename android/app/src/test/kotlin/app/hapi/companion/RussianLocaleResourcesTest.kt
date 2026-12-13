package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

class RussianLocaleResourcesTest {
    private val resDir by lazy {
        val start = File(System.getProperty("user.dir")).absoluteFile
        generateSequence(start) { it.parentFile }
            .flatMap { sequenceOf(it.resolve("src/main/res"), it.resolve("android/app/src/main/res")) }
            .firstOrNull { it.resolve("values/strings.xml").isFile }
            ?: error("Unable to locate Android string resources from $start")
    }

    private val defaults by lazy { load("values") }
    private val russian by lazy { load("values-ru") }
    private val formatSpecifier = Regex("""%%|%(?:[1-9]\d*\${'$'})?[-#+ 0,(<]*\d*(?:\.\d+)?(?:[tT][A-Za-z]|[A-Za-z])""")

    @Test
    fun `Russian defines the same string and plural keys as the default locale`() {
        for (tag in listOf("string", "plurals")) {
            val expected = defaults.entries(tag).keys
            val actual = russian.entries(tag).keys
            assertEquals(emptySet(), expected - actual, "Missing Russian $tag resources")
            assertEquals(emptySet(), actual - expected, "Extra Russian $tag resources")
        }
    }

    @Test
    fun `Russian strings are nonblank and preserve the default format arguments`() {
        val translations = russian.entries("string")
        for ((key, source) in defaults.entries("string")) {
            val text = translations.getValue(key).textContent
            assertTrue(text.isNotBlank(), "$key is blank in Russian")
            assertEquals(arguments(source.textContent), arguments(text), "$key format arguments")
        }
    }

    @Test
    fun `OpenCode import uses translated strings without missing translation exemptions`() {
        val translations = russian.entries("string")
        val pluralCandidates = setOf(
            "opencode_import_selected_count",
            "opencode_import_success_body",
            "opencode_import_failed_partial",
        )
        val openCode = defaults.entries("string").filterKeys { it.startsWith("opencode_import_") }
        assertTrue(openCode.keys.containsAll(pluralCandidates))
        for ((key, source) in openCode) {
            val ignored = source.getAttributeNS("http://schemas.android.com/tools", "ignore")
                .split(',').map(String::trim)
            assertFalse("MissingTranslation" in ignored, "$key no longer needs MissingTranslation")
            assertEquals(key in pluralCandidates, "PluralsCandidate" in ignored, "$key PluralsCandidate")
            assertNotEquals(source.textContent, translations.getValue(key).textContent, "$key repeats English")
        }
    }

    @Test
    fun `Russian plurals cover all quantities and preserve the default format arguments`() {
        val translations = russian.entries("plurals")
        for ((key, source) in defaults.entries("plurals")) {
            val defaultForms = source.entries("item", "quantity")
            val russianForms = translations.getValue(key).entries("item", "quantity")
            assertEquals(setOf("one", "few", "many", "other"), russianForms.keys, "$key Russian quantities")
            for ((quantity, form) in russianForms) {
                val expected = defaultForms[quantity] ?: defaultForms.getValue("other")
                assertTrue(form.textContent.isNotBlank(), "$key/$quantity is blank in Russian")
                assertEquals(arguments(expected.textContent), arguments(form.textContent), "$key/$quantity format arguments")
            }
        }
    }

    private fun load(directory: String): Element = DocumentBuilderFactory.newInstance().apply {
        isNamespaceAware = true
        setFeature("http://apache.org/xml/features/disallow-doctype-decl", true)
    }.newDocumentBuilder().parse(resDir.resolve("$directory/strings.xml")).documentElement

    private fun Element.entries(tag: String, key: String = "name"): Map<String, Element> {
        val children = (0 until childNodes.length)
            .mapNotNull { childNodes.item(it) as? Element }
            .filter { it.tagName == tag }
        val entries = children.associateBy { it.getAttribute(key) }
        assertEquals(children.size, entries.size, "Duplicate <$tag> $key under <${tagName}>")
        return entries
    }

    private fun arguments(text: String): List<String> = formatSpecifier
        .findAll(text.replace("\\${'$'}", "$")) // Android also accepts indices written with an escaped dollar sign.
        .map { it.value }
        .filterNot { it == "%%" }
        .sorted()
        .toList()
}
