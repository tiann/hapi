package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.feature.chat.blocks.ToolCallBlockView
import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import androidx.compose.ui.test.onFirst
import app.hapi.companion.feature.chat.blocks.ToolCallBody
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.ToolCardDisplayMode
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class PlanProposalTest {
    @get:Rule val compose = createComposeRule()

    private fun ToolCallBlock.withTool(value: ChatToolCall) = ToolCallBlock(
        id = id, localId = localId, createdAt = createdAt, invokedAt = invokedAt,
        tool = value, children = children, meta = meta,
    )

    /** What the inspector does when the card's header is tapped: notes the tool and shows its details below the card. */
    private class DetailsOpener {
        // State, so that showing the details after the tap recomposes.
        val opened = mutableStateListOf<String>()
        val actions = object : ChatInspectionActions {
            override fun openTool(id: String) { opened += id }
            override fun openGroup(id: String) {}
            override fun openMessage(id: String) {}
        }
    }

    /**
     * As on the web: the proposal is the card's body, and the card updates in
     * place; tapping the header opens the tool's details, which keep the raw
     * source (on request) and the result of a failed plan.
     */
    @Test fun plansShowInlineAndTheHeaderOpensDetailsWhichKeepSourceAndErrors() {
        val block = mutableStateOf(previewToolCall("proposal", "ExitPlanMode", input = mapOf("plan" to "# 实施计划\n\nRead **input.plan**.")))
        block.value = block.value.withTool(block.value.tool.copy(result = JsonNull))
        val details = DetailsOpener()
        val projection = TranscriptProjection()
        compose.setContent {
            HapiTheme {
                CompositionLocalProvider(LocalChatInspection provides details.actions) {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        ToolCallBlockView(projection.project(listOf(block.value)).single() as ToolCallBlock, null)
                        // What opening the tool shows: the inspector's body.
                        if (details.opened.isNotEmpty()) ToolCallBody(block.value.tool, basePath = null)
                    }
                }
            }
        }
        compose.onNodeWithText("实施计划").assertIsDisplayed()
        compose.onNodeWithText("Read input.plan.").assertIsDisplayed()
        compose.onNodeWithText("Input").assertDoesNotExist()
        compose.onNodeWithText("Result").assertDoesNotExist()
        compose.onNodeWithText("Waiting for approval", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Source").assertDoesNotExist()
        // The same call updates in place: the new proposal replaces the old one.
        compose.runOnIdle {
            block.value = block.value.withTool(block.value.tool.copy(input = JsonObject(mapOf("plan" to JsonPrimitive("# Revised plan\n\nUpdated document.")))))
        }
        compose.onNodeWithText("Revised plan").assertIsDisplayed()
        compose.onNodeWithText("实施计划").assertDoesNotExist()
        compose.onNodeWithText("Plan proposal", useUnmergedTree = true).performClick()
        compose.waitUntil(10_000) { details.opened.toList() == listOf("proposal") }
        compose.onNodeWithText("Source").performScrollTo().performClick()
        compose.waitUntil(10_000) { compose.onAllNodesWithText("\"plan\"", substring = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Input").assertIsDisplayed()
        compose.onNodeWithText("Source").performClick()
        compose.runOnIdle {
            block.value = block.value.withTool(block.value.tool.copy(state = "error", result = JsonPrimitive("Plan failed to apply")))
        }
        compose.waitUntil(10_000) { compose.onAllNodesWithText("Plan failed to apply", substring = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onAllNodesWithText("Plan failed to apply", substring = true).onFirst().performScrollTo().assertIsDisplayed()
        // Let background Source/result producers finish before rule teardown.
        compose.waitForIdle()
    }

    @Test fun plansStayInlineWhenExplorationGroupsStartFolded() {
        val block = mutableStateOf(previewToolCall("proposal", "ExitPlanMode", input = mapOf("plan" to "# 实施计划\n\nRead **input.plan**.")))
        val details = DetailsOpener()
        compose.setContent {
            HapiTheme {
                CompositionLocalProvider(
                    LocalChatSettings provides ChatSettings(toolCardsCollapsed = true, toolCardDisplayMode = ToolCardDisplayMode.COMPACT),
                    LocalChatInspection provides details.actions,
                ) {
                    Column(Modifier.verticalScroll(rememberScrollState())) { ToolCallBlockView(block.value, null) }
                }
            }
        }
        compose.onNodeWithText("实施计划").assertIsDisplayed()
        compose.onNodeWithText("Plan proposal").performClick()
        compose.runOnIdle { assertEquals(listOf("proposal"), details.opened.toList()) }
        compose.onNodeWithText("实施计划").assertIsDisplayed()
        // Updates replace the visible proposal without needing to open details again.
        compose.runOnIdle {
            block.value = block.value.withTool(block.value.tool.copy(input = JsonObject(mapOf("plan" to JsonPrimitive("# Revised plan\n\nUpdated document.")))))
        }
        compose.onNodeWithText("Revised plan").assertIsDisplayed()
        compose.onNodeWithText("实施计划").assertDoesNotExist()
    }

    @Test fun lowercaseProposalOpensWhenInputArrivesAndPrecedesApproval() {
        val block = mutableStateOf(previewToolCall("proposal", "unknown"))
        compose.setContent {
            HapiTheme { Column(Modifier.verticalScroll(rememberScrollState())) { ToolCallBlockView(block.value, null) } }
        }
        compose.runOnIdle {
            block.value = previewToolCall("proposal", "exit_plan_mode", input = mapOf("plan" to "## Review first\n\nThen approve."),
                permission = ToolPermission(id = "approval", status = "pending", presence = emptySet()))
        }
        compose.onNodeWithText("Review first").assertIsDisplayed()
        val document = compose.onNodeWithText("Then approve.").fetchSemanticsNode().boundsInRoot
        // The card under the plan (web `tool.waitingForApproval`): "Waiting for approval…".
        val approval = compose.onNodeWithText("Waiting for approval", substring = true).fetchSemanticsNode().boundsInRoot
        assertTrue("Read the plan before approval", document.bottom <= approval.top)
    }

    @Test fun longPlansRemainFullMarkdownInsteadOfPagedToolSource() {
        val source = "# Long plan\n\n" + "A complete paragraph 中文. ".repeat(1_000) + "\n\n## Last heading"
        assertTrue(source.length > 20_000)
        val block = previewToolCall("long-plan", "exit_plan_mode", input = mapOf("plan" to source))
        val details = DetailsOpener()
        compose.setContent {
            HapiTheme {
                CompositionLocalProvider(LocalChatInspection provides details.actions) {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        ToolCallBlockView(block, null)
                        if (details.opened.isNotEmpty()) ToolCallBody(block.tool, basePath = null)
                    }
                }
            }
        }
        compose.onNodeWithText("Long plan").assertIsDisplayed()
        compose.onNodeWithText("Last heading").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Load more content").assertDoesNotExist()
        // The raw source is in the details, never paged in place of the document.
        compose.onNodeWithText("Source").assertDoesNotExist()
        compose.waitForIdle()
        // (On the header's own title, scrolled back into view: the card's merged node
        // is the whole card, and the centre of a long card is far below the screen.)
        compose.onNodeWithText("Plan proposal", useUnmergedTree = true).performScrollTo().performClick()
        compose.waitUntil(10_000) { details.opened.toList() == listOf("long-plan") }
        // (It is the inspector that pages a long raw source; the card never does.)
        compose.onNodeWithText("Source").performScrollTo().assertIsDisplayed()
    }

    @Test fun ordinaryToolsRemainCollapsedAndMalformedPlanInputStaysAccessible() {
        val block = mutableStateOf(previewToolCall("ordinary", "Bash", input = mapOf("command" to "echo hidden")))
        compose.setContent {
            HapiTheme { Column(Modifier.verticalScroll(rememberScrollState())) { ToolCallBlockView(block.value, null) } }
        }
        compose.onNodeWithText("Source").assertDoesNotExist()
        compose.runOnIdle { block.value = previewToolCall("malformed", "ExitPlanMode", input = mapOf("unexpected" to "retained")) }
        compose.waitUntil(10_000) { compose.onAllNodesWithText("retained", substring = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("retained", substring = true).assertIsDisplayed()
    }

    @Test fun plansReflowAcrossThemeAndFontScaleChanges() {
        val dark = mutableStateOf(false)
        val scale = mutableStateOf(1f)
        val plan = "# 实施计划\n\n- Inspect **input.plan**\n\n| Client | Ready |\n| --- | --- |\n| Android | Yes |\n\n```kotlin\nval ready = true\n```\n\n[Documentation](https://hapi.run)\n\nEnd of plan"
        val block = previewToolCall("theme-plan", "ExitPlanMode", input = mapOf("plan" to plan))
        compose.setContent {
            HapiTheme(darkTheme = dark.value, dynamicColor = false) {
                CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale = scale.value)) {
                    Column(Modifier.verticalScroll(rememberScrollState())) { ToolCallBlockView(block, null) }
                }
            }
        }
        compose.onNodeWithText("实施计划").assertIsDisplayed()
        val normalHeight = compose.onNodeWithText("End of plan").fetchSemanticsNode().boundsInRoot.height
        compose.runOnIdle { dark.value = true }
        compose.onNodeWithText("End of plan").performScrollTo().assertIsDisplayed()
        compose.runOnIdle { scale.value = 2f }
        compose.onNodeWithText("实施计划").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("End of plan").performScrollTo().assertIsDisplayed()
        assertTrue(compose.onNodeWithText("End of plan").fetchSemanticsNode().boundsInRoot.height > normalHeight)
    }
}
