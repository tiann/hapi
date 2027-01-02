package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.ToolCallBlockView
import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.chat.ToolState
import org.junit.Rule
import org.junit.Test

class TerminalApprovalTest {
    @get:Rule val compose = createComposeRule()

    @Test fun pendingCommandWrapsEvenWithDefaultWrapOff() {
        val command = "echo " + "x".repeat(240) + "\ngit push"
        val block = previewToolCall(
            "garden", "Bash", ToolState.PENDING, mapOf("command" to command),
            ToolPermission(id = "p", status = "pending", presence = setOf("id", "status")),
        )
        compose.setContent {
            HapiTheme {
                Column(Modifier.width(320.dp).verticalScroll(rememberScrollState())) {
                    ToolCallBlockView(block, null)
                }
            }
        }
        compose.onNodeWithText(command).assertHeightIsAtLeast(100.dp)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.onNodeWithContentDescription(context.getString(R.string.code_wrap_enable)).assertDoesNotExist()
        compose.onNodeWithContentDescription(context.getString(R.string.code_wrap_disable)).assertDoesNotExist()
    }
}
