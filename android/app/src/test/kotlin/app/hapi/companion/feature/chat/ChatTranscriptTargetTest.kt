package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupingOptions
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.buildVisibleChatBlocks
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ChatTranscriptTargetTest {
    @get:Rule val compose = createComposeRule()

    private val listState = LazyListState()
    private val state = mutableStateOf(thread(emptyList()))
    private val target = mutableStateOf<String?>(null)
    private val pending = mutableStateOf(true)
    private val height = mutableStateOf(420.dp)
    private val jump = mutableStateOf(0L)
    private val consumed = AtomicInteger()
    private var following = true

    @Test
    fun `a late target centers when it enters the window and never follows a new tail`() {
        mount(rows(40..79), "m-23")
        // Wrong-window rows are measured for the locator, but the cold surface is still the skeleton.
        compose.onNodeWithTag("chat-skeleton").assertIsDisplayed()
        compose.runOnIdle {
            assertFalse(following)
            assertTrue(listState.canScrollForward)
            assertEquals(0, consumed.get())
            state.value = state.value.copy(blocks = rows(0..79), historyVersion = 1, messagesVersion = 1)
        }
        compose.waitForIdle()
        awaitLocate()
        compose.waitForIdle()
        assertCentered()
        compose.onNodeWithTag("chat-skeleton").assertDoesNotExist()

        // A later layout change gets one correction without another consumption.
        compose.runOnIdle { height.value = 340.dp }
        assertCentered()
        compose.runOnIdle {
            state.value = state.value.copy(blocks = state.value.blocks + rows(80..83), messagesVersion = 2)
        }
        assertCentered()
        compose.runOnIdle { assertFalse(following) }

        compose.runOnIdle {
            target.value = null
            jump.value++
        }
        located().assertDoesNotExist()
        compose.runOnIdle { assertFalse(listState.canScrollForward) }
    }

    @Test
    fun `an initially folded group opens before its member is centered and a drag cancels recentering`() {
        val tools = (1..12).map { i -> previewToolCall("child-$i", "Read", input = mapOf("file_path" to "file-$i.txt")) }
        val group = buildVisibleChatBlocks(tools, ToolGroupingOptions(hasMoreMessages = false)).single() as ToolGroupBlock
        assertFalse(group.defaultOpen)
        mount(rows(0..24) + group + rows(25..79), tools.last().id, ready = false)
        // The VM can resolve the raw ID to that same physical block ID later.
        compose.runOnIdle {
            assertEquals(0, consumed.get())
            pending.value = true
        }
        compose.waitForIdle()
        awaitLocate()
        compose.onNodeWithTag("tool-group-row-${tools.last().id}", useUnmergedTree = true).assertIsDisplayed()
        assertCentered()

        compose.onNodeWithTag("chat-transcript").performTouchInput {
            swipe(start = center, end = center + Offset(0f, 64.dp.toPx()), durationMillis = 500)
        }
        val displaced = centerDelta()
        assertTrue(displaced > 12.dp.value, "the finger moved the target down: $displaced dp")
        compose.runOnIdle { height.value = 380.dp }
        assertTrue(centerDelta() > 12.dp.value, "resize must not undo the reader's drag")
        compose.runOnIdle { assertEquals(1, consumed.get()) }
    }

    private fun mount(blocks: List<VisibleChatBlock>, id: String, ready: Boolean = true) {
        state.value = thread(blocks)
        target.value = id
        pending.value = ready
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Box(Modifier.fillMaxSize()) {
                    ChatTranscript(
                        state = state.value,
                        paging = ChatHistoryPagingState(),
                        jumpToken = jump.value,
                        jumpingLatest = false,
                        onViewport = { value, _ -> following = value },
                        onLayout = { _, _ -> },
                        onRetryHistory = {},
                        onJumpToLatest = {},
                        modifier = Modifier.height(height.value),
                        listState = listState,
                        targetMessageId = target.value,
                        targetVersion = 1,
                        targetScrollPending = pending.value,
                        onTargetConsumed = { consumed.incrementAndGet(); pending.value = false },
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun awaitLocate() = compose.waitUntil(5_000) { consumed.get() == 1 }

    private fun located() = compose.onNodeWithTag("chat-located-card", useUnmergedTree = true)

    private fun centerDelta(): Float {
        val viewport = compose.onNodeWithTag("chat-transcript").fetchSemanticsNode().boundsInRoot
        val card = located().assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        return with(compose.density) { (card.center.y - viewport.center.y).toDp().value }
    }

    private fun assertCentered() {
        val delta = centerDelta()
        assertTrue(abs(delta) <= 3f, "target is $delta dp away from viewport center")
    }

    private fun rows(range: IntRange) = range.map { i ->
        AgentTextBlock(
            id = "m-$i", localId = null, createdAt = i.toLong(), invokedAt = i.toLong(),
            text = "Reply $i. " + "Continue with the transcript. ".repeat(6), meta = null,
        )
    }

    private fun thread(blocks: List<VisibleChatBlock>) = ChatUiState(
        sessionId = "locate-test", header = ChatHeaderUi("Conversation", active = true, thinking = false),
        flavor = null, basePath = null, blocks = blocks, permissionOverrides = emptyMap(),
        hasMore = false, isLoadingOlder = false, isSyncingTail = false, isInitialLoading = false,
        loadFailed = false, warning = null, tailRevision = 0,
    )
}
