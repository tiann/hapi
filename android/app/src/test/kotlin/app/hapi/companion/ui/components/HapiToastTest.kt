package app.hapi.companion.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The web's toasts (read off it with `webref/toast-shoot.cjs`, and
 * `lib/toast-context.tsx`, `components/ToastContainer.tsx`): where one stands,
 * how they stack, how long they stay and what takes them down. Where the app
 * is a phone rather than a desktop it departs from the web on purpose: there
 * is no "x" to aim at — the toast is dragged up, like a notification.
 *
 * The web's numbers, on a phone 412 wide: a toast at 14 from the left, 16
 * from the top, 384 wide and 50 tall with nothing under its title (66 with a
 * line there), its title at 27 and 29, a second one at 74.
 *
 * A drag is measured from the card's centre, or from just inside its bottom
 * where it has further to go: far enough past the touch slop of this
 * environment (16dp at 3x, Robolectric's) to be a drag, and — when it is not
 * to take the toast away — short of the distance that would.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class HapiToastTest {
    @get:Rule val compose = createComposeRule()

    /** The web's clock for the toasts, turned by hand: what it has been asked to run, and when. */
    private class FakeTimer : HapiToastTimer {
        private var now = 0L
        private val pending = ArrayList<Pair<Long, () -> Unit>>()

        override fun after(delayMs: Long, action: () -> Unit): () -> Unit {
            val entry = now + delayMs to action
            pending.add(entry)
            return { pending.remove(entry) }
        }

        fun advanceBy(ms: Long) {
            val until = now + ms
            while (true) {
                val next = pending.filter { it.first <= until }.minByOrNull { it.first } ?: break
                pending -= next
                now = next.first
                next.second()
            }
            now = until
        }
    }

    private fun mount(timer: HapiToastTimer? = null): HapiToastHostState {
        val state = HapiToastHostState(timer ?: HapiToastTimer.Main)
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(modifier = Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxSize()) {
                        HapiToastHost(state, Modifier.align(Alignment.TopCenter))
                    }
                }
            }
        }
        compose.waitForIdle()
        return state
    }

    /** In dp, to a hundredth: a pixel is a third of one at 3x. */
    private fun boxOf(node: SemanticsNode): DpRect = with(compose.density) {
        fun Float.dp100() = Dp(kotlin.math.round(this * 100f) / 100f)
        DpRect(
            node.positionInRoot.x.toDp().value.dp100(), node.positionInRoot.y.toDp().value.dp100(),
            (node.positionInRoot.x + node.size.width).toDp().value.dp100(), (node.positionInRoot.y + node.size.height).toDp().value.dp100(),
        )
    }

    private fun box(tag: String) = boxOf(compose.onAllNodesWithTag(tag, useUnmergedTree = true)[0].fetchSemanticsNode())

    private fun up(tag: String) = compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().size

    @Test
    fun `with nothing up the strip draws nothing`() {
        val state = mount()
        compose.onAllNodesWithTag("toast", useUnmergedTree = true).assertCountEquals(0)

        state.show(HapiToastWords(title = "Cancelled"))
        compose.waitForIdle()
        compose.onAllNodesWithTag("toast", useUnmergedTree = true).assertCountEquals(1)
    }

    @Test
    fun `one with nothing under its title stands where the web's does`() {
        val state = mount()
        state.show(HapiToastWords(title = "Cancelled"))
        compose.waitForIdle()

        // As wide as the screen less its 12px margins allow, at most 384: centred, so 14 in on a 412 screen.
        val card = box("toast")
        assertEquals(14.dp, card.left)
        assertEquals(16.dp, card.top)
        assertEquals(384.dp, card.right - card.left)
        assertEquals(50.dp, card.bottom - card.top)
        // The 1px border is inside: the title starts 13 in, and as far down.
        val title = box("toast-title")
        assertEquals(27.dp, title.left)
        assertEquals(29.dp, title.top)
        assertEquals(20.dp, title.bottom - title.top)
        // Nothing under it: the web keeps an empty block there, so the toast is 24 within its padding.
        assertEquals(0, up("toast-body"))
        // No "x": a drag up (or accessibility's dismiss) closes a toast of the strip.
        assertEquals(0, up("toast-close"))
        assertEquals(0, up("toast-action"))
    }

    @Test
    fun `one that says why is taller, with that under its title`() {
        val state = mount()
        state.show(HapiToastWords(title = "Could not cancel — the message is still there", body = "Failed to fetch"))
        compose.waitForIdle()

        assertEquals(66.dp, box("toast").bottom - box("toast").top)
        val body = box("toast-body")
        assertEquals(27.dp, body.left)
        // 4 under the title, as the web's `mt-1`.
        assertEquals(53.dp, body.top)
        assertEquals(16.dp, body.bottom - body.top)
    }

    @Test
    fun `two stand one under another, 8 apart, the first shown on top`() {
        val state = mount()
        state.show(HapiToastWords(title = "Cancelled"))
        state.show(HapiToastWords(title = "Could not cancel — the message is still there", body = "Failed to fetch"))
        compose.waitForIdle()

        val cards = compose.onAllNodesWithTag("toast", useUnmergedTree = true).fetchSemanticsNodes().map { boxOf(it) }
        assertEquals(2, cards.size)
        assertEquals(16.dp, cards[0].top)
        assertEquals(74.dp, cards[1].top, "16 + the first's 50 + 8")
        assertEquals(140.dp, cards[1].bottom, "74 + 66")
        assertEquals("Cancelled", title())
    }

    @Test
    fun `a toast stays six seconds, then goes`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Cancelled"))
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        clock.advanceBy(5_999)
        compose.waitForIdle()
        assertEquals(1, up("toast"), "a moment sooner it is still up")

        clock.advanceBy(2)
        compose.waitForIdle()
        assertEquals(0, up("toast"))
    }

    @Test
    fun `shown again under the same name it takes the other's place, and its time starts over`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Cancelling…", key = "this send"))
        compose.waitForIdle()
        clock.advanceBy(4_000)

        state.show(HapiToastWords(title = "Cancelled", key = "this send"))
        compose.waitForIdle()
        assertEquals(1, up("toast"), "one toast, not a line of them")
        assertEquals(16.dp, box("toast").top)
        assertEquals("Cancelled", title())

        // Six seconds from the second showing — at 4 seconds, so gone at 10 — not from the first.
        clock.advanceBy(5_999)
        compose.waitForIdle()
        assertEquals(1, up("toast"), "a moment sooner it is still up: the first showing's time would have been up at 6")
        clock.advanceBy(1)
        compose.waitForIdle()
        assertEquals(0, up("toast"))
    }

    /** What the first toast up says. */
    private fun title() = compose.onAllNodesWithTag("toast-title", useUnmergedTree = true)[0]
        .fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text].first().text

    @Test
    fun `one shown until it is closed stays past any time, and goes when its name is dismissed`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Stopping", key = "the stop", durationMs = null))
        state.show(HapiToastWords(title = "Cancelled"))
        compose.waitForIdle()
        assertEquals(2, up("toast"))

        clock.advanceBy(60_000)
        compose.waitForIdle()
        assertEquals(1, up("toast"), "the other one went with its time")
        assertEquals("Stopping", title())

        state.dismiss("a name nothing was shown under")
        compose.waitForIdle()
        assertEquals(1, up("toast"))
        state.dismiss("the stop")
        compose.waitForIdle()
        assertEquals(0, up("toast"))
    }

    @Test
    fun `a timer that went off as its toast was shown again takes nothing down`() {
        // A clock that runs what it was asked only when told, after the toast was shown again meanwhile.
        val fired = mutableListOf<() -> Unit>()
        val state = HapiToastHostState(
            HapiToastTimer { _, action ->
                fired.add(action)
                // Not written as a bare block after the call: that would be read as the call's own last argument.
                val cancel: () -> Unit = { fired.remove(action) }
                cancel
            },
        )
        state.show(HapiToastWords(title = "Stopping", key = "the stop"))
        val firstTimer = fired.single()
        state.show(HapiToastWords(title = "Stopped", key = "the stop", durationMs = null))
        assertEquals(1, state.toasts.size)

        firstTimer()
        assertEquals("Stopped", state.toasts.single().words.title, "the old timer's going off takes nothing down")
    }

    @Test
    fun `a deliberate touch on it or its word takes it down - and what the touch did is heard of`() {
        val state = mount()
        var acted = 0
        var touched = 0
        state.show(HapiToastWords(title = "Sent", action = HapiToastAction("Open") { acted += 1 }, onClick = { touched += 1 }))
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        // The word: the toast goes, then the word does what it says.
        compose.onNodeWithTag("toast-action", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(0, up("toast"))
        assertEquals(1, acted)

        // A touch on the card: it goes, and that touch is heard of.
        state.show(HapiToastWords(title = "Sent", onClick = { touched += 1 }))
        compose.waitForIdle()
        compose.onNodeWithTag("toast-title", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(0, up("toast"))
        assertEquals(1, touched)
    }

    @Test
    fun `a drag that starts on the word to press neither presses it nor opens anything`() {
        val state = mount()
        var acted = 0
        var touched = 0
        state.show(HapiToastWords(title = "Sent", action = HapiToastAction("Open") { acted += 1 }, onClick = { touched += 1 }))
        compose.waitForIdle()

        // The word takes a finger over the whole height of the card beside what it says —
        // a drag begun there is still the card's drag, not the word's press.
        compose.onNodeWithTag("toast-action", useUnmergedTree = true).performTouchInput {
            // From just inside the card's bottom: a drag far enough up to clear the touch slop
            // (16dp here) and the dismissal threshold, and still on the screen at the end.
            val fromBottom = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(fromBottom, fromBottom - Offset(0f, 60.dp.toPx()), 250)
        }
        compose.waitForIdle()
        assertEquals(0, acted, "the word is not pressed by a drag")
        assertEquals(0, touched, "nothing is opened either")
        assertEquals(0, up("toast"), "and the toast is taken away all the same")
    }

    @Test
    fun `a touch that has moved is not the touch that opens it - sideways or down`() {
        val state = mount()
        var touched = 0
        state.show(HapiToastWords(title = "Claude needs your input", body = "in session-mc", onClick = { touched += 1 }))
        compose.waitForIdle()

        compose.onNodeWithTag("toast").performTouchInput { swipe(center, center + Offset(40.dp.toPx(), 0f), 250) }
        compose.waitForIdle()
        assertEquals(0, touched, "a drag sideways opens nothing")
        assertEquals(1, up("toast"), "and takes nothing down")
        assertEquals(16.dp, box("toast").top, "the card never moved sideways")

        // Enough upward travel to dismiss if direction were ignored, but the
        // main motion is horizontal. It must not dismiss or navigate.
        compose.onNodeWithTag("toast").performTouchInput {
            val start = Offset(center.x, bottom - 3.dp.toPx())
            swipe(start, start + Offset(92.dp.toPx(), -45.dp.toPx()), 250)
        }
        compose.waitForIdle()
        assertEquals(0, touched)
        assertEquals(1, up("toast"))
        assertEquals(16.dp, box("toast").top)

        compose.onNodeWithTag("toast").performTouchInput { swipe(center, center + Offset(0f, 20.dp.toPx()), 250) }
        compose.waitForIdle()
        assertEquals(0, touched, "a drag down opens nothing either")
        assertEquals(1, up("toast"))
        assertEquals(16.dp, box("toast").top, "the card is held where it was")
    }

    @Test
    fun `a drag straight up takes it away, without opening anything`() {
        val state = mount()
        var touched = 0
        state.show(HapiToastWords(title = "Claude needs your input", body = "in session-mc", onClick = { touched += 1 }))
        compose.waitForIdle()

        compose.onNodeWithTag("toast").performTouchInput {
            // From just inside the card's bottom: a drag far enough up to clear the touch slop
            // (16dp here) and the dismissal threshold of the tallest card, still on the screen.
            val fromBottom = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(fromBottom, fromBottom - Offset(0f, 60.dp.toPx()), 250)
        }
        compose.waitForIdle()
        assertEquals(0, touched, "a drag is not a touch")
        assertEquals(0, up("toast"), "the toast is gone")
    }

    @Test
    fun `a drag that lifts too little neither takes it away nor opens it, and the card comes back`() {
        val state = mount()
        var touched = 0
        state.show(HapiToastWords(title = "Claude needs your input", body = "in session-mc", onClick = { touched += 1 }))
        compose.waitForIdle()

        // Past the touch slop, but under a third of the card lifted.
        compose.onNodeWithTag("toast").performTouchInput { swipe(center, center - Offset(0f, 26.dp.toPx()), 250) }
        compose.waitForIdle()
        assertEquals(0, touched, "a drag that lifted too little still opens nothing")
        assertEquals(1, up("toast"))
        compose.mainClock.advanceTimeBy(1_000)
        compose.waitForIdle()
        assertEquals(16.dp, box("toast").top, "the card came back to where it stands")
    }

    @Test
    fun `dragging one away leaves the other up, on its own time`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Claude needs your input"))
        state.show(HapiToastWords(title = "Task completed"))
        compose.waitForIdle()
        assertEquals(2, up("toast"))

        compose.onAllNodesWithTag("toast", useUnmergedTree = true)[0]
            .performTouchInput {
            // From just inside the card's bottom: a drag far enough up to clear the touch slop
            // (16dp here) and the dismissal threshold of the tallest card, still on the screen.
            val fromBottom = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(fromBottom, fromBottom - Offset(0f, 60.dp.toPx()), 250)
        }
        compose.waitForIdle()
        assertEquals(1, up("toast"), "the second is still up")
        assertEquals("Task completed", title())

        // The six seconds of the second start when it was shown: the first's going has nothing to do with it.
        clock.advanceBy(5_999)
        compose.waitForIdle()
        assertEquals(1, up("toast"))
        clock.advanceBy(2)
        compose.waitForIdle()
        assertEquals(0, up("toast"))
    }

    @Test
    fun `what replaces a toast under the same name starts where it stands - a drag does not carry over`() {
        val state = mount()
        state.show(HapiToastWords(title = "Stopping", key = "the stop", durationMs = null))
        compose.waitForIdle()

        // Lifted, but not enough to be taken away.
        compose.onNodeWithTag("toast").performTouchInput { swipe(center, center - Offset(0f, 26.dp.toPx()), 250) }
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        state.show(HapiToastWords(title = "Stopped", key = "the stop", durationMs = null))
        compose.waitForIdle()
        assertEquals(1, up("toast"))
        assertEquals(16.dp, box("toast").top, "the new one stands in the old one's place, not lifted by its drag")
        assertEquals("Stopped", title())

        // And it is a deliberate touch's target as ever.
        compose.onNodeWithTag("toast-title", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(0, up("toast"), "a fresh card is still taken down by a deliberate touch")
    }

    @Test
    fun `a toast dragged away stops its own time - one shown again under the name is not taken down by it`() {
        val clock = FakeTimer()
        val state = mount(clock)
        state.show(HapiToastWords(title = "Stopping", key = "the stop"))
        compose.waitForIdle()

        compose.onNodeWithTag("toast").performTouchInput {
            // From just inside the card's bottom: a drag far enough up to clear the touch slop
            // (16dp here) and the dismissal threshold of the tallest card, still on the screen.
            val fromBottom = bottomCenter - Offset(0f, 2.dp.toPx())
            swipe(fromBottom, fromBottom - Offset(0f, 60.dp.toPx()), 250)
        }
        compose.waitForIdle()
        assertEquals(0, up("toast"))

        // Its time was up long since: nothing it left behind takes the new one down.
        clock.advanceBy(60_000)
        compose.waitForIdle()
        state.show(HapiToastWords(title = "Stopped", key = "the stop"))
        compose.waitForIdle()
        assertEquals(1, up("toast"))

        clock.advanceBy(5_999)
        compose.waitForIdle()
        assertEquals(1, up("toast"), "a moment sooner it is still up")
        clock.advanceBy(2)
        compose.waitForIdle()
        assertEquals(0, up("toast"))
    }

    @Test
    fun `accessibility can dismiss it without opening anything`() {
        val state = mount()
        var touched = 0
        state.show(HapiToastWords(title = "Claude needs your input", body = "in session-mc", onClick = { touched += 1 }))
        compose.waitForIdle()

        compose.onNodeWithTag("toast").performSemanticsAction(SemanticsActions.Dismiss)
        compose.waitForIdle()
        assertEquals(0, touched, "dismissing is not the touch that opens it")
        assertEquals(0, up("toast"))
    }

    @Test
    fun `a word may be told to leave the toast up - the notice of a stop says the next thing in its place`() {
        val state = mount()
        var forced = 0
        state.show(HapiToastWords(title = "Stopping", key = "the stop", durationMs = null, actionDismisses = false, action = HapiToastAction("Force stop") { forced += 1 }))
        compose.waitForIdle()
        compose.onNodeWithTag("toast-action", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(1, forced)
        assertEquals(1, up("toast"))
    }

    @Test
    fun `dismissAll takes the strip down`() {
        val state = mount()
        state.show(HapiToastWords(title = "One", key = "a"))
        state.show(HapiToastWords(title = "Two"))
        compose.waitForIdle()
        assertEquals(2, up("toast"))

        state.dismissAll()
        compose.waitForIdle()
        assertEquals(0, up("toast"))
        assertTrue(state.toasts.isEmpty())
    }
}
