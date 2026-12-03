package app.hapi.companion.feature.chat.share

import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.assertIsEnabled
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The share dialog against a transcript that keeps changing, as it does
 * while a session is running.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class ShareTurnDialogTest {
    @get:Rule val compose = createComposeRule()

    private fun user(id: String, text: String) =
        UserTextBlock(id, null, 0, null, text, null, null, null, null)

    private fun agent(id: String, text: String) =
        AgentTextBlock(id, null, 0, null, null, null, null, null, text, null)

    @Test fun `block updates while the dialog is open do not restart the preparation`() {
        val question = user("q1", "how do I share a turn?")
        val answer = agent("a1", "tap the image icon")
        var blocks by mutableStateOf<List<VisibleChatBlock>>(listOf(question, answer))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ShareTurnDialog(target = answer, blocks = blocks, info = null, onDismiss = {})
            }
        }

        // The card is rendered off the main thread; the Share button turns
        // on once the preview exists. The result comes back on the main
        // looper, which Robolectric only runs when asked.
        compose.waitUntil(timeoutMillis = 30_000) {
            shadowOf(Looper.getMainLooper()).idle()
            compose.onAllNodes(hasText("Share") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }

        // The session keeps running: the transcript rebuilds its block list
        // with new objects and one more answer. The turn on screen is the
        // one captured when the dialog opened, so nothing is prepared again.
        blocks = listOf(user("q1", "how do I share a turn?"), agent("a1", "tap the image icon"), agent("a2", "streaming more"))
        compose.waitForIdle()

        compose.onNodeWithText("Preparing image…").assertDoesNotExist()
        compose.onNodeWithText("Share").assertIsEnabled()
    }
}
