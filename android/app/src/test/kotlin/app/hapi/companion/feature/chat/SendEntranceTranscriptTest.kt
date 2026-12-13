package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.Surface
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Compare the actual bubble and footer footprints throughout a send, not just the final frame. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SendEntranceTranscriptTest {
    @get:Rule val compose = createComposeRule()

    private val rendered = mutableStateOf(thread(0))
    private val waiting = mutableStateOf(WaitingModel(null, emptyList()))
    private val list = LazyListState()
    private var menusOpened = 0

    private fun thread(turns: Int) = ChatUiState(
        sessionId = "s", header = ChatHeaderUi("T", active = true, thinking = false), flavor = "claude", basePath = null,
        blocks = (0 until turns).map { i ->
            AgentTextBlock("a$i", null, i.toLong(), i.toLong(), text = "Answer $i. " +
                "This long conversation keeps enough content above the viewport for real scroll tests. ".repeat(5), meta = null)
        },
        permissionOverrides = emptyMap(), hasMore = false, isLoadingOlder = false, isSyncingTail = false,
        isInitialLoading = false, loadFailed = false, warning = null, tailRevision = 0,
    )

    private fun pending(id: String) = ThreadWaitingRow(
        QueuedRowUi(id = id, localId = LOCAL, text = TEXT, attachmentNames = emptyList(), scheduledAt = null,
            canAct = id != LOCAL, canSteer = false, sending = id == LOCAL, canStopSend = id == LOCAL),
        block(id, status = "sending"), SendPhase.Sending, arrived = id == LOCAL,
    )

    private fun block(id: String, invokedAt: Long? = null, status: String? = null) = UserTextBlock(
        id = id, localId = LOCAL, createdAt = 1, invokedAt = invokedAt, text = TEXT,
        attachments = null, status = status, originalText = null, meta = null,
    )

    private fun mount(turns: Int) {
        rendered.value = thread(turns)
        compose.setContent {
            val handoff = remember { ThreadWaitingHandoff() }
            val state = rendered.value
            val outstanding = waiting.value
            val row = handoff.select(outstanding, state.messagesVersion, state.blocks.map { it.transcriptKey }.toSet())
            SideEffect { handoff.commit(row) }
            HapiTheme(dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    ChatTranscript(
                        state = state, paging = ChatHistoryPagingState(), jumpToken = 0, jumpingLatest = false,
                        onViewport = { _, _ -> }, onLayout = { _, _ -> }, onRetryHistory = {}, onJumpToLatest = {},
                        listState = list, waitingRow = row,
                        onOpenWaitingActions = if (row != null && row.key == outstanding.inThread?.key) {
                            { menusOpened++ }
                        } else null,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun update(block: () -> Unit) {
        compose.runOnIdle(block)
        compose.waitForIdle()
    }

    private data class Footprint(val item: Rect, val bubble: Rect, val footerY: Pair<Float, Float>, val footerRight: Float)

    private fun footprint(rowTag: String): Footprint {
        val ancestry = hasAnyAncestor(hasTestTag(rowTag))
        fun bounds(tag: String) = compose.onNode(hasTestTag(tag) and ancestry, useUnmergedTree = true)
            .fetchSemanticsNode().boundsInRoot
        val footer = bounds("chat-response-actions")
        // Footer contents intentionally change width (clock → timestamp/actions).
        // They are aligned to the same right edge and occupy the same height.
        return Footprint(
            compose.onNodeWithTag(rowTag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot,
            bounds("chat-user-bubble"), footer.top to footer.bottom, footer.right,
        )
    }

    private fun lastKey() = compose.runOnIdle { list.layoutInfo.visibleItemsInfo.last().key }

    @Test fun `a restored send shows its status and settles without moving the bubble`() {
        mount(0)
        update { waiting.value = WaitingModel(pending(LOCAL).copy(arrived = false), emptyList()) }
        compose.onNodeWithText("Sending…", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("send-spinner", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("chat-waiting-actions").assertContentDescriptionEquals("Message actions")
        val before = footprint(WAITING)
        update { waiting.value = WaitingModel(null, emptyList(), mapOf(LOCAL to 3L)) }
        assertEquals(before, footprint(WAITING), "consumption cannot hide the bubble while history is still catching up")
        update { rendered.value = rendered.value.copy(blocks = listOf(block(SERVER, invokedAt = 2)), messagesVersion = 3L) }
        assertEquals(before, footprint("chat-row-$SERVER"))
        compose.onNodeWithTag(WAITING).assertDoesNotExist()
        compose.onNodeWithText("Sending…", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test fun `the footer distinguishes queued and uncertain delivery from an in-flight send`() {
        mount(0)
        val echoed = pending(SERVER)
        update {
            waiting.value = WaitingModel(echoed.copy(row = echoed.row.copy(queued = true), phase = SendPhase.Waiting), emptyList())
        }
        compose.onNodeWithText("Queued · waiting for the agent", useUnmergedTree = true).assertIsDisplayed()
        val before = footprint(WAITING)
        update {
            waiting.value = WaitingModel(
                echoed.copy(row = echoed.row.copy(indeterminate = true), phase = SendPhase.OutcomeUnknown),
                emptyList(),
            )
        }
        compose.onNodeWithText("Delivery outcome unknown — retry or cancel explicitly", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("send-spinner", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("chat-waiting-actions").performClick()
        compose.runOnIdle { assertEquals(1, menusOpened) }
        assertEquals(before, footprint(WAITING))
    }

    @Test fun `long thread stays pinned through echo and delayed render with no inline cancel`() {
        mount(20)
        update { waiting.value = WaitingModel(pending(LOCAL), emptyList()) }
        val before = footprint(WAITING)
        val key = lastKey()
        compose.runOnIdle { assertFalse(list.canScrollForward) }
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("chat-waiting-actions").performClick()
        compose.runOnIdle { assertEquals(1, menusOpened) }

        update { waiting.value = WaitingModel(pending(SERVER), emptyList()) }
        assertEquals(key, lastKey(), "hub echo must not replace the logical item key")
        assertEquals(before, footprint(WAITING))
        update { waiting.value = WaitingModel(null, emptyList(), mapOf(LOCAL to 4L)) }
        assertEquals(before, footprint(WAITING))
        compose.onNodeWithTag("chat-waiting-actions").assertDoesNotExist() // already taken, do not offer stale actions
        update {
            rendered.value = rendered.value.copy(
                blocks = rendered.value.blocks + block(SERVER, invokedAt = 2), messagesVersion = 4L,
            )
        }
        assertEquals(key, lastKey(), "settlement must use the same logical item key")
        assertEquals(before, footprint("chat-row-$SERVER"))
        compose.runOnIdle { assertTrue(list.canScrollBackward); assertFalse(list.canScrollForward) }
    }

    private companion object {
        const val LOCAL = "optimistic-prompt"
        const val SERVER = "echoed-prompt"
        const val TEXT = "Ship it."
        const val WAITING = "chat-row-waiting"
    }
}
