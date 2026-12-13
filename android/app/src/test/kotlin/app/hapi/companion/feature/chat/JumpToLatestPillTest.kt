package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals

/**
 * The jump-to-latest button's count pill (web `ScrollToBottomButton` with a
 * count): how many rendered rows landed below the reader, in the web's words
 * (`misc.newMessage` — `misc.scrollToBottom`), with the web's 99 cap — and
 * the plain chevron while nothing is unseen.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class JumpToLatestPillTest {
    @get:Rule val compose = createComposeRule()

    /** One content for the whole test; the count is turned by state, as a live transcript would. */
    private fun mount(unseenCount: Int, jumping: Boolean = false, onClick: () -> Unit = {}): androidx.compose.runtime.MutableState<Int> {
        val count = mutableStateOf(unseenCount)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface { JumpToLatestButton(jumping = jumping, onClick = onClick, unseenCount = count.value) }
            }
        }
        compose.waitForIdle()
        return count
    }

    @Test
    fun `the pill says how many rows are new in the web's words and jumps on tap`() {
        var taps = 0
        mount(unseenCount = 3, onClick = { taps += 1 })
        compose.onNodeWithTag("chat-latest-unseen", useUnmergedTree = true).assertExists()
        compose.onNodeWithText("3").assertExists()
        compose.onNodeWithContentDescription("3 new messages — Scroll to bottom").assertExists()
        compose.onNodeWithTag("chat-latest").performClick()
        assertEquals(1, taps)
    }

    @Test
    fun `one new row says the singular, the cap stops counting at 99`() {
        // One state per assertion, set between frames: a live count, not a remount.
        val count = mount(unseenCount = 1)
        compose.onNodeWithContentDescription("1 new message — Scroll to bottom").assertExists()
        compose.runOnUiThread { count.value = 100 }
        compose.waitForIdle()
        // The visible count caps at "99+" (the label keeps the true number, as on the web).
        compose.onNodeWithContentDescription("100 new messages — Scroll to bottom").assertExists()
        compose.onNodeWithText("99+").assertExists()
        compose.onNodeWithText("100").assertDoesNotExist()
    }

    @Test
    fun `while nothing is unseen the button keeps its chevron`() {
        mount(unseenCount = 0)
        compose.onAllNodesWithTag("chat-latest-unseen", useUnmergedTree = true).assertCountEquals(0)
        compose.onNodeWithContentDescription("Scroll to bottom").assertExists()
    }

    @Test
    fun `a jump in flight keeps the button to itself`() {
        mount(unseenCount = 3, jumping = true)
        // The spinner owns the button: no tap, no count.
        compose.onNodeWithTag("chat-latest").assertIsNotEnabled()
        compose.onAllNodesWithTag("chat-latest-unseen", useUnmergedTree = true).assertCountEquals(0)
    }
}
