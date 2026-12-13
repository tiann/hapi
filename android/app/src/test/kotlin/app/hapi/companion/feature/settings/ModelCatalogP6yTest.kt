package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogSnapshot
import app.hapi.protocol.wire.ModelCatalogSourceView
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6y on the model page: what the filter matches (a model's Claude name and its
 * gateway's name, not just the two fields it used to look at), and why a change
 * of the list was refused — in the page's own words where it has them, which is
 * the web's `catalogChangeErrorMessage`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class ModelCatalogP6yTest {
    @get:Rule val compose = createComposeRule()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private fun word(id: Int, vararg args: Any): String = app.getString(id, *args)

    // ----------------------------------------------------------- fixtures --

    private val work = ModelCatalogSourceView(id = "src_work", name = "Work gateway", baseUrl = "https://work.example.test/v1")
    private val home = ModelCatalogSourceView(id = "src_home", name = "Home", baseUrl = "https://home.example.test/v1")

    private fun model(
        id: String,
        sourceId: String,
        name: String? = null,
        claudeModel: String? = null,
    ) = ModelCatalogModel(
        id = id,
        sourceId = sourceId,
        model = id,
        name = name,
        claudeModel = claudeModel,
        agents = listOf("claude"),
        shownInPicker = true,
    )

    /** The two gateways as the page draws them: one model each, told apart by their Claude names. */
    private fun snapshot(
        sources: List<ModelCatalogSourceView> = listOf(work, home),
        models: List<ModelCatalogModel> = listOf(
            model("glm-5.4", "src_work", name = "Workhorse", claudeModel = "claude-sonnet-5-5"),
            model("glm-5.3-flash", "src_home", name = "Quick", claudeModel = "claude-haiku-5-5"),
        ),
    ) = ModelCatalogStatusResponse(
        disabled = false,
        catalog = ModelCatalogSnapshot(sources = sources, models = models),
        machines = emptyList(),
    )

    private fun mount(state: ModelCatalogScreenState) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsModelsContent(
                    state = state,
                    onBack = {},
                    onRetry = {},
                    onToggleModelShown = { _, _ -> },
                    onToggleManyShown = { _, _ -> },
                    onRenameSource = { _, _ -> },
                    onSetSourceAddress = { _, _ -> },
                    onSetSourceFastModel = { _, _ -> },
                    onSetSourceContext1m = { _, _ -> },
                    onDiscoverSource = {},
                    onDeleteSource = {},
                    onAddModel = { _, _, _ -> },
                    onRenameModel = { _, _ -> },
                    onDeleteModel = {},
                    onRecollectMachine = {},
                    onRecollectAll = {},
                    onProbeMachine = {},
                    onForgetMachine = {},
                    onAcknowledgeUnreadable = {},
                    onDisableCatalog = {},
                    onSelectCallsMachine = {},
                    onRefreshCalls = {},
                )
            }
        }
        compose.waitForIdle()
    }

    // ------------------------------------------------------------ filter --

    @Test
    fun `a model answers the filter by its Claude name and by its gateway's name too`() {
        val claude = model("glm-5.4", "src_work", name = "Workhorse", claudeModel = "claude-sonnet-5-5")

        // The two fields it always had.
        assertTrue(modelCatalogModelMatches(claude, work, "glm"), "the model id")
        assertTrue(modelCatalogModelMatches(claude, work, "workhorse"), "the operator's own name")
        // The two this adds: what the agent is handed, and which gateway it lives on.
        assertTrue(modelCatalogModelMatches(claude, work, "sonnet"), "the Claude model")
        assertTrue(modelCatalogModelMatches(claude, work, "work gateway"), "the gateway's name")
        // Lower-cased once by the page, whichever side it was typed on.
        assertTrue(modelCatalogModelMatches(claude, work, "claude-sonnet"))
        assertFalse(modelCatalogModelMatches(claude, work, "haiku"), "nothing of this row says haiku")
        // An empty filter answers everything; a gateway the catalog no longer has answers nothing of its own.
        assertTrue(modelCatalogModelMatches(claude, work, ""))
        assertFalse(modelCatalogModelMatches(claude.copy(name = null, claudeModel = null), null, "work"))
    }

    @Test
    fun `the grouping keeps a gateway's rows when the search hits the gateway's name`() {
        val models = listOf(
            model("glm-5.4", "src_work", name = "Workhorse", claudeModel = "claude-sonnet-5-5"),
            model("glm-5.3-flash", "src_home", name = "Quick", claudeModel = "claude-haiku-5-5"),
        )
        val sources = listOf(work, home)

        assertEquals(setOf("src_work"), modelCatalogModelsBySource(models, sources, "work").keys)
        // Both rows of the gateway it names, whatever their own ids say.
        assertEquals(listOf("glm-5.4"), modelCatalogModelsBySource(models, sources, "work").getValue("src_work").map { it.id })
        // A Claude name crosses the gateways: only the row it belongs to comes back.
        assertEquals(setOf("src_home"), modelCatalogModelsBySource(models, sources, "haiku").keys)
        // Nothing matched, nothing drawn; no filter at all, everything is.
        assertTrue(modelCatalogModelsBySource(models, sources, "gpt").isEmpty())
        assertEquals(2, modelCatalogModelsBySource(models, sources, "").size)
    }

    @Test
    fun `typing a gateway's name or a Claude model filters the rows the page shows`() {
        mount(ModelCatalogScreenState(loading = false, status = snapshot()))
        compose.onNodeWithTag("catalog-model-glm-5.4").assertExists()
        compose.onNodeWithTag("catalog-model-glm-5.3-flash").assertExists()

        // The gateway's name: its own rows stay, the other gateway's rows go.
        compose.onNodeWithTag("models-filter-input").performTextInput("Work gateway")
        compose.waitForIdle()
        compose.onNodeWithTag("catalog-model-glm-5.4").assertExists()
        compose.onAllNodesWithTag("catalog-model-glm-5.3-flash").assertCountEquals(0)
    }

    @Test
    fun `a Claude model name finds its row under any gateway`() {
        mount(ModelCatalogScreenState(loading = false, status = snapshot()))
        compose.onNodeWithTag("models-filter-input").performTextInput("claude-haiku")
        compose.waitForIdle()
        compose.onNodeWithTag("catalog-model-glm-5.3-flash").assertExists()
        compose.onAllNodesWithTag("catalog-model-glm-5.4").assertCountEquals(0)
    }

    @Test
    fun `a gateway renamed under a typed filter re-runs the filter`() {
        // The grouping is remembered on the models *and* the gateways: a rename is a new hit, not a stale miss.
        val state = mutableStateOf(ModelCatalogScreenState(loading = false, status = snapshot()))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val current by state
                SettingsModelsContent(
                    state = current,
                    onBack = {},
                    onRetry = {},
                    onToggleModelShown = { _, _ -> },
                    onToggleManyShown = { _, _ -> },
                    onRenameSource = { _, _ -> },
                    onSetSourceAddress = { _, _ -> },
                    onSetSourceFastModel = { _, _ -> },
                    onSetSourceContext1m = { _, _ -> },
                    onDiscoverSource = {},
                    onDeleteSource = {},
                    onAddModel = { _, _, _ -> },
                    onRenameModel = { _, _ -> },
                    onDeleteModel = {},
                    onRecollectMachine = {},
                    onRecollectAll = {},
                    onProbeMachine = {},
                    onForgetMachine = {},
                    onAcknowledgeUnreadable = {},
                    onDisableCatalog = {},
                    onSelectCallsMachine = {},
                    onRefreshCalls = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("models-filter-input").performTextInput("Archive")
        compose.waitForIdle()
        compose.onAllNodesWithTag("catalog-model-glm-5.4").assertCountEquals(0)

        // The operator renames the gateway to the word that is already in the field: its row is a hit now.
        state.value = ModelCatalogScreenState(
            loading = false,
            status = snapshot(
                sources = listOf(work.copy(name = "Archive"), home),
            ),
        )
        compose.waitForIdle()
        compose.onNodeWithTag("catalog-model-glm-5.4").assertExists()
        compose.onAllNodesWithTag("catalog-model-glm-5.3-flash").assertCountEquals(0)
    }

    // -------------------------------------------------------- refusal words --

    @Test
    fun `a name taken 409 is said in the page's words, any other refusal in the hub's`() {
        val taken = ApiError(
            status = 409,
            code = "name-taken",
            body = """{"error":"Another gateway is named \"Home\" already","code":"name-taken"}""",
        )
        val refusal = catalogChangeErrorMessage(taken)
        val words = assertIs<CatalogChangeErrorText.Words>(refusal, "the hub's code has words of this app")
        assertEquals(R.string.settings_models_error_name_taken, words.res)
        assertEquals(
            "Another gateway already has this name.",
            word(words.res),
            "the page's own sentence, not the hub's English one",
        )

        // Every other 409 keeps the hub's sentence from the body, and the ask's own words when it wrote none.
        val other = ApiError(status = 409, code = "gateway-exists", body = """{"error":"Another gateway already has the address"}""")
        assertEquals(
            CatalogChangeErrorText.Raw("Another gateway already has the address"),
            catalogChangeErrorMessage(other, "Save failed."),
        )
        // A body that is not the hub's JSON has neither a sentence nor a code: the page's own words stand in,
        // never the status line (web `apiErrorMessage`).
        assertEquals(
            CatalogChangeErrorText.Raw("Save failed."),
            catalogChangeErrorMessage(ApiError(status = 500, body = "<html>bad gateway</html>"), "Save failed."),
        )
        // A code with no sentence of the hub's is still the hub's word for it.
        assertEquals(
            CatalogChangeErrorText.Raw("gateway-exists"),
            catalogChangeErrorMessage(ApiError(status = 409, code = "gateway-exists"), "Save failed."),
        )
        // A socket that closed never reached the hub: the page's own sentence stands in, and the Java message
        // (a path and "closed") never reaches an operator.
        assertEquals(
            CatalogChangeErrorText.Raw("Save failed."),
            catalogChangeErrorText(RuntimeException("/api/model-catalog: closed"), "Save failed."),
        )
        // The three mutations' path keeps the same split for anything they throw.
        assertEquals(
            CatalogChangeErrorText.Words(R.string.settings_models_error_name_taken),
            catalogChangeErrorText(taken, "Save failed."),
        )
    }

    @Test
    fun `the page shows the refused change in whichever language it was said`() {
        val state = ModelCatalogScreenState(
            loading = false,
            status = snapshot(),
            mutationError = catalogChangeErrorMessage(
                ApiError(
                    status = 409,
                    code = "name-taken",
                    body = """{"error":"Another gateway is named \"Home\" already","code":"name-taken"}""",
                ),
            ),
        )
        mount(state)
        compose.onNodeWithTag("models-mutation-error").assertIsDisplayed()
        compose.onNodeWithText(word(R.string.settings_models_error_name_taken)).assertIsDisplayed()
        // One sentence, once: the hub's English line is not said beside the page's own.
        compose.onAllNodesWithText("Another gateway is named \"Home\" already").assertCountEquals(0)
    }

    @Test
    fun `a refusal the hub wrote itself is shown as it wrote it`() {
        mount(
            ModelCatalogScreenState(
                loading = false,
                status = snapshot(),
                mutationError = CatalogChangeErrorText.Raw("Another gateway already has the address"),
            ),
        )
        compose.onNodeWithText("Another gateway already has the address").assertIsDisplayed()
    }

    @Test
    fun `a refusal with nothing to quote says the page's generic failure`() {
        mount(
            ModelCatalogScreenState(
                loading = false,
                status = snapshot(),
                mutationError = CatalogChangeErrorText.Raw(""),
            ),
        )
        compose.onNodeWithText(word(R.string.settings_models_save_failed)).assertIsDisplayed()
    }

}
