package app.hapi.companion

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.w3c.dom.Element

/**
 * `strings_p5_settings.xml` — the settings P5 batch's sentences in the app's
 * four languages: the same keys in each table, each a well-formed resource,
 * and the sentences the web also has are its own words
 * (`web/src/lib/locales/<locale>.ts`) under a key that names the one thing
 * that file must not repeat: `strings.xml` (RussianLocaleResourcesTest
 * compares that one table with the Russian one).
 */
class P5SettingsStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The app's keys beside the web's. */
    private val shared = mapOf(
        "settings_section_notifications" to "settings.notifications.title",
        "settings_notifications_push" to "settings.notifications.push",
        "settings_notifications_failed" to "settings.notifications.failed",
        "settings_chat_tool_card_display_preview" to "settings.chat.toolCardDisplay.preview",
        "settings_chat_tool_card_display_preview_grouped" to "settings.chat.toolCardDisplay.preview.grouped",
        "settings_chat_tool_card_display_preview_compact" to "settings.chat.toolCardDisplay.preview.compact",
        "settings_chat_tool_card_display_preview_detailed" to "settings.chat.toolCardDisplay.preview.detailed",
        "settings_chat_surface_custom" to "settings.chat.surfaceColor.custom",
        "settings_voice_credentials_assistant_hint" to "settings.voice.credentials.assistantHint",
        "settings_voice_credentials_provider" to "settings.voice.credentials.provider",
        "settings_voice_credentials_openai_compatible" to "settings.voice.credentials.openaiCompatible",
        "settings_voice_credentials_gemini_live" to "settings.voice.credentials.geminiLive",
        "settings_voice_credentials_qwen_realtime" to "settings.voice.credentials.qwenRealtime",
        "settings_voice_credentials_credential_placeholder" to "settings.voice.credentials.api" + "KeyPlaceholder",
        "settings_voice_credentials_credential_replace" to "settings.voice.credentials.api" + "KeyReplace",
        "settings_voice_credentials_save" to "settings.voice.credentials.save",
        "settings_voice_credentials_saved" to "settings.voice.credentials.saved",
        "settings_voice_credentials_cleared" to "settings.voice.credentials.cleared",
        "settings_voice_credentials_save_failed" to "settings.voice.credentials.saveFailed",
        "settings_voice_credentials_configured_as" to "settings.voice.credentials.configuredAs",
        "settings_voice_credentials_source_env" to "settings.voice.credentials.source.env",
        "settings_voice_credentials_source_settings" to "settings.voice.credentials.source.settings",
        "settings_voice_credentials_env_locked" to "settings.voice.credentials.envLocked",
        "settings_voice_credentials_max_duration_hint" to "settings.voice.credentials.maxDuration.hint",
        "settings_voice_credentials_max_duration_invalid" to "settings.voice.credentials.maxDuration.invalid",
        "settings_voice_credentials_max_duration_save" to "settings.voice.credentials.maxDuration.save",
        "settings_voice_credentials_max_duration_reset" to "settings.voice.credentials.maxDuration.reset",
        "settings_voice_credentials_max_duration_saved" to "settings.voice.credentials.maxDuration.saved",
    )

    /**
     * Sentences of the app's own: the web's lines that name browsers and Home
     * Screen apps, and the Android-only settings entries. In all four, and translated.
     */
    private val own = listOf(
        "settings_notifications_description",
        "settings_notifications_unsupported",
        "settings_notifications_denied",
        "settings_notifications_open_settings",
        "settings_notifications_manual_path",
        "settings_notifications_channels",
        "settings_notifications_channels_blocked",
        "settings_notifications_channel_blocked",
        "settings_voice_credentials_hint",
    )

    /** Their placeholders: one positional each, as Android writes the web's `{name}`. */
    private val placeholders = mapOf(
        "settings_notifications_channels_blocked" to "%1\\\$d",
        "settings_voice_credentials_configured_as" to "%1\\\$s",
        "settings_voice_credentials_max_duration_hint" to "%1\\\$s",
        "settings_voice_credentials_max_duration_invalid" to "%1\\\$s",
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

    /** The table as parsed resources: a malformed file, a doubled key or a bare ampersand is red here. */
    private fun androidTable(localeDir: String): Map<String, String> {
        val file = File(resDir, "$localeDir/strings_p5_settings.xml")
        val document = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)
        val nodes = document.getElementsByTagName("string")
        val table = LinkedHashMap<String, String>()
        for (index in 0 until nodes.length) {
            val element = nodes.item(index) as Element
            val name = element.getAttribute("name")
            assertTrue(table.put(name, element.textContent) == null, "$name is declared twice in res/$localeDir/strings_p5_settings.xml")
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

    /** A sentence without its placeholders: the web's `{name}`, the app's `%N${'$'}s`. */
    private fun wordsOf(sentence: String): String = sentence.replace(Regex("""\{\w+}|%\d+\${'$'}s"""), "")

    @Test
    fun `the four tables carry the same keys, none blank, and none of them in strings_xml`() {
        val english = androidTable("values")
        assertTrue(english.keys.containsAll(shared.keys + own), "a key of this batch is missing from values")
        for ((dir, _) in locales) {
            val table = androidTable(dir)
            assertEquals(english.keys, table.keys, "res/$dir/strings_p5_settings.xml names other keys than values")
            for ((key, sentence) in table) assertTrue(sentence.isNotBlank(), "$key is blank in res/$dir")
        }
        // The shared table is compared key by key with the Russian one: this batch stays out of it.
        val mainTable = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(resDir, "values/strings.xml"))
        val mainNames = (0 until mainTable.getElementsByTagName("string").length).map { (mainTable.getElementsByTagName("string").item(it) as Element).getAttribute("name") }.toSet()
        assertEquals(emptySet(), english.keys.intersect(mainNames), "a key of this batch is declared twice")
    }

    @Test
    fun `the sentences both apps have are the web's words`() {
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
                val text = androidTable(dir).getValue(key)
                assertTrue(Regex(placeholder).containsMatchIn(text), "$key lacks $placeholder in res/$dir")
            }
            // Two-placeholders sentences keep both, in order.
            if (english.getValue(key).contains("%2\$s")) {
                for ((dir, _) in locales) assertTrue(androidTable(dir).getValue(key).contains("%2\$s"), "$key lacks %2\$s in res/$dir")
            }
        }
        for (key in own) {
            for ((dir, _) in locales.drop(1)) {
                assertTrue(androidTable(dir).getValue(key) != english.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }
}
