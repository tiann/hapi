package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.onAllNodesWithTag
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7b: arriving at a session names the page. On a phone the header's title takes
 * the focus, so a screen reader lands on the conversation's name instead of
 * wherever the framework last was, and the page says what it is — "Session page"
 * — through a *polite* live region, which waits its turn instead of interrupting.
 *
 * A wide screen is untouched: there the title shares the bar with the whole
 * metadata row, and nothing about entering the page should move the reader.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ChatPageAnnouncementTest {
    @get:Rule val compose = createComposeRule()

    private fun mount(wide: Boolean) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    ChatHeader(
                        header = ChatHeaderUi(title = "Make-up session", active = true, thinking = false),
                        reconnecting = false,
                        onBack = {},
                        onRetry = {},
                        wide = wide,
                        actions = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the phone title takes the focus on arrival`() {
        mount(wide = false)
        compose.onNodeWithTag("chat-title-heading").assertIsFocused()
    }

    @Test
    fun `the page announces itself politely as a session page`() {
        mount(wide = false)
        compose.onNodeWithTag("chat-page-announcement", useUnmergedTree = true)
            .assert(IsPoliteLiveRegion)
            .assert(HasPageLabel)
        // One announcement, one node: the heading keeps its own text (the
        // session's name) and speaks only that when focus reads it.
        assertEquals(1, compose.onAllNodesWithTag("chat-page-announcement").fetchSemanticsNodes().size)
    }

    @Test
    fun `a wide header is left alone`() {
        mount(wide = true)
        compose.onNodeWithTag("chat-title-heading").assertIsNotFocused()
        assertEquals(0, compose.onAllNodesWithTag("chat-page-announcement").fetchSemanticsNodes().size)
    }

    private companion object {
        val IsPoliteLiveRegion =
            SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, LiveRegionMode.Polite)
        val HasPageLabel =
            SemanticsMatcher.expectValue(SemanticsProperties.ContentDescription, listOf("Session page"))
    }
}
