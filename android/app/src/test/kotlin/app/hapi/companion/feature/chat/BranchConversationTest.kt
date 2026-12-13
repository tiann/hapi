package app.hapi.companion.feature.chat

import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.BranchConversationRequest
import app.hapi.protocol.wire.branchRequestModel
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class BranchConversationTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun `branchRequestModel clears empty auto and default`() {
        assertNull(branchRequestModel(""))
        assertNull(branchRequestModel("  "))
        assertNull(branchRequestModel("auto"))
        assertNull(branchRequestModel("default"))
        assertEquals("claude-sonnet-4-6", branchRequestModel("claude-sonnet-4-6"))
    }

    @Test
    fun `dialog submits chosen harness model boundary workspace and instruction`() {
        var submitted: BranchConversationRequest? = null
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                BranchConversationDialog(
                    sourceAgent = "claude",
                    messageLocalId = "local-1",
                    loadModels = { agent ->
                        Result.success(
                            if (agent == "codex") listOf(BranchModelOption("gpt-5", "GPT-5"))
                            else listOf(BranchModelOption("claude-sonnet-4-6", "Sonnet 4.6")),
                        )
                    },
                    onSubmit = { req -> submitted = req },
                    onDismiss = {},
                )
            }
        }

        composeRule.onNodeWithTag("branch-conversation-dialog").assertIsDisplayed()
        composeRule.onNodeWithText("Create branch").assertIsNotEnabled()

        composeRule.onNodeWithText("After this message").performClick()
        composeRule.onNodeWithText("Codex").performClick()
        composeRule.onNodeWithText("New git worktree").performClick()
        composeRule.onNodeWithTag("branch-instruction-input").performTextInput("Explore option B")
        composeRule.onNodeWithText("Create branch").performClick()

        composeRule.waitForIdle()
        assertEquals("codex", submitted?.agent)
        assertEquals("after", submitted?.boundary)
        assertEquals("worktree", submitted?.workspace)
        assertEquals("local-1", submitted?.messageLocalId)
        assertEquals("Explore option B", submitted?.instruction)
        assertNull(submitted?.model)
    }

    /** Nine Claude models over two gateways, as the hub's catalog lists them for the machine. */
    private fun nineModels(): List<BranchModelOption> = (1..9).map { n ->
        BranchModelOption(
            id = "src-${if (n <= 4) "home" else "away"}:m$n",
            label = "Model $n",
            group = if (n <= 4) "Home" else "Company",
        )
    }

    private fun showBranchDialog(models: () -> List<BranchModelOption>, submitted: (BranchConversationRequest) -> Unit) {
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                BranchConversationDialog(
                    sourceAgent = "claude",
                    loadModels = { Result.success(models()) },
                    onSubmit = submitted,
                    onDismiss = {},
                )
            }
        }
        // The dialog's Default row and the first model row once the list is in.
        composeRule.waitUntil(5_000) { composeRule.onAllNodesWithTag(MODEL_PICKER_ROW_TAG).fetchSemanticsNodes().size >= 2 }
    }

    @Test
    fun `every model is listed under its gateway, and the ninth is a choice`() {
        // Web `BranchConversationDialog`: the same rows the new-session form reads, by gateway (`<optgroup>`), none cut off.
        var submitted: BranchConversationRequest? = null
        showBranchDialog(models = ::nineModels, submitted = { submitted = it })

        // A short list: each gateway's name over its rows, in the list's order, and no filter.
        composeRule.onNodeWithTag(MODEL_PICKER_FILTER_TAG).assertDoesNotExist()
        val yOf: (String) -> Float = { text -> composeRule.onNodeWithText(text).fetchSemanticsNode().positionInRoot.y }
        val home = yOf("Home")
        val one = yOf("Model 1")
        val four = yOf("Model 4")
        val company = yOf("Company")
        val five = yOf("Model 5")
        val nine = yOf("Model 9")
        assertTrue(home < one && one < four && four < company && company < five && five < nine, "$home < $one < $four < $company < $five < $nine")
        composeRule.onAllNodesWithText("Home").assertCountEquals(1)
        composeRule.onAllNodesWithText("Company").assertCountEquals(1)

        composeRule.onNodeWithText("Model 9").performScrollTo().assertIsDisplayed().assertIsEnabled().performClick()
        composeRule.onNodeWithText("Model 9").assertIsSelected()
        composeRule.onNodeWithText("Default").assertIsNotSelected()

        composeRule.onNodeWithTag("branch-instruction-input").performTextInput("Explore option B")
        composeRule.onNodeWithText("Create branch").performClick()
        composeRule.waitForIdle()
        assertEquals("src-away:m9", submitted?.model)
        assertEquals("claude", submitted?.agent)
    }

    @Test
    fun `a model the machine cannot use is listed with the reason and is not a choice`() {
        var submitted: BranchConversationRequest? = null
        showBranchDialog(
            models = {
                listOf(
                    BranchModelOption("src-home:m1", "Opus", group = "Home"),
                    BranchModelOption("src-away:q1", "Qwen", group = "Company", disabled = true, disabledReason = "machine-offline"),
                    BranchModelOption("src-away:q2", "Qwen Ultra", group = "Company", disabled = true, disabledReason = "http-401"),
                )
            },
            submitted = { submitted = it },
        )
        // Every row of Company is greyed: it is folded to its name, saying why and how many (web `unreachableModelGroups`).
        composeRule.onNodeWithText("Cannot connect · 2").performScrollTo().assertIsDisplayed()
        composeRule.onAllNodesWithText("Qwen").assertCountEquals(0)

        composeRule.onNode(hasTestTag(MODEL_PICKER_GATEWAY_TAG) and hasText("Company")).performClick()
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Qwen").performScrollTo().assertIsDisplayed().assertIsNotEnabled()
        composeRule.onNodeWithText("That machine is offline").assertIsDisplayed()
        composeRule.onNodeWithText("Qwen Ultra").assertIsNotEnabled()
        composeRule.onNodeWithText("Wrong key").assertIsDisplayed()

        // The branch goes out on the default, never on a row that cannot be picked; the buttons stay under the body.
        composeRule.onNodeWithText("Qwen").performClick()
        composeRule.onNodeWithText("Qwen").assertIsNotSelected()
        composeRule.onNodeWithText("Default").assertIsSelected()
        composeRule.onNodeWithTag("branch-instruction-input").performTextInput("Explore option B")
        composeRule.onNodeWithText("Create branch").assertIsDisplayed().performClick()
        composeRule.waitForIdle()
        assertNotNull(submitted)
        assertNull(submitted?.model)
    }
}
