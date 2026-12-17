package app.hapi.companion.feature.chat

import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextReplacement
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ConversationOutlineItem
import app.hapi.protocol.chat.EMPTY_OUTLINE_LABEL
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The outline's strings follow the UI language, including the placeholder for
 * a user message that carries nothing but whitespace: the model marks it with
 * a fixed sentinel, the sheet shows — and searches — the localized wording.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h640dp-xxhdpi")
class OutlinePanelTest {
    @get:Rule val compose = createComposeRule()

    private fun entry(id: String, label: String) = ConversationOutlineItem(
        id = "outline:user-text:$id",
        targetBlockId = id,
        label = label,
        createdAt = 1000,
    )

    private fun setPanel(items: List<ConversationOutlineItem>) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                OutlinePanel(
                    items = items,
                    hasMore = false,
                    loadingMore = false,
                    onLoadMore = {},
                    onSelect = {},
                    onDismiss = {},
                )
            }
        }
    }

    @Test
    fun `a message without text is labelled and found in the UI language`() {
        setPanel(listOf(entry("m1", EMPTY_OUTLINE_LABEL), entry("m2", "Fix the flaky test")))
        compose.waitForIdle()
        compose.onNodeWithText("空消息").assertExists("the sentinel is shown in the UI language")
        compose.onNodeWithText("Empty message").assertDoesNotExist()
        compose.onNodeWithText("Fix the flaky test").assertExists()

        // Searching for the localized wording finds that row (the query itself is the second node).
        compose.onNode(hasSetTextAction()).performTextReplacement("空消息")
        compose.waitForIdle()
        compose.onAllNodesWithText("空消息").assertCountEquals(2)
        compose.onNodeWithText("Fix the flaky test").assertDoesNotExist()
    }
}
