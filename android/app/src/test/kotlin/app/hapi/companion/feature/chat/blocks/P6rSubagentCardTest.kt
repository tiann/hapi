package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.layout.Box
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolState
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6r A — the card itself: a Task's header carries the model its subagent ran
 * under (web `ToolCard.tsx`'s badge) and, under it, the last three calls it made
 * with a "+N more" for the rest (web `renderTaskSummary`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class P6rSubagentCardTest {
    @get:Rule val compose = createComposeRule()

    private fun child(id: String, model: String? = null): ToolCallBlock = ToolCallBlock(
        id = id,
        localId = null,
        createdAt = 0,
        invokedAt = null,
        model = model,
        tool = ChatToolCall(
            id = id,
            name = "Read",
            state = ToolState.COMPLETED,
            input = buildJsonObject { put("file_path", JsonPrimitive("/repo/$id.kt")) },
            createdAt = 0,
            description = null,
        ),
        children = emptyList(),
        meta = null,
    )

    private fun task(children: List<ToolCallBlock>): ToolCallBlock = ToolCallBlock(
        id = "task",
        localId = null,
        createdAt = 0,
        invokedAt = null,
        tool = ChatToolCall(
            id = "task",
            name = "Task",
            state = ToolState.RUNNING,
            input = buildJsonObject { put("description", JsonPrimitive("look around the repo")) },
            createdAt = 0,
            description = null,
        ),
        children = children,
        meta = null,
    )

    private fun mount(block: ToolCallBlock) {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background) {
                    Box {
                        ToolCallBlockView(block, basePath = "/repo", modifier = Modifier)
                    }
                }
            }
        }
    }

    @Test
    fun `a subagent card lists the last three calls and how many it left out`() {
        mount(task((1..5).map { child("t$it") }))
        compose.onNodeWithTag("tool-subagent-peek").assertIsDisplayed()
        compose.onAllNodesWithTag("tool-subagent-peek-row-t1", useUnmergedTree = true).assertCountEquals(0)
        compose.onNodeWithTag("tool-subagent-peek-row-t3", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("tool-subagent-peek-row-t5", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("(+2 more)").assertIsDisplayed()
    }

    @Test
    fun `the card names the model its subagent ran under`() {
        mount(task(listOf(child("t1", model = "claude-sonnet-4-5-20250929"), child("t2"))))
        compose.onNodeWithTag("tool-subagent-model", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("Sonnet 4.5").assertIsDisplayed()
        compose.onNodeWithText("(+0 more)").assertDoesNotExist()
    }

    @Test
    fun `an ordinary tool card has neither a peek nor a model badge`() {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background) {
                    Box {
                        ToolCallBlockView(
                            ToolCallBlock(
                                id = "b1",
                                localId = null,
                                createdAt = 0,
                                invokedAt = null,
                                tool = ChatToolCall(
                                    id = "b1", name = "Bash", state = ToolState.COMPLETED,
                                    input = buildJsonObject { put("command", JsonPrimitive("ls")) },
                                    createdAt = 0, description = null,
                                ),
                                children = listOf(child("kid")),
                                meta = null,
                            ),
                            basePath = null,
                            modifier = Modifier,
                        )
                    }
                }
            }
        }
        compose.onNodeWithTag("tool-subagent-peek").assertDoesNotExist()
        compose.onNodeWithTag("tool-subagent-model").assertDoesNotExist()
    }
}
