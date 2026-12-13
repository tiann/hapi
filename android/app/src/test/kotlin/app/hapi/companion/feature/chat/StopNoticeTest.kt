package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.composer.ChatComposer
import app.hapi.companion.feature.chat.composer.ComposerStatus
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * What a finger does to the notice of a stop and to the Stop button while a
 * stop is under way (web `Toast.tsx`: a toast takes itself down as its button
 * is pressed or it is touched, and the composer's abort button `disabled`
 * while `isAborting`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class StopNoticeTest {
    @get:Rule val compose = createComposeRule()

    private fun mountNotice(action: StopNoticeAction?, onDismiss: () -> Unit) {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxSize()) {
                        StopNotice(
                            view = StopNoticeView(title = "Stopping", body = "It usually stops within a second.", action = action, durationMs = null),
                            onDismiss = onDismiss,
                            modifier = Modifier.align(Alignment.TopCenter).padding(top = 16.dp).padding(horizontal = 12.dp),
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the notice's word does what it says, and a touch anywhere else on it closes it`() {
        var forced = 0
        var dismissed = 0
        mountNotice(action = StopNoticeAction("Force stop") { forced += 1 }, onDismiss = { dismissed += 1 })

        compose.onNodeWithTag("stop-notice-action", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(1, forced)
        assertEquals(0, dismissed)

        // The words, the "x", and the card beside them: each closes the notice.
        compose.onNodeWithTag("stop-notice-title", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(1, dismissed)
        compose.onNodeWithTag("stop-notice-close", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(2, dismissed)
        compose.onNodeWithTag("stop-notice-body", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(3, dismissed)
        compose.onNodeWithTag("stop-notice", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(4, dismissed)
        assertEquals(1, forced)
    }

    @Test
    fun `the notice's word reaches a finger past its own height`() {
        var sent = 0
        mountNotice(action = StopNoticeAction("Send") { sent += 1 }, onDismiss = {})
        // The word's own box is 24 high as on the web (for a mouse); what takes a finger is
        // the notice's whole height beside what it says: 12 above the word and 28 under it here.
        val word = compose.onNodeWithTag("stop-notice-word", useUnmergedTree = true).fetchSemanticsNode()
        val top = with(compose.density) { word.positionInRoot.y.toDp() }
        val bottom = with(compose.density) { (word.positionInRoot.y + word.size.height).toDp() }
        val x = with(compose.density) { (word.positionInRoot.x + word.size.width / 2f).toDp() }
        compose.onRoot().performTouchInput { click(Offset(x.toPx(), (top - 8.dp).toPx())) }
        compose.waitForIdle()
        assertEquals(1, sent)
        compose.onRoot().performTouchInput { click(Offset(x.toPx(), (bottom + 20.dp).toPx())) }
        compose.waitForIdle()
        assertEquals(2, sent)
        // Outside the notice's height: nothing there.
        compose.onRoot().performTouchInput { click(Offset(x.toPx(), (top - 16.dp).toPx())) }
        compose.waitForIdle()
        assertEquals(2, sent)
    }

    @Test
    fun `a notice without a word to press only closes`() {
        var dismissed = 0
        mountNotice(action = null, onDismiss = { dismissed += 1 })
        compose.onAllNodesWithTag("stop-notice-action", useUnmergedTree = true).assertCountEquals(0)
        compose.onNodeWithTag("stop-notice", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(1, dismissed)
    }

    /** Whether the composer's Stop button says it is off: the tagged box's child carries the button's own semantics. */
    private fun abortButtonIsDisabled(): Boolean = compose
        .onNodeWithTag("composer-abort", useUnmergedTree = true).fetchSemanticsNode()
        .children.single().config.contains(SemanticsProperties.Disabled)

    @Test
    fun `the Stop button turns a blind eye while a stop is under way`() {
        var aborted = 0
        var aborting by mutableStateOf(true)
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxSize()) {
                        ChatComposer(
                            state = ComposerUiState(text = "", isSending = false, canSteer = true, aborting = aborting),
                            onTextChange = {}, onSend = {}, onSendSteer = {}, onAbort = { aborted += 1 },
                            status = ComposerStatus(thinking = true, effortLabel = "default"),
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
        assertTrue(abortButtonIsDisabled(), "the button is off while a stop is under way")
        compose.onNodeWithTag("composer-abort").performClick()
        compose.waitForIdle()
        assertEquals(0, aborted)

        // The stop is over: the button is back.
        aborting = false
        compose.waitForIdle()
        assertFalse(abortButtonIsDisabled())
        compose.onNodeWithTag("composer-abort").performClick()
        compose.waitForIdle()
        assertEquals(1, aborted)
    }
}
