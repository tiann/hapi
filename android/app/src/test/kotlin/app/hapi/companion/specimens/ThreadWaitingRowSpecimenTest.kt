package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ChatInteractions
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.QueuedRowUi
import app.hapi.companion.feature.chat.SendLineSurface
import app.hapi.companion.feature.chat.SendPhase
import app.hapi.companion.feature.chat.UserSendLine
import app.hapi.companion.feature.chat.WaitingRowActions
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.UserTextBlock
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsEnabled
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The line under a prompt the agent does not have yet, in the thread (web
 * `PendingUserMessage`, `UserSendState.tsx`), against the web's measurements.
 * References shot on a phone 412 wide with the row where it stood:
 * `pending-sending` (a message on its way to a free agent), `pending-idle-tab`
 * (one parked, in a session that is offline), `pending-failed` (a send
 * that failed) and `pending-stalled` (a send with no answer for ten
 * seconds: said to be not sent while its request is still out). Fake data,
 * no hub; the words are the web's, in English as on it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ThreadWaitingRowSpecimenTest {
    @get:Rule val compose = createComposeRule()

    /** The web's rows stood this far down the page; the stage puts them at the same place. */
    private val sendingTop = 249.dp
    private val parkedTop = 345.dp
    private val failedTop = 297.dp
    private val stalledTop = 680.5.dp

    private fun waitingRow(parked: Boolean = false) = QueuedRowUi(
        id = "srv-1", localId = "l-1", text = TEXT, attachmentNames = emptyList(), scheduledAt = null,
        // On its way, the hub has not echoed it yet: nothing can be done with it at the hub, but
        // its request is this device's to stop (web `canStopSend`), so ✎ and ✕ are live.
        canAct = parked, canStopSend = !parked, canSteer = false, canDeliverNow = parked, indeterminate = false,
        parked = parked, resumeToSend = parked, sending = !parked, canBeParked = parked,
    )

    private fun block(status: String? = null) = UserTextBlock(
        id = "srv-1", localId = "l-1", createdAt = 0, invokedAt = null, text = TEXT,
        attachments = null, status = status, originalText = null, meta = null,
    )

    @Test fun sendingLight() = captureWaiting("thread-waiting-sending", SpecimenTheme.Light, parked = false)
    @Test fun sendingDark() = captureWaiting("thread-waiting-sending", SpecimenTheme.Dark, parked = false)
    @Test fun parkedLight() = captureWaiting("thread-waiting-parked", SpecimenTheme.Light, parked = true)
    @Test fun parkedDark() = captureWaiting("thread-waiting-parked", SpecimenTheme.Dark, parked = true)
    @Test fun failedLight() = captureFailed("thread-send-failed", SpecimenTheme.Light)
    @Test fun failedDark() = captureFailed("thread-send-failed", SpecimenTheme.Dark)
    @Test fun stalledLight() = captureStalled("thread-send-stalled", SpecimenTheme.Light)
    @Test fun stalledDark() = captureStalled("thread-send-stalled", SpecimenTheme.Dark)

    /** On its way: a spinner and "Sending…" at the start of the line, ✎ and ✕ at its end, overhanging it above and below. */
    @Test
    fun `a message on its way sits where the web puts it`() {
        mountWaiting(SpecimenTheme.Light, parked = false)

        // The bubble: the web's is 68 tall — 10, a line of text, 4, the 16px line, 10 — and ends 12 short of the edge.
        val bubble = box("chat-user-bubble")
        assertEquals(400.dp, bubble.right)
        assertEquals(249.dp, bubble.top)
        assertEquals(317.dp, bubble.bottom)
        // The line under the text, as wide as the bubble is inside.
        val line = box("user-send-line")
        assertEquals(bubble.left + 16.dp, line.left)
        assertEquals(384.dp, line.right)
        assertEquals(291.dp, line.top)
        assertEquals(307.dp, line.bottom)
        // What can be done starts a gap after what is said of it.
        assertEquals(314.dp - 8.dp, box("pending-row-edit").left - 8.dp)
        // A 12px spinner, then 6 on, the words.
        val spinner = box("send-spinner")
        assertEquals(line.left, spinner.left)
        assertEquals(293.dp, spinner.top)
        assertEquals(12.dp, spinner.right - spinner.left)
        assertEquals(12.dp, spinner.bottom - spinner.top)
        assertEquals(line.left + 18.dp, text("Sending…").left)
        assertEquals(291.dp, text("Sending…").top)
        // The buttons stand on the 16px line and reach 32: 8 over it at either end, the last at the line's end.
        val edit = box("pending-row-edit")
        assertEquals(314.dp, edit.left)
        assertEquals(283.dp, edit.top)
        assertEquals(32.dp, edit.bottom - edit.top)
        val cancel = box("pending-row-cancel")
        assertEquals(352.dp, cancel.left)
        assertEquals(283.dp, cancel.top)
        assertEquals(384.dp, cancel.right)
        // Live while the send is on its wire, as the web's are: it stops the request there.
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).assertIsEnabled()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).assertIsEnabled()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).assertContentDescriptionEquals("Cancel sending")
    }

    /** Parked: the bubble grows to its 92% for the line, the clock for the spinner, and "Resume and send" in words before ✎. */
    @Test
    fun `a parked row says so in words and offers its send in words`() {
        mountWaiting(SpecimenTheme.Light, parked = true)

        // Grown for its line, up to 92% of the row's 388 (where the web's, in its
        // wider font, stops); how far exactly is the font's.
        val bubble = box("chat-user-bubble")
        assertEquals(400.dp, bubble.right)
        assertEquals(345.dp, bubble.top)
        assertEquals(413.dp, bubble.bottom)
        assertTrue(bubble.left <= 400.dp - 300.dp, "the bubble grew for its line: ${bubble.right - bubble.left}")
        val line = box("user-send-line")
        assertEquals(bubble.left + 16.dp, line.left)
        assertEquals(384.dp, line.right)
        assertEquals(387.dp, line.top)
        val clock = box("send-status-icon")
        assertEquals(line.left, clock.left)
        assertEquals(388.dp, clock.top)
        assertEquals(14.dp, clock.right - clock.left)
        assertEquals(line.left + 20.dp, text("Stopped. Not sent yet").left)
        assertEquals(387.dp, text("Stopped. Not sent yet").top)
        // The word button keeps the icon buttons' height and overhang; it ends 6 before the ✎.
        val send = box("pending-row-parked-send")
        assertEquals(379.dp, send.top)
        assertEquals(32.dp, send.bottom - send.top)
        assertEquals(308.dp, send.right)
        // The words give way first: they end a gap short of what can be done.
        assertTrue(text("Stopped. Not sent yet").right <= send.left - 8.dp)
        assertEquals(314.dp, box("pending-row-edit").left)
        assertEquals(379.dp, box("pending-row-edit").top)
        assertEquals(352.dp, box("pending-row-cancel").left)
        // No arrow and no spinner on a parked row.
        compose.onNodeWithTag("pending-row-deliver-now", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("send-spinner", useUnmergedTree = true).assertDoesNotExist()
    }

    /** A send that failed: the failure's mark and colour, why, a way to say it again, and the way to be rid of it. */
    @Test
    fun `a failed send says so under its text in red with a retry`() {
        mountFailed(SpecimenTheme.Light)

        val bubble = box("chat-user-bubble")
        assertEquals(400.dp, bubble.right)
        assertEquals(297.dp, bubble.top)
        assertEquals(365.dp, bubble.bottom)
        val line = box("user-send-line")
        assertEquals(bubble.left + 16.dp, line.left)
        assertEquals(384.dp, line.right)
        assertEquals(339.dp, line.top)
        // What is said of it ends a gap short of what can be done.
        assertEquals(306.dp, box("send-retry").right)
        assertEquals(339.dp, box("send-retry").top)
        // 6 on from where the words end (where they end is the font's).
        assertEquals(box("user-send-words").right + 6.dp, box("send-retry").left)
        assertEquals(line.left, box("send-status-icon").left)
        assertEquals(340.dp, box("send-status-icon").top)
        // The mark is 14, the gap 6: the words start 20 in.
        assertEquals(line.left + 20.dp, text("Not sent · Failed to fetch").left)
        assertEquals(314.dp, box("pending-row-edit").left)
        assertEquals(331.dp, box("pending-row-edit").top)
        assertEquals(352.dp, box("pending-row-cancel").left)
        assertEquals(331.dp, box("pending-row-cancel").top)
    }

    private fun captureWaiting(name: String, theme: SpecimenTheme, parked: Boolean) {
        mountWaiting(theme, parked)
        compose.captureSpecimen(name, theme)
    }

    private fun captureFailed(name: String, theme: SpecimenTheme) {
        mountFailed(theme)
        compose.captureSpecimen(name, theme)
    }

    private fun captureStalled(name: String, theme: SpecimenTheme) {
        mountFailed(theme, reason = null, top = stalledTop)
        compose.captureSpecimen(name, theme)
    }

    /**
     * A send with no answer for ten seconds (web `SEND_WATCHDOG_MS`; reference `pending-stalled`): the failed
     * row as ever, saying only that it was not sent — the request is still out — with the way to say it again.
     */
    @Test
    fun `a send with no answer yet says only that it was not sent, and offers to say it again`() {
        mountFailed(SpecimenTheme.Light, reason = null, top = stalledTop)

        // No wider than its text this time: what is said of it is short, and fits inside with room to spare
        // (the web's: its words end at 269, Retry at 303.7, and the buttons only at 314). The web's row stands
        // at 680.5, half a pixel off a 3x grid: where this one lands is within a third of a dp of that.
        val bubble = box("chat-user-bubble")
        assertEquals(400.dp, bubble.right)
        assertTrue(kotlin.math.abs(bubble.top.value - 680.5f) < 0.34f, "bubble top ${bubble.top}")
        assertEquals(68.dp, bubble.bottom - bubble.top)
        val line = box("user-send-line")
        assertEquals(bubble.left + 16.dp, line.left)
        assertEquals(384.dp, line.right)
        assertEquals(bubble.top + 42.dp, line.top)
        // The mark is 14, the gap 6: the words start 20 in, and there is nothing after them.
        assertEquals(line.left, box("send-status-icon").left)
        assertEquals(bubble.top + 43.dp, box("send-status-icon").top)
        assertEquals(line.left + 20.dp, text("Not sent").left)
        assertEquals(line.top, text("Not sent").top)
        compose.onAllNodesWithText(" · ", substring = true, useUnmergedTree = true).assertCountEquals(0)
        // 6 on from where the words end (where they end is the font's), a gap of 8 at least before what can be
        // done, and that at the line's end.
        assertEquals(box("user-send-words").right + 6.dp, box("send-retry").left)
        assertEquals(line.top, box("send-retry").top)
        assertTrue(box("send-retry").right <= 314.dp - 8.dp, "Retry ends ${box("send-retry").right}")
        assertEquals(314.dp, box("pending-row-edit").left)
        assertEquals(line.top - 8.dp, box("pending-row-edit").top)
        assertEquals(352.dp, box("pending-row-cancel").left)
        assertEquals(line.top - 8.dp, box("pending-row-cancel").top)
        compose.onNodeWithTag("send-retry", useUnmergedTree = true).assertIsEnabled()
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).assertIsEnabled()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true)
            .assertIsEnabled()
            .assertContentDescriptionEquals("Remove this message")
    }

    private fun mountWaiting(theme: SpecimenTheme, parked: Boolean) {
        val row = waitingRow(parked)
        val phase = if (parked) SendPhase.Parked else SendPhase.Sending
        compose.setContent {
            Page(theme, if (parked) parkedTop else sendingTop) {
                WaitingBubble(row, block(status = if (parked) null else "sending"), phase)
            }
        }
        compose.waitForIdle()
    }

    /** A failed row as the web references have them: `pending-failed` (the request never reached the hub, which said why) or `pending-stalled` ([reason] null: no answer yet, so nothing is said of why). */
    private fun mountFailed(theme: SpecimenTheme, reason: String? = "Failed to fetch", top: Dp = failedTop) {
        val interactions = ChatInteractions(
            flavor = "claude", permissionOverrides = emptyMap(), resolvePermission = { _, _ -> }, retryFailedMessage = {},
            sendFailures = kotlinx.coroutines.flow.MutableStateFlow(reason?.let { mapOf("l-1" to it) } ?: emptyMap()),
        )
        compose.setContent {
            CompositionLocalProvider(LocalChatInteractions provides interactions) {
                Page(theme, top) {
                    UserTextBlockView(block(status = "failed"), modifier = Modifier.fillMaxWidth().testTag("chat-waiting-row"))
                }
            }
        }
        compose.waitForIdle()
    }

    @Composable
    private fun WaitingBubble(row: QueuedRowUi, block: UserTextBlock, phase: SendPhase) {
        UserTextBlockView(
            block = block,
            modifier = Modifier.fillMaxWidth().testTag("chat-waiting-row"),
            sendLine = {
                UserSendLine(phase = phase, surface = SendLineSurface.Bubble) {
                    WaitingRowActions(row, SendLineSurface.Bubble, onSteer = {}, onDeliverNow = {}, onRetry = {}, onEdit = {}, onCancel = {})
                }
            },
        )
    }

    /** The page as the web reference has it: the header 64 tall, the row where it stood, in the thread's 12px margin. */
    @Composable
    private fun Page(theme: SpecimenTheme, top: Dp, content: @Composable () -> Unit) {
        HapiTheme(darkTheme = theme.dark, dynamicColor = false, oled = theme.oled) {
            Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                Column(Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxWidth().height(64.dp))
                    Spacer(Modifier.height(top - 64.dp))
                    app.hapi.companion.ui.theme.ReadingColumn(horizontal = 12.dp) { content() }
                }
            }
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

    private companion object {
        const val TEXT = "Also add the missing tests"
    }
}
