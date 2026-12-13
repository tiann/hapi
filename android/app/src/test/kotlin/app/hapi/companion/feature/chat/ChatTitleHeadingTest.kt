package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The conversation's title is the page's one heading (P6h, E): a screen
 * reader — and TalkBack's heading navigation — reads the chat screen as the
 * session named in its bar, rather than as a run of unlabelled text.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ChatTitleHeadingTest {
    @get:Rule val compose = createComposeRule()

    private val isHeading = SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)

    @Test
    fun `the title is a heading`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    ChatTitle(
                        header = ChatHeaderUi(title = "Make-up session", active = true, thinking = false),
                        reconnecting = false,
                        retry = {},
                    )
                }
            }
        }
        compose.waitForIdle()

        compose.onNodeWithTag("chat-title-heading").assert(isHeading)
        compose.onNodeWithText("Make-up session").assert(isHeading)
        // The line under it is ordinary text: one heading, not a stack of them.
        assertEquals(1, compose.onAllNodes(isHeading).fetchSemanticsNodes().size)
    }
}
