package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.feature.chat.blocks.ToolCallBody
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Rule
import org.junit.Test

@OptIn(ExperimentalTestApi::class)
class ToolSourceJsonTest {
    @get:Rule val compose = createComposeRule()

    // Expanding Source prepares the input and answers JSON off-main in the same
    // frame. Each expansion must publish both; a lost update left one missing.
    @Test fun everySourceExpansionShowsBothJsonBlocks() {
        val input = HapiJson.parseToJsonElement("""{"questions":[{"id":"target","question":"Choose a target","options":[{"label":"staging"},{"label":"production"}]}]}""")
        val tool = mutableStateOf(ChatToolCall(id = "question", name = "request_user_input", state = "completed", input = input,
            createdAt = 0, description = null, result = JsonPrimitive("duplicate result"),
            permission = ToolPermission(id = "reply", status = "approved", presence = emptySet(),
                answers = HapiJson.parseToJsonElement("""{"target":{"answers":["staging","user_note: after tests"]}}"""))))
        compose.setContent {
            HapiTheme { Column(Modifier.verticalScroll(rememberScrollState())) { ToolCallBody(tool.value, basePath = null) } }
        }
        compose.waitUntil("completed questions and answers appear", 10_000) { compose.onAllNodesWithText("Questions & Answers").fetchSemanticsNodes().isNotEmpty() }
        repeat(10) { round ->
            compose.onNodeWithText("Source").performScrollTo().performClick()
            compose.waitUntil("input JSON appears in round $round", 10_000) { compose.onAllNodesWithText("\"questions\"", substring = true).fetchSemanticsNodes().isNotEmpty() }
            compose.waitUntil("answers JSON appears in round $round", 10_000) { compose.onAllNodesWithText("\"answers\"", substring = true).fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText("Source").performScrollTo().performClick()
            compose.waitUntil("source collapses in round $round", 10_000) { compose.onAllNodesWithText("Input").fetchSemanticsNodes().isEmpty() }
        }
    }
}
