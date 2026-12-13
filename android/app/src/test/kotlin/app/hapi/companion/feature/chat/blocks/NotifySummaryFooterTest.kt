package app.hapi.companion.feature.chat.blocks

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.feature.chat.ChatInteractions
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.AgentTextBlock
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class NotifySummaryFooterTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val block = AgentTextBlock(
        id = "msg-1",
        localId = null,
        createdAt = 1_700_000_000_000L,
        invokedAt = null,
        text = "Implemented the fix.\n\nAGENT_NOTIFY_SUMMARY {\"status\":\"done\",\"summary\":\"All checks passed\",\"action\":\"Merge PR\"}",
        meta = null,
    )

    @Test
    fun `strips raw trailer and hides footer when showSessionSummaryInChat is false`() {
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(
                    LocalChatInteractions provides ChatInteractions(
                        flavor = "claude",
                        permissionOverrides = emptyMap(),
                        resolvePermission = { _, _ -> },
                        retryFailedMessage = {},
                        showSessionSummaryInChat = false,
                    ),
                ) {
                    AgentTextBlockView(block)
                }
            }
        }
        composeRule.onNodeWithText("Implemented the fix.", substring = true).assertIsDisplayed()
        composeRule.onNodeWithTag("notify-summary-footer").assertDoesNotExist()
        composeRule.onNodeWithText("AGENT_NOTIFY_SUMMARY", substring = true).assertDoesNotExist()
    }

    @Test
    fun `renders NotifySummaryFooter when showSessionSummaryInChat is true`() {
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(
                    LocalChatInteractions provides ChatInteractions(
                        flavor = "claude",
                        permissionOverrides = emptyMap(),
                        resolvePermission = { _, _ -> },
                        retryFailedMessage = {},
                        showSessionSummaryInChat = true,
                    ),
                ) {
                    AgentTextBlockView(block)
                }
            }
        }
        composeRule.onNodeWithText("Implemented the fix.", substring = true).assertIsDisplayed()
        composeRule.onNodeWithTag("notify-summary-footer").assertIsDisplayed()
        composeRule.onNodeWithText("All checks passed").assertIsDisplayed()
        composeRule.onNodeWithText("→ Merge PR").assertIsDisplayed()
        composeRule.onNodeWithText("AGENT_NOTIFY_SUMMARY", substring = true).assertDoesNotExist()
    }
}
