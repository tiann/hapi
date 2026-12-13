package app.hapi.companion.feature.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.companion.feature.chat.trace.LocalPromptDrawRecorder
import app.hapi.companion.feature.chat.trace.PromptDrawPhase
import app.hapi.companion.feature.chat.trace.PromptDrawReceipt
import app.hapi.companion.feature.chat.trace.PromptDrawRecorder
import app.hapi.companion.feature.chat.trace.PromptDrawRoute
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.UserTextBlock
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class ComposeUserPromptPixelsTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @Test fun threeLinesHaveInkBeforeAndAfterAck() {
        val text = "第一行 Alpha\n第二行 Beta\n第三行 Gamma"
        val pending = UserTextBlock("pending", "three-lines", 1, null, text, null, "sending", null, null)
        val ack = UserTextBlock("echo", "three-lines", 1, null, text, null, "sent", null, null)
        val waiting = ThreadWaitingRow(
            row = QueuedRowUi(pending.id, pending.localId, text, emptyList(), null, canAct = false, canSteer = false, sending = true),
            block = pending, phase = SendPhase.Sending, arrived = false,
        )
        val settled = mutableStateOf(false)
        val receipts = mutableListOf<PromptDrawReceipt>()
        val recorder = PromptDrawRecorder { receipts += it }
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalPromptDrawRecorder provides recorder) {
                    Surface {
                        ChatTranscript(
                            state = ChatUiState(
                                sessionId = "words", header = ChatHeaderUi("Chat", active = true, thinking = false),
                                flavor = null, basePath = null, blocks = if (settled.value) listOf(ack) else emptyList(),
                                permissionOverrides = emptyMap(), hasMore = false, isLoadingOlder = false,
                                isSyncingTail = false, isInitialLoading = false, loadFailed = false,
                                warning = null, tailRevision = 0,
                            ),
                            paging = ChatHistoryPagingState(), jumpToken = 0, jumpingLatest = false,
                            onViewport = { _, _ -> }, onLayout = { _, _ -> }, onRetryHistory = {}, onJumpToLatest = {},
                            waitingRow = if (settled.value) null else waiting,
                        )
                    }
                }
            }
        }

        assertThreeLinesDrawn(dark = false)
        compose.runOnIdle { settled.value = true }
        assertThreeLinesDrawn(dark = false)
        compose.runOnIdle {
            val pendingReceipt = receipts.last { it.phase == PromptDrawPhase.Pending && it.bodyDrawSeen }
            val ackReceipt = receipts.last { it.phase == PromptDrawPhase.Settled && it.bodyDrawSeen }
            assertEquals(pendingReceipt.row, ackReceipt.row)
            for (receipt in listOf(pendingReceipt, ackReceipt)) {
                assertEquals(PromptDrawRoute.Plain, receipt.route)
                assertEquals(3, receipt.lines)
                val clip = checkNotNull(receipt.clippedBodyPx)
                val boxes = checkNotNull(receipt.lineBoxesPx)
                val offset = checkNotNull(receipt.bodyOffsetPx)
                val body = checkNotNull(receipt.bodyPx)
                assertTrue("Text placement must fit inside the measured bubble", offset.x >= -1 && offset.y >= -1 &&
                    offset.x + body.width <= receipt.bubblePx.width + 1 &&
                    offset.y + body.height <= receipt.bubblePx.height + 1)
                assertTrue("Line boxes must lie within the visible text region", boxes.top >= clip.top - 1 &&
                    boxes.bottom <= clip.bottom + 1)
                assertTrue("Logs must not include the actual prompt or local id",
                    "Alpha" !in receipt.toLogLine() && "three-lines" !in receipt.toLogLine())
            }
        }
    }

    @Test fun threeLinesHaveInkInFailedSendAtLargeFontWithRtlLayout() {
        val text = "第一行\nHi 🙂\nمرحبا"
        compose.setContent {
            HapiTheme(darkTheme = true, dynamicColor = false) {
                val density = LocalDensity.current.density
                CompositionLocalProvider(
                    LocalDensity provides Density(density, fontScale = 1.5f),
                    LocalLayoutDirection provides LayoutDirection.Rtl,
                ) {
                    Surface {
                        Box(Modifier.width(180.dp)) {
                            UserTextBlockView(UserTextBlock("failed", "local", 1, null, text, null, "failed", null, null))
                        }
                    }
                }
            }
        }
        assertThreeLinesDrawn(dark = true)
    }

    @Test fun plainAndAnnotatedPathsPaintIdenticallyWhenSearchDoesNotMatch() {
        val text = "第一行 Alpha\nHi 🙂 Beta\nمرحبا Gamma"
        val block = UserTextBlock("echo", "local", 1, null, text, null, "sent", null, null)
        val search = mutableStateOf<SearchMatchTarget?>(null)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(app.hapi.companion.feature.chat.blocks.LocalSearchMatch provides search.value) {
                    Surface { UserTextBlockView(block) }
                }
            }
        }
        val node = compose.onNodeWithTag("chat-user-prompt-plain", useUnmergedTree = true)
        val beforeBounds = node.fetchSemanticsNode().boundsInRoot
        val before = node.captureToImage().toPixelMap()
        compose.runOnIdle { search.value = SearchMatchTarget("no such word") }
        val after = node.captureToImage().toPixelMap()
        assertEquals(beforeBounds, node.fetchSemanticsNode().boundsInRoot)
        assertEquals(before.width, after.width)
        assertEquals(before.height, after.height)
        for (y in 0 until before.height) for (x in 0 until before.width) {
            assertEquals("same paint at ($x,$y)", before[x, y], after[x, y])
        }
        compose.runOnIdle { search.value = SearchMatchTarget("Beta") }
        val matched = node.captureToImage().toPixelMap()
        assertEquals(beforeBounds, node.fetchSemanticsNode().boundsInRoot)
        assertTrue("a real search match must still paint the highlight", (0 until matched.height).any { y ->
            (0 until matched.width).any { x -> after[x, y] != matched[x, y] }
        })
        assertThreeLinesDrawn(dark = false)
    }

    @Test fun markdownReceiptReportsRouteAndBoundsButNotNativeLineBoxes() {
        val receipts = mutableListOf<PromptDrawReceipt>()
        val recorder = PromptDrawRecorder { receipts += it }
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalPromptDrawRecorder provides recorder) {
                    UserTextBlockView(UserTextBlock("echo", "local", 1, null, "**Rich prompt**", null, "sent", null, null))
                }
            }
        }
        compose.onNodeWithTag("chat-user-prompt-markdown", useUnmergedTree = true).assertExists()
        compose.runOnIdle {
            val receipt = receipts.last { it.bodyDrawSeen }
            assertEquals(PromptDrawRoute.Markdown, receipt.route)
            assertEquals(null, receipt.lines)
            assertEquals(null, receipt.lineBoxesPx)
            assertTrue(checkNotNull(receipt.bodyPx).height > 0)
        }
    }

    private fun assertThreeLinesDrawn(dark: Boolean) {
        val node = compose.onNodeWithTag("chat-user-prompt-plain", useUnmergedTree = true)
        val bounds = node.fetchSemanticsNode().boundsInRoot
        val bubble = compose.onNodeWithTag("chat-user-bubble", useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        assertTrue("prompt lies inside its bubble: $bounds vs $bubble", bounds.left >= bubble.left &&
            bounds.right <= bubble.right && bounds.top >= bubble.top && bounds.bottom <= bubble.bottom)
        val pixels = node.captureToImage().toPixelMap()
        assertTrue(pixels.width > 0 && pixels.height >= 3)
        for (line in 0..2) {
            val ink = (line * pixels.height / 3 until (line + 1) * pixels.height / 3).sumOf { y ->
                (0 until pixels.width).count { x ->
                    pixels[x, y].let { it.alpha > 0.7f && (if (dark) it.luminance() > 0.55f else it.luminance() < 0.25f) }
                }
            }
            assertTrue("line ${line + 1}: $ink ink pixels", ink > 4)
        }
    }
}
