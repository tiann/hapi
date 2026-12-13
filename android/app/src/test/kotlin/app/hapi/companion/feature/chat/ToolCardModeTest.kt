package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.ToolCardDisplayMode
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupingOptions
import app.hapi.protocol.chat.buildVisibleChatBlocks
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class ToolCardModeTest {
    @get:Rule val compose = createComposeRule()

    @Test fun `a classified group survives rendering and reacts to the exploration fold default`() {
        val settings = mutableStateOf(ChatSettings(toolCardDisplayMode = ToolCardDisplayMode.COMPACT, toolCardsCollapsed = true))
        val tools = listOf(exploration("one"), exploration("two"))
        fun groupOf(value: ChatSettings) = buildVisibleChatBlocks(
            tools,
            ToolGroupingOptions(
                hasMoreMessages = false,
                groupingMode = toolGroupingModeOf(value.toolCardDisplayMode),
                codexExplorationCollapsed = value.toolCardsCollapsed,
            ),
        ).single() as ToolGroupBlock
        val groupTag = "tool-group-header-${groupOf(settings.value).id}"
        val projection = TranscriptProjection()

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val value = settings.value
                val group = remember(value) { projection.project(listOf(groupOf(value))).single() }
                CompositionLocalProvider(LocalChatSettings provides value) { ChatBlockCard(group, basePath = "/repo") }
            }
        }

        val member = compose.onNodeWithTag("tool-group-row-one", useUnmergedTree = true)
        compose.onNodeWithTag(groupTag).assertExists()
        member.assertDoesNotExist()
        compose.runOnIdle { settings.value = settings.value.copy(toolCardsCollapsed = false) }
        member.assertExists()
        compose.runOnIdle { settings.value = settings.value.copy(toolCardDisplayMode = ToolCardDisplayMode.DETAILED) }
        member.assertExists()
        compose.onNodeWithTag(groupTag).performClick()
        member.assertDoesNotExist()

        // Grouped mode uses an ordinary group regardless of the exploration setting.
        compose.runOnIdle { settings.value = settings.value.copy(toolCardDisplayMode = ToolCardDisplayMode.GROUPED) }
        member.assertDoesNotExist()
        val groupedTag = "tool-group-header-${groupOf(settings.value).id}"
        compose.onNodeWithTag(groupedTag).assertExists()
        compose.onNodeWithText("└").assertDoesNotExist()
    }

    @Test fun `only detailed mode keeps standalone terminal output inline and no mode hides the plan`() {
        val settings = mutableStateOf(ChatSettings(toolCardsCollapsed = true))
        val terminal = previewToolCall("shell", "Bash", input = mapOf("command" to "printf whatever"))
        val output = "output from the tool"
        terminal.tool = terminal.tool.copy(result = JsonPrimitive(output))
        val plan = previewToolCall("proposal", "ExitPlanMode", input = mapOf("plan" to "Read this proposal"))
        val projection = TranscriptProjection()

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val value = settings.value
                val blocks = remember(value) {
                    projection.project(listOf(terminal, plan), detailedTerminal = value.toolCardDisplayMode == ToolCardDisplayMode.DETAILED)
                }
                CompositionLocalProvider(LocalChatSettings provides value) {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        blocks.forEach { ChatBlockCard(it, basePath = "/repo") }
                    }
                }
            }
        }

        compose.onNodeWithText("Read this proposal").assertExists()
        compose.onNodeWithText(output).assertDoesNotExist()
        compose.runOnIdle { settings.value = settings.value.copy(toolCardDisplayMode = ToolCardDisplayMode.COMPACT) }
        compose.onNodeWithText("Read this proposal").assertExists()
        compose.onNodeWithText(output).assertDoesNotExist()
        compose.runOnIdle { settings.value = settings.value.copy(toolCardDisplayMode = ToolCardDisplayMode.DETAILED) }
        compose.waitUntil(5_000) { compose.onAllNodesWithText(output, substring = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Read this proposal").assertExists()
    }

    private fun exploration(id: String) = previewToolCall(id, "CodexBash").apply {
        tool = tool.copy(input = JsonObject(mapOf(
            "command" to JsonPrimitive("cat $id.txt"),
            "command_actions" to JsonArray(listOf(JsonObject(mapOf(
                "type" to JsonPrimitive("read"),
                "command" to JsonPrimitive("cat $id.txt"),
                "name" to JsonPrimitive("$id.txt"),
                "path" to JsonPrimitive("/repo/$id.txt"),
            )))),
        )))
    }
}
