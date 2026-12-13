package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import java.util.Collections
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6o: the transcript's half of forward paging (web `HappyThread`'s
 * `requestForwardPageRef` + its short-window rAF effect). A window that stops
 * short of the head must ask for the next page when its own bottom is reached
 * or when it renders shorter than the viewport — the two moments the web
 * wires — and it must not report that bottom as the live tail.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ChatTranscriptNewerTest {
    @get:Rule val compose = createComposeRule()

    private val listState = LazyListState()
    // The reader is in history mode (a search jump landed mid-conversation),
    // so entry does not snap the list to the window's bottom.
    private val reading = TranscriptReadingState(followsTail = false)
    private val state = mutableStateOf(thread(emptyList()))
    private val height = mutableStateOf(520.dp)
    private val jump = mutableStateOf(0L)
    private val target = mutableStateOf<String?>(null)
    private val requested = Collections.synchronizedList(mutableListOf<String?>())
    private var following = true

    @Test
    fun `a window shorter than the viewport asks for the next page and never reports the tail`() {
        mount(rows(1..2), hasMoreNewer = true)
        compose.waitUntil(5_000) { requested.isNotEmpty() }
        // The topmost visible row is the anchor the page's old-end trim must
        // not take away.
        assertEquals("m-1", requested.first())
        assertEquals(false, following, "the end of the loaded rows is not the end of the conversation")
        assertEquals(1, requested.size)
    }

    @Test
    fun `ending an unresolved locate rechecks a short window without changing its versions`() {
        target.value = "raw-id-not-in-window"
        mount(rows(1..2), hasMoreNewer = true)
        assertEquals(0, requested.size)
        compose.runOnIdle { target.value = null }
        compose.waitForIdle()
        assertEquals(listOf("m-1"), requested.toList())
    }

    @Test
    fun `a page in flight is not asked for twice`() {
        mount(rows(1..2), hasMoreNewer = true, isLoadingOlder = true)
        compose.waitForIdle()
        assertEquals(0, requested.size)
        compose.runOnIdle {
            state.value = state.value.copy(isLoadingOlder = false, historyVersion = 1)
        }
        compose.waitForIdle()
        compose.waitUntil(5_000) { requested.isNotEmpty() }
        assertEquals(1, requested.size)
    }

    @Test
    fun `reaching the bottom of a longer window asks once per applied page`() {
        mount(rows(1..80), hasMoreNewer = true)
        compose.waitForIdle()
        // The window opens at its top: nothing to ask for yet.
        assertEquals(0, requested.size)

        compose.runOnIdle {
            // Scrolling the list to its end is the reader's ask (a drag does
            // not follow the tail while the gap is open).
            listState.requestScrollToItem(80, Int.MAX_VALUE)
        }
        compose.waitForIdle()
        compose.waitUntil(5_000) { requested.isNotEmpty() }
        assertEquals(1, requested.size)
        assertEquals(false, following)

        // The page lands: the window is taller now, the reader is no longer at
        // its bottom, so nothing more is asked until they reach it again.
        compose.runOnIdle {
            state.value = state.value.copy(
                blocks = state.value.blocks + rows(81..100),
                historyVersion = 1,
                messagesVersion = 1,
            )
        }
        compose.waitForIdle()
        assertEquals(1, requested.size)

        compose.runOnIdle { listState.requestScrollToItem(100, Int.MAX_VALUE) }
        compose.waitForIdle()
        compose.waitUntil(5_000) { requested.size == 2 }
        assertEquals(false, following)
    }

    @Test
    fun `a live tail never asks for a forward page`() {
        mount(rows(1..2), hasMoreNewer = false, followsTail = true)
        compose.waitForIdle()
        assertTrue(requested.isEmpty())
        assertEquals(true, following)
    }

    private fun mount(
        blocks: List<VisibleChatBlock>,
        hasMoreNewer: Boolean,
        isLoadingOlder: Boolean = false,
        followsTail: Boolean = false,
    ) {
        reading.followsTail = followsTail
        state.value = thread(blocks, hasMoreNewer = hasMoreNewer, isLoadingOlder = isLoadingOlder)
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
                        onLoadNewer = { anchor -> requested.add(anchor) },
                        modifier = Modifier.height(height.value),
                        listState = listState,
                        readingState = reading,
                        targetMessageId = target.value,
                        targetScrollPending = false,
                        locatingMessage = target.value != null,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun rows(range: IntRange) = range.map { i ->
        AgentTextBlock(
            id = "m-$i", localId = null, createdAt = i.toLong(), invokedAt = i.toLong(),
            text = "Reply $i. " + "Continue with the transcript. ".repeat(6), meta = null,
        )
    }

    private fun thread(
        blocks: List<VisibleChatBlock>,
        hasMoreNewer: Boolean = false,
        isLoadingOlder: Boolean = false,
    ) = ChatUiState(
        sessionId = "newer-test", header = ChatHeaderUi("Conversation", active = true, thinking = false),
        flavor = null, basePath = null, blocks = blocks, permissionOverrides = emptyMap(),
        hasMore = hasMoreNewer, hasMoreNewer = hasMoreNewer, isLoadingOlder = isLoadingOlder,
        isSyncingTail = false, isInitialLoading = false, loadFailed = false, warning = null, tailRevision = 0,
    )
}
