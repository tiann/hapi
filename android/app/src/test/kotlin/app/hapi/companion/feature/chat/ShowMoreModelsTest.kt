package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.catalog.CatalogOption
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The session's settings sheet where the P5 batch changed it: the "Show more
 * models…" row that leads the hub owner into the catalog (web
 * `onShowMoreModels`), and model rows that wait while the session is under
 * local terminal control.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ShowMoreModelsTest {
    @get:Rule val compose = createComposeRule()

    private val claude = CatalogOption(value = """["hapi-11111111","made-up-model"]""", label = "Made-up", group = "gw-home", isCurrent = true)

    private fun config(
        flavor: String = "claude",
        modelOptions: List<CatalogOption>? = listOf(CatalogOption(null, "Default"), claude),
        showMoreModels: Boolean,
        modelChangeEnabled: Boolean = true,
    ) = SessionConfigUi(
        flavor = flavor,
        active = true,
        controlledByUser = !modelChangeEnabled,
        permissionMode = "yolo",
        permissionModes = emptyList(),
        model = if (flavor == "copilot") "gpt-5" else "auto",
        modelOptions = modelOptions,
        modelOptionsLoading = false,
        effort = null,
        effortOptions = null,
        modelChangeEnabled = modelChangeEnabled,
        showMoreModels = showMoreModels,
    )

    private fun show(config: SessionConfigUi, onShowMoreModels: (() -> Unit)?) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    SessionConfigSheetContent(
                        config = config,
                        onSetPermissionMode = {},
                        onSetModel = {},
                        onSetEffort = {},
                        onShowMoreModels = onShowMoreModels,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the row shows only for the hub owner, last of the model rows, and leads out on a tap`() {
        val opened = mutableListOf<Unit>()
        show(config(showMoreModels = true), onShowMoreModels = { opened += Unit })

        val row = compose.onNodeWithTag("chat-config-show-more-models")
        row.assertIsDisplayed()
        compose.onNodeWithText("Show more models…").assertIsDisplayed()
        compose.onAllNodesWithTag("chat-config-show-more-models").assertCountEquals(1)
        // The divider closes the model rows: the row comes after the last of them.
        val models = compose.onAllNodesWithText("Made-up").fetchSemanticsNodes().map { it.positionInRoot.y }
        val rowY = row.fetchSemanticsNode().positionInRoot.y
        assertTrue(models.isNotEmpty() && models.all { it < rowY }, "the row sits under the model rows: $models < $rowY")

        row.performClick()
        compose.runOnIdle { assertEquals(1, opened.size) }
    }

    @Test
    fun `without the owner's right there is no row`() {
        show(config(showMoreModels = false), onShowMoreModels = {})
        compose.onNodeWithText("Made-up").assertIsDisplayed()
        compose.onNodeWithTag("chat-config-show-more-models").assertDoesNotExist()
    }

    @Test
    fun `with nothing to lead to there is no row either`() {
        show(config(showMoreModels = true), onShowMoreModels = null)
        compose.onNodeWithText("Made-up").assertIsDisplayed()
        compose.onNodeWithTag("chat-config-show-more-models").assertDoesNotExist()
    }

    @Test
    fun `model rows of a session under local terminal control are greyed and stay so for copilot`() {
        // Copilot under terminal control: Auto and the models are listed, none pickable (web `modelChangeEnabled`).
        show(
            config(flavor = "copilot", modelOptions = listOf(CatalogOption(null, "Auto"), CatalogOption("gpt-5", "GPT-5")), showMoreModels = false, modelChangeEnabled = false),
            onShowMoreModels = null,
        )
        compose.onAllNodesWithText("Auto")[0].assertIsNotEnabled()
        compose.onAllNodesWithText("GPT-5")[0].assertIsNotEnabled()
        compose.onNodeWithTag("chat-config-show-more-models").assertDoesNotExist()
    }

    @Test
    fun `model rows are pickable when nothing controls the session`() {
        show(config(showMoreModels = false), onShowMoreModels = null)
        compose.onAllNodesWithText("Default")[0].assertIsEnabled()
        compose.onAllNodesWithText("Made-up")[0].assertIsEnabled()
    }

    @Test
    fun `a long list gets its filter, and the way into the catalog stays its last row - through a filter too`() {
        // Default and thirteen models over three gateways: the filter shows, and the catalog row does not move.
        val options = listOf(CatalogOption(null, "Default"), claude) +
            (1..12).map { CatalogOption("src-x:m$it", "Model $it", group = if (it <= 6) "gw-one" else "gw-two") }
        val opened = mutableListOf<Unit>()
        show(config(modelOptions = options, showMoreModels = true), onShowMoreModels = { opened += Unit })

        compose.onNodeWithTag(MODEL_PICKER_FILTER_TAG).assertIsDisplayed()
        val row = compose.onNodeWithTag("chat-config-show-more-models")
        row.assertIsDisplayed()
        val shown = compose.onAllNodesWithTag(MODEL_PICKER_ROW_TAG).fetchSemanticsNodes().map { it.positionInRoot.y }
        val rowY = row.fetchSemanticsNode().positionInRoot.y
        assertTrue(shown.isNotEmpty() && shown.all { it < rowY }, "the row sits under the model rows: $shown < $rowY")

        // While the filter hides every row, the way onward is still there.
        compose.onNodeWithTag(MODEL_PICKER_FILTER_TAG).performTextInput("nothing like this")
        compose.waitForIdle()
        compose.onNodeWithText("No model or gateway matches").assertIsDisplayed()
        row.assertIsDisplayed()
        row.performClick()
        compose.runOnIdle { assertEquals(1, opened.size) }
    }
}
