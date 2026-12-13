package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasProgressBarRangeInfo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.UserTextBlock
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7c: what a conversation draws while its first page is on its way.
 *
 * Not a spinner, and not the web's grey bars either: the shapes this app is about
 * to draw — an assistant paragraph, a tool card, the reader's own bubble on the
 * right, a code block with a header of its own — in the places it will draw them.
 * The reader's eye is already where the first row will land, the page does not
 * jump when the rows arrive, and nothing fades, turns or pulses.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ChatSkeletonTest {

    @get:Rule val compose = createComposeRule()

    private fun unmerged(tag: String) =
        compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot

    /** The test density's pixel size of [dp] — the assertions above are in px. */
    private fun near(expected: Float, actual: Float, why: String) {
        assertTrue(Math.abs(expected - actual) <= 2f, "$why: expected ${expected}px but was ${actual}px")
    }

    private fun px(dp: Float): Float = with(density) { dp.dp.toPx() }

    private var density = Density(1f)

    private fun mount() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                density = LocalDensity.current
                Surface { Box(Modifier.fillMaxSize()) { ChatSkeleton() } }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the placeholder draws the page's shapes, not a spinner`() {
        mount()
        compose.onNodeWithTag("chat-skeleton").assertExists()
        // No indeterminate progress anywhere in it: this is a page settling, not a
        // wait with a wheel on it.
        assertEquals(
            0,
            compose.onAllNodes(hasProgressBarRangeInfo(ProgressBarRangeInfo.Indeterminate))
                .fetchSemanticsNodes().size,
        )
    }

    @Test
    fun `it is one accessibility node, and it says what is happening`() {
        mount()
        val node = compose.onNodeWithTag("chat-skeleton").fetchSemanticsNode()
        val label = node.config.getOrNull(SemanticsProperties.ContentDescription).orEmpty()
        assertTrue(label.isNotEmpty(), "a reader is told the page is loading")
        assertTrue(label.any { it.isNotBlank() }, "…in words: $label")
    }

    @Test
    fun `the shapes sit where the real page puts them`() {
        mount()
        // The skeleton's semantics are merged into one node (it is one label), so
        // its shapes are read from the unmerged tree.
        val page = compose.onNodeWithTag("chat-skeleton").fetchSemanticsNode().boundsInRoot
        val lines = unmerged("chat-skeleton-lines")
        val card = unmerged("chat-skeleton-card")
        val bubble = unmerged("chat-skeleton-bubble")
        val code = unmerged("chat-skeleton-code")

        // The transcript's own box (web `p-3`): 12dp at either side, the first
        // message 12dp under the top.
        near(px(12f), lines.left - page.left, "12dp in from the left")
        near(px(12f), lines.top - page.top, "12dp under the top")
        // A card and a code block run the full width of that box.
        near(page.width - px(24f), card.width, "the tool card fills the box")
        near(page.width - px(24f), code.width, "the code block fills the box")
        // The reader's own message is a bubble on the right, two thirds wide.
        near(page.right - px(12f), bubble.right, "the user bubble ends at the box's end")
        near((page.width - px(24f)) * 0.66f, bubble.width, "…and is two thirds of it wide")
        // Reading order, top to bottom: lines, card, bubble, code, lines.
        assertTrue(lines.bottom <= card.top && card.bottom <= bubble.top && bubble.bottom <= code.top)
    }

    @Test
    fun `nothing in it moves`() {
        compose.mainClock.autoAdvance = false
        mount()
        val first = compose.onNodeWithTag("chat-skeleton").fetchSemanticsNode().size
        compose.mainClock.advanceTimeBy(2_000)
        val later = compose.onNodeWithTag("chat-skeleton").fetchSemanticsNode().size
        // The skeleton is present on its first layout and does not reflow.
        assertEquals(first, later)
        assertTrue(first.height > 0)
    }

    @Test
    fun `pending text has its own space below the cold skeleton`() {
        val text = "Restored pending prompt"
        val waiting = ThreadWaitingRow(
            row = QueuedRowUi(
                id = "local", localId = "local", text = text, attachmentNames = emptyList(), scheduledAt = null,
                canAct = false, canSteer = false, sending = false, canStopSend = false,
            ),
            block = UserTextBlock(
                id = "local", localId = "local", createdAt = 1, invokedAt = null, text = text,
                attachments = null, status = null, originalText = null, meta = null,
            ),
            phase = SendPhase.Waiting,
            arrived = false,
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    ChatOpeningPlaceholder(waiting, ChatHeaderUi("Test", active = true, thinking = false), null)
                }
            }
        }
        compose.onNodeWithText(text, useUnmergedTree = true).assertIsDisplayed()
        val skeleton = compose.onNodeWithTag("chat-skeleton").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val prompt = unmerged("chat-waiting-row")
        assertTrue(skeleton.height > 0 && prompt.height > 0 && skeleton.bottom <= prompt.top)
    }

}
