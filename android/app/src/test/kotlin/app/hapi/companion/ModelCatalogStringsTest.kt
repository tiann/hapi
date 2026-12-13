package app.hapi.companion

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The sentences of the model catalog in the app's four languages
 * (the four `res/values…/strings.xml` tables), pinned to the web's own
 * (`web/src/lib/locales/<locale>.ts`): why a model cannot be used where the
 * session runs, and the row of a selection the list no longer has. A key
 * missing from one language, or a sentence that drifted from the web's, is
 * red here.
 */
class ModelCatalogStringsTest {

    private val locales = listOf("values" to "en", "values-zh-rCN" to "zh-CN", "values-ja" to "ja", "values-ru" to "ru")

    /** The app's keys beside the web's, for the sentences both have. */
    private val shared = mapOf(
        "model_catalog_reason_bad_key" to "modelCatalog.reason.badKey",
        "model_catalog_reason_unreachable" to "modelCatalog.reason.unreachable",
        "model_catalog_reason_unavailable" to "modelCatalog.reason.unavailable",
        "model_catalog_reason_machine_offline" to "modelCatalog.reason.machineOffline",
        "model_catalog_reason_machine_old_runner" to "modelCatalog.reason.machineOldRunner",
        "model_catalog_reason_started_before_catalog" to "modelCatalog.reason.startedBeforeCatalog",
        "model_catalog_reason_model_missing" to "modelCatalog.reason.modelMissing",
        "new_session_model_not_listed" to "newSession.claudeModel.notListed",
        // The page's "read every machine again": the button, what it says while it reads, and its failure.
        "settings_models_collect_all" to "modelCatalog.recollectAll",
        "settings_models_collecting_all" to "modelCatalog.recollectingAll",
        "settings_models_collect_all_failed" to "modelCatalog.readAllError",
    )

    /** Sentences the web may not have written yet: compared only where the web has them. */
    private val newer = mapOf("model_catalog_reason_started_locally" to "modelCatalog.reason.startedLocally")

    /**
     * The notes the hub keeps on a session's model, and the notice's close
     * word (the web takes it from its model-error banner; its Russian has none,
     * so the app's own word is compared nowhere). Their sentences carry
     * placeholders, which the app writes Android's way: the words around them
     * are what is compared.
     */
    private val notes = mapOf(
        "model_catalog_reason_catalog_unavailable" to "modelCatalog.reason.catalogUnavailable",
        "model_catalog_fallback_title" to "modelCatalog.fallback.title",
        "model_catalog_fallback_body" to "modelCatalog.fallback.body",
        "model_catalog_fallback_model_on_gateway" to "modelCatalog.fallback.modelOnGateway",
        "model_catalog_fallback_machine_default" to "modelCatalog.fallback.machineDefault",
        "model_catalog_plan_stale_title" to "modelCatalog.planStale.title",
        "model_catalog_plan_stale_body" to "modelCatalog.planStale.body",
        "model_catalog_plan_stale_reason_gateway_changed" to "modelCatalog.planStale.reason.gateway-changed",
        "model_catalog_plan_stale_reason_push_failed" to "modelCatalog.planStale.reason.push-failed",
        "model_catalog_notice_dismiss" to "session.modelError.banner.dismiss",
        // The create form's sentence for a chosen model the machine cannot use now.
        "new_session_model_out_of_reach" to "newSession.model.outOfReach",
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

    @Test
    fun `every catalog sentence is in all four languages`() {
        for ((dir, _) in locales) {
            val table = androidSentences(dir)
            for (key in shared.keys + newer.keys + notes.keys) {
                assertTrue(!table[key].isNullOrBlank(), "$key is missing or blank in res/$dir")
            }
        }
    }

    @Test
    fun `the sentences both apps have are the web's words`() {
        val root = repoRoot ?: return // checked out without the web app: nothing to compare with
        for ((dir, locale) in locales) {
            val android = androidSentences(dir)
            val web = webSentences(locale)
            for ((key, webKey) in shared + newer + notes) {
                // The web falls back to English where a locale lacks a key: nothing of its own to hold the app to.
                val webValue = web[webKey] ?: continue
                // A key the app lacks is the first test's to say (with its own message); here only sentences are compared.
                val androidValue = android[key] ?: continue
                assertEquals(wordsOf(webValue), wordsOf(androidValue), "$key against $webKey in $locale")
            }
        }
        assertTrue(root.isDirectory)
    }

    @Test
    fun `the newer sentence is translated, not the English again`() {
        val english = androidSentences("values")
        for ((dir, _) in locales.drop(1)) {
            val table = androidSentences(dir)
            for (key in newer.keys) {
                assertTrue(table.getValue(key) != english.getValue(key), "$key in res/$dir repeats the English")
            }
        }
    }
}
