package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.StopNotice
import app.hapi.companion.feature.chat.StopNoticeActions
import app.hapi.companion.feature.chat.StopNoticeFacts
import app.hapi.companion.feature.chat.StopNoticeView
import app.hapi.companion.feature.chat.StopPhase
import app.hapi.companion.feature.chat.stopNoticeFor
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals

/**
 * The notice of a stop over the top of a conversation (web `Toast.tsx` in
 * `ToastContainer.tsx`, `StopNotice.tsx`), against the web's measurements:
 * references `stop-<stage>` shot on a phone 412 wide with the notice at each
 * stage of a stop. A plain page under it; the words are the web's, in English
 * as on the references.
 *
 * Where a line of the body falls is the font's: the web's wraps the "Stopping"
 * body into three lines, Roboto's into two. What is asserted is what does not
 * depend on it — the card's place and width, the padding, where each part
 * starts, and what is anchored to the card's right edge.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class StopNoticeSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private val context: android.content.Context
        get() = androidx.test.core.app.ApplicationProvider.getApplicationContext()

    private fun view(phase: StopPhase, parked: Int, tasks: Int): StopNoticeView =
        stopNoticeFor(StopNoticeFacts(phase, parked, tasks), StopNoticeActions(force = {}, retry = {}, send = {}), context)

    @Test fun stoppingLight() = capture(StopPhase.STOPPING, SpecimenTheme.Light)
    @Test fun stoppingDark() = capture(StopPhase.STOPPING, SpecimenTheme.Dark)
    @Test fun forcingLight() = capture(StopPhase.FORCING, SpecimenTheme.Light)
    @Test fun forcingDark() = capture(StopPhase.FORCING, SpecimenTheme.Dark)
    @Test fun stoppedLight() = capture(StopPhase.STOPPED, SpecimenTheme.Light, parked = 3)
    @Test fun stoppedDark() = capture(StopPhase.STOPPED, SpecimenTheme.Dark, parked = 3)
    @Test fun forcedTasksLight() = capture(StopPhase.FORCED, SpecimenTheme.Light, tasks = 2)
    @Test fun forcedTasksDark() = capture(StopPhase.FORCED, SpecimenTheme.Dark, tasks = 2)
    @Test fun detachedLight() = capture(StopPhase.DETACHED, SpecimenTheme.Light, parked = 3)
    @Test fun detachedDark() = capture(StopPhase.DETACHED, SpecimenTheme.Dark, parked = 3)
    @Test fun failedLight() = capture(StopPhase.FAILED, SpecimenTheme.Light)
    @Test fun failedDark() = capture(StopPhase.FAILED, SpecimenTheme.Dark)

    /** "Stopping", with what it usually takes and "Force stop": where each part of the web's card is. */
    @Test
    fun `a notice sits where the web puts it`() {
        mount(StopPhase.STOPPING)
        // The card: 14 from either edge of a 412 page, 16 under the top, as wide as 384.
        val card = box("stop-notice")
        assertEquals(14.dp, card.left)
        assertEquals(398.dp, card.right)
        assertEquals(16.dp, card.top)
        // Its border and padding: the words start 13 in (the web's 27), the title on the first line.
        val title = box("stop-notice-title")
        assertEquals(27.dp, title.left)
        assertEquals(29.dp, title.top)
        assertEquals(20.dp, title.bottom - title.top)
        // The body: 4 under the title, in lines of 16…
        val body = box("stop-notice-body")
        assertEquals(27.dp, body.left)
        assertEquals(53.dp, body.top)
        // …and the card ends 13 under it (12 and the border): 50 more than what is said —
        // the border, the padding, the title's 20 and the 4 above the body (the web: 98 - 48).
        assertEquals(body.bottom + 13.dp, card.bottom)
        assertEquals(50.dp, card.bottom - card.top - (body.bottom - body.top))
        // The word to press: 24 high at the top right, a gap of 12 after what is said…
        val word = box("stop-notice-word")
        assertEquals(29.dp, word.top)
        assertEquals(24.dp, word.bottom - word.top)
        assertEquals(body.right + 12.dp, word.left)
        assertEquals(text("Force stop").left - 8.dp, word.left)
        assertEquals(text("Force stop").right + 8.dp, word.right)
        // …and the "x" after another gap of 12, ending where the card's padding does
        // (the web: 6.3 wide, 378.7 to 385).
        val close = box("stop-notice-close")
        assertEquals(29.dp, close.top)
        assertEquals(16.dp, close.bottom - close.top)
        assertEquals(385.dp, close.right)
        assertEquals(word.right + 12.dp, close.left)
    }

    /**
     * With nothing more to say ("Stopping for good"): the web's card is 50 tall —
     * its words take 24, the title's 20 and the 4 kept for a body that is not
     * there.
     */
    @Test
    fun `a notice with a title alone is 50 tall`() {
        mount(StopPhase.FORCING)
        assertEquals(DpRect(14.dp, 16.dp, 398.dp, 66.dp), box("stop-notice"))
        assertEquals(DpRect(27.dp, 29.dp, 367.dp, 53.dp), box("stop-notice-words"))
        assertEquals(20.dp, box("stop-notice-title").bottom - box("stop-notice-title").top)
        compose.onAllNodesWithTag("stop-notice-body", useUnmergedTree = true).assertCountEquals(0)
        compose.onAllNodesWithTag("stop-notice-action", useUnmergedTree = true).assertCountEquals(0)
    }

    /** "Could not stop" with "Retry": 50 tall as well — the word's own box is 24, with the padding around it. */
    @Test
    fun `a notice with a word to press and nothing more to say is 50 tall`() {
        mount(StopPhase.FAILED)
        assertEquals(DpRect(14.dp, 16.dp, 398.dp, 66.dp), box("stop-notice"))
        val word = box("stop-notice-word")
        assertEquals(29.dp, word.top)
        assertEquals(24.dp, word.bottom - word.top)
        assertEquals(385.dp, box("stop-notice-close").right)
        assertEquals(box("stop-notice-close").left - 12.dp, word.right)
        // What takes a finger is the notice's whole height beside the words, under its border.
        assertEquals(DpRect(word.left, 16.dp, word.right, 66.dp), box("stop-notice-action"))
    }

    /** "Stopped" with three rows parked: one sentence more under the title and "Send" to press. */
    @Test
    fun `a notice that counts what is parked offers to send it`() {
        mount(StopPhase.STOPPED, parked = 3)
        val card = box("stop-notice")
        val body = box("stop-notice-body")
        assertEquals(53.dp, body.top)
        assertEquals(16.dp, body.bottom - body.top)
        assertEquals(body.bottom + 13.dp, card.bottom)
        compose.onAllNodesWithText("3 in the queue not sent yet.", useUnmergedTree = true).assertCountEquals(1)
        compose.onAllNodesWithText("Send", useUnmergedTree = true).assertCountEquals(1)
        assertEquals(box("stop-notice-close").left - 12.dp, box("stop-notice-word").right)
    }

    private fun capture(phase: StopPhase, theme: SpecimenTheme, parked: Int = 0, tasks: Int = 0) {
        mount(phase, theme, parked, tasks)
        compose.captureSpecimen("stop-notice-" + stage(phase, tasks), theme)
    }

    private fun stage(phase: StopPhase, tasks: Int): String = when (phase) {
        StopPhase.STOPPING -> "stopping"
        StopPhase.FORCING -> "forcing"
        StopPhase.STOPPED -> "stopped"
        StopPhase.FORCED -> if (tasks > 0) "forced-tasks" else "forced"
        StopPhase.DETACHED -> "detached"
        StopPhase.FAILED -> "failed"
    }

    private fun mount(phase: StopPhase, theme: SpecimenTheme = SpecimenTheme.Light, parked: Int = 0, tasks: Int = 0) {
        compose.setContent {
            HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    Page(phase, parked, tasks)
                }
            }
        }
        compose.waitForIdle()
    }

    /** The notice where the chat screen puts it: over everything, under the status bar's inset and 16, centred, 12 from the sides. */
    @Composable
    private fun Page(phase: StopPhase, parked: Int, tasks: Int) {
        Box(Modifier.fillMaxSize()) {
            // The conversation under it: its header's 64, then the last thing said.
            Column(Modifier.fillMaxSize()) {
                Box(Modifier.fillMaxWidth().height(64.dp))
                Text(
                    "The hub is the always-on relay: it stores sessions and messages, fans out SSE events to clients, " +
                        "and forwards permission decisions back to the CLI.",
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp),
                )
            }
            StopNotice(
                view = view(phase, parked, tasks),
                onDismiss = {},
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .statusBarsPadding()
                    .padding(top = 16.dp)
                    .padding(horizontal = 12.dp),
            )
        }
    }

    private fun box(tag: String): DpRect = boxOf(compose.onAllNodesWithTag(tag, useUnmergedTree = true)[0].fetchSemanticsNode())

    private fun text(t: String): DpRect = boxOf(compose.onAllNodesWithText(t, useUnmergedTree = true)[0].fetchSemanticsNode())

    /** In dp, to a hundredth: a pixel is a third of one at 3x, and sums of thirds differ in the last place. */
    private fun boxOf(node: SemanticsNode): DpRect = with(compose.density) {
        fun Float.dp100(): Dp = Dp(kotlin.math.round(this * 100f) / 100f)
        DpRect(
            node.positionInRoot.x.toDp().value.dp100(), node.positionInRoot.y.toDp().value.dp100(),
            (node.positionInRoot.x + node.size.width).toDp().value.dp100(), (node.positionInRoot.y + node.size.height).toDp().value.dp100(),
        )
    }
}
