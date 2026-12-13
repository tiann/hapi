package app.hapi.companion.specimens

import android.content.Context
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ChatInteractions
import app.hapi.companion.feature.chat.ComposerSendError
import app.hapi.companion.feature.chat.ComposerSendErrorLine
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.composer.ChatComposer
import app.hapi.companion.feature.chat.composer.ComposerStatus
import app.hapi.companion.feature.chat.LocalComposerSendError
import app.hapi.companion.feature.chat.ResumeFailure
import app.hapi.companion.feature.chat.SendErrorWords
import app.hapi.companion.feature.chat.words
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.ReadingColumn
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlin.math.abs
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The composer's line about a send it could not make (web `HappyComposer.tsx`,
 * `data-testid="composer-send-error"`), paired with the web's shots in
 * `web-ref-usage/zh-CN-light/resume-*.png`, and its box measured as the web's
 * was (412 wide): the line 12 from either side, 388 wide; `px-3 py-2` round one
 * 14/20 line — 36 tall; 8 above the composer's card (`mb-2`), which then has a
 * 1px `red-500` ring.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class ComposerSendErrorSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private val unavailable = ResumeFailure.Unavailable
    private val inactive = ResumeFailure.SessionInactive

    @Test fun lineLight() = show("composer-send-error-line", SpecimenTheme.Light, ComposerSendError(SendErrorWords.Resume(unavailable), reopen = false))
    @Test fun lineDark() = show("composer-send-error-line", SpecimenTheme.Dark, ComposerSendError(SendErrorWords.Resume(unavailable), reopen = false))
    @Test fun lineWithReopenLight() = show("composer-send-error-reopen", SpecimenTheme.Light, ComposerSendError(SendErrorWords.Resume(inactive), reopen = true))

    /** A sentence that takes two lines: the web's line was 56 tall then (`restore-notlive-post.styles.json`: [12, 751, 388, 56]). */
    private val twoLines = "The session could not be resumed because its machine is offline, so the message was not sent."
    @Test fun lineTwoLinesLight() = show("composer-send-error-line-two-lines", SpecimenTheme.Light, ComposerSendError(SendErrorWords.Own(twoLines), reopen = false))

    private fun show(name: String, theme: SpecimenTheme, error: ComposerSendError) {
        compose.setContent {
            Specimen(theme, margins = 0.dp) {
                // The composer strip as the web's is (`px-3 pt-2 pb-3`): the line 12 from either side, 8 under the strip's top.
                Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp).testTag("strip")) {
                    ComposerSendErrorLine(
                        error = error,
                        onReopen = if (error.reopen) ({}) else null,
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.captureSpecimen(name, theme)
    }

    /** The web's box (`resume-nomachine.styles.json`, 412 wide): the line at [12, 771, 388, 36]. */
    @Test
    fun `the line is the web's box`() {
        mount(SpecimenTheme.Light, ComposerSendError(SendErrorWords.Resume(unavailable), reopen = false))
        compose.waitForIdle()
        val line = tag("composer-send-error")
        assertClose(12.dp, line.left, "12 from the left: the strip's px-3")
        assertClose(388.dp, line.right - line.left, "388 wide")
        assertClose(36.dp, line.height(), "8 + a 14/20 line + 8")
        val words = compose.onNodeWithText("这个会话现在无法恢复，消息还没发出。稍后再试。", useUnmergedTree = true).fetchSemanticsNode().rect()
        assertClose(24.dp, words.left, "the words 12 in (px-3)")
        assertClose(364.dp, words.right - words.left, "as wide as the line's content")
        assertClose(8.dp, words.top - line.top, "8 under the line's top")
        assertClose(20.dp, words.height(), "one whole 20px line")
    }

    /** Web `sendError ? 'ring-1 ring-red-500'`: the action on the line is `px-2 py-1 text-xs font-medium` in `red-700` on a `red-300` border (`resume-session-inactive`'s box: 66 × 26). */
    @Test
    fun `the line's Reopen is the web's small outlined word`() {
        mount(SpecimenTheme.Light, ComposerSendError(SendErrorWords.Resume(inactive), reopen = true))
        compose.waitForIdle()
        val line = tag("composer-send-error")
        // With an action the line is taller: the web's [12, 765, 388, 42] (`resume-unavailable.png` shot on the older web build — the session-inactive case).
        assertClose(42.dp, line.height(), "a 26px action in an 8 + 26 + 8 line")
        val action = tag("composer-send-error-action")
        assertClose(26.dp, action.height(), "4 + a 16px line + 4")
        // Its right edge at the end of the line's content (the web's: 322 + 66 = 388 on a 412 screen); its width is its word's.
        assertClose(388.dp, action.right, "at the end of the line's content")
        assertTrue(action.right - action.left in 50.dp..80.dp, "about as wide as its word: ${action.right - action.left}")
        compose.onNodeWithText("重新打开", useUnmergedTree = true).assertIsDisplayed()
    }

    @Test fun `the reopen action stays visible but is disabled until the request settles`() {
        val pending = mutableStateOf(false)
        var reopenCount = 0
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                ComposerSendErrorLine(
                    error = ComposerSendError(SendErrorWords.Resume(inactive), reopen = true),
                    reopenPending = pending.value,
                    onReopen = { reopenCount++; pending.value = true },
                )
            }
        }
        val action = compose.onNodeWithTag("composer-send-error-action", useUnmergedTree = true)
        action.assertIsDisplayed().assertIsEnabled().performClick()
        action.assertIsDisplayed().assertIsNotEnabled()
        compose.onNodeWithText("此会话已归档。请先重新打开再发送消息。", useUnmergedTree = true).assertIsDisplayed()
        compose.runOnIdle {
            assertEquals(1, reopenCount)
            pending.value = false
        }
        action.assertIsEnabled()
    }

    /**
     * The strip as the screen stacks it (web `restore-notlive-post.png`, 412 wide): the composer's status line
     * [12, 729, 388, 22], the line under it [12, 751, 388, 56], 8, the card with its red ring [12, 815, 388, 88].
     */
    @Test
    fun stripLight() {
        mountStrip()
        compose.waitForIdle()
        compose.captureSpecimen("composer-send-error-strip", SpecimenTheme.Light)

        val line = tag("composer-send-error")
        // P7b: the wire's `default` is a word now, in the reader's language —
        // this fixture runs in Chinese, so the status line's end says 默认.
        val effortWord = ApplicationProvider.getApplicationContext<Context>().getString(R.string.chat_status_effort_default)
        val effort = compose.onNodeWithText(effortWord, useUnmergedTree = true).fetchSemanticsNode().rect()
        // The status line's own 4 under its words (`pb-1`: the web's row is [12, 729, 388, 22] round 16px words), then the line.
        assertTrue(abs((line.top - effort.bottom).value - 4f) <= 1.5f, "the status line's 4 under its words, then the line: ${effort.bottom} → ${line.top}")
        val field = compose.onNodeWithText("wake up", useUnmergedTree = true).fetchSemanticsNode().rect()
        assertTrue(field.top - line.bottom >= 8.dp, "the card, with its text, is under the line and its 8: ${line.bottom} → ${field.top}")
    }

    /**
     * The ring and the gap under the line as the web's are (the same shot, a column through the
     * line and the card's send button): the line, **7 white, 1 red outside the card's edge**, 88
     * of card, the ring again. A `Modifier.border` would sit the other side of that edge and
     * take a pixel of the card.
     */
    @Test
    fun `the card's ring is outside its edge, 8 under the line`() {
        mountStrip()
        compose.waitForIdle()
        val strip = compose.pixelsOf(assertNotNull(stripView), "strip")
        val column = IntArray(strip.height) { strip.getPixel(360 * 3, it) }  // x = 360dp: in the line past its words, in the card's send button
        fun kind(argb: Int): String {
            val r = android.graphics.Color.red(argb); val g = android.graphics.Color.green(argb); val b = android.graphics.Color.blue(argb)
            return when {
                r >= 250 && g >= 250 && b >= 250 -> "white"
                r >= 240 && g <= 75 && b <= 85 -> "red"
                else -> "card"
            }
        }
        val runs = ArrayList<Pair<String, Int>>()
        for (argb in column) {
            val k = kind(argb)
            val last = runs.lastOrNull()
            if (last != null && last.first == k) runs[runs.size - 1] = k to last.second + 1 else runs += k to 1
        }
        val said = runs.joinToString(" ") { "${it.first}${it.second}" }
        // From the top: the strip's own padding, the status line's label (the column crosses its words), then the line —
        // 56dp of `subtle-bg`, which to this eye is the card's grey — and after it what is measured.
        val lineAt = runs.indexOfFirst { it.first == "card" && it.second in 165..171 }
        assertTrue(lineAt >= 0, "the line, 56dp tall: $said")
        val after = runs.drop(lineAt + 1)
        assertTrue(after.getOrNull(0)?.let { it.first == "white" && it.second in 20..22 } == true, "7dp of white under the line: $said")
        assertTrue(after.getOrNull(1)?.let { it.first == "red" && it.second in 2..4 } == true, "the 1dp ring, outside the card: $said")
        // The card runs to its ring again, whatever is drawn in it (the send button stands in this column; drawn into the
        // test's bitmap it shows a hairline where its two rows meet).
        val cardRuns = after.drop(2).takeWhile { it.first != "red" }
        assertTrue(cardRuns.sumOf { it.second } in 262..266, "the card whole, 88dp: $said")
        val ringBottom = after.drop(2 + cardRuns.size).firstOrNull()
        assertTrue(ringBottom?.let { it.first == "red" && it.second in 2..4 } == true, "the ring under the card: $said")
        assertTrue(after.getOrNull(3 + cardRuns.size)?.let { it.first == "white" && it.second >= 9 } == true, "the strip's 12 under the card: $said")
    }

    private var stripView: android.view.View? = null

    /** The composer strip as the screen stacks it: 12 at either side, the card under a line about a send it could not make. */
    private fun mountStrip() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 0.dp) {
                ReadingColumn(horizontal = 12.dp) {
                    Box(Modifier.testTag("strip")) {
                        stripView = androidx.compose.ui.platform.LocalView.current
                        CompositionLocalProvider(LocalComposerSendError provides true) {
                            ChatComposer(
                                state = ComposerUiState(text = "wake up", isSending = false, canSteer = false),
                                onTextChange = {},
                                onSend = {},
                                onSendSteer = {},
                                onAbort = {},
                                // Something at the status line's end, as the screen's has: the
                                // effort default, which P7b draws in the reader's language.
                                status = ComposerStatus(effortLabel = "default"),
                                aboveCard = { ComposerSendErrorLine(error = ComposerSendError(SendErrorWords.Own(twoLines), reopen = false)) },
                            )
                        }
                    }
                }
            }
        }
    }

    /** The web's two-line line (`restore-notlive-post.png`, 412 wide): [12, 751, 388, 56] — 8 + two 14/20 lines + 8. */
    @Test
    fun `a sentence of two lines makes a line of 56`() {
        mount(SpecimenTheme.Light, ComposerSendError(SendErrorWords.Own(twoLines), reopen = false))
        compose.waitForIdle()
        val line = tag("composer-send-error")
        assertClose(388.dp, line.right - line.left, "388 wide")
        assertClose(56.dp, line.height(), "8 + 20 + 20 + 8")
        val words = compose.onNodeWithText(twoLines, useUnmergedTree = true).fetchSemanticsNode().rect()
        assertClose(40.dp, words.height(), "two whole 20px lines")
    }

    /** In the app's language here (zh-CN): what the error said, else the page's `chat.sendError.fallback`. */
    @Test
    fun `the line's words are the page's`() {
        val context = androidx.test.core.app.ApplicationProvider.getApplicationContext<android.content.Context>()
        assertEquals("消息未能发送。请修改后重试。", SendErrorWords.Own("").words(context))
        assertEquals("连接被重置", SendErrorWords.Own(" 连接被重置 ").words(context))
        assertEquals("这个会话现在无法恢复，消息还没发出。稍后再试。", SendErrorWords.Resume(unavailable).words(context))
    }

    private fun mount(theme: SpecimenTheme, error: ComposerSendError) {
        compose.setContent {
            Specimen(theme, margins = 0.dp) {
                Box(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
                    ComposerSendErrorLine(error = error, onReopen = if (error.reopen) ({}) else null)
                }
            }
        }
    }

    private fun tag(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun assertClose(expected: Dp, actual: Dp, message: String) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.height() = bottom - top

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }
}
