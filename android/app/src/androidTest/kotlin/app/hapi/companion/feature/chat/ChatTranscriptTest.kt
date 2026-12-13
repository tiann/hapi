package app.hapi.companion.feature.chat

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.layout.height
import androidx.compose.animation.core.tween
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Composer
import androidx.compose.runtime.CompositionTracer
import androidx.compose.runtime.InternalComposeTracingApi
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.companion.ui.markdown.prepareDocument
import app.hapi.companion.ui.markdown.LocalMarkdownRenderCache
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupingOptions
import app.hapi.protocol.chat.buildVisibleChatBlocks
import app.hapi.companion.feature.chat.blocks.previewToolCall
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import kotlin.math.abs
import org.junit.Test

class ChatTranscriptTest {
    @get:Rule val compose = createComposeRule()
    private lateinit var list: LazyListState
    private lateinit var scope: CoroutineScope
    private val layoutVersion = AtomicLong(-1)
    private val needsOlder = AtomicReference(false)
    private val viewportReports = AtomicReference<List<Boolean>>(emptyList())
    private val shown = mutableStateOf(true)
    private val jumpToken = mutableStateOf(0L)
    private val state = mutableStateOf(makeState(emptyList()))
    private val markdown = MarkdownRenderCache()
    private val viewportHeight = mutableStateOf<Dp?>(null)

    @OptIn(InternalComposeTracingApi::class)
    @Test fun scrollingDoesNotRecomposeTheTranscriptOrRepeatUnchangedDemand() {
        val compositions = AtomicLong()
        Composer.setTracer(object : CompositionTracer {
            override fun isTraceInProgress() = true
            override fun traceEventEnd() = Unit
            override fun traceEventStart(key: Int, dirty1: Int, dirty2: Int, info: String) {
                if (info.startsWith("app.hapi.companion.feature.chat.ChatTranscript (")) compositions.incrementAndGet()
            }
        })
        try {
            mount(rows(0..799))
            assertTrue("Tracer must observe the real transcript, not a test wrapper", compositions.get() > 0)
            browse(350, 37)
            val before = anchor()
            compositions.set(0)
            viewportReports.set(emptyList())
            compose.runOnIdle { scope.launch { list.animateScrollBy(1200f, tween(600)) } }
            compose.waitForIdle()
            assertTrue("The performance probe must actually cross rows", anchor().first != before.first)
            val count = compositions.get()
            android.util.Log.i("HapiScrollPerf", "800-row scroll: transcript compositions=$count, viewport reports=${viewportReports.get().size}")
            assertTrue("Transcript recomposed $count times during a history scroll", count <= 2)
            assertTrue("Unchanged viewport demand was republished ${viewportReports.get().size} times", viewportReports.get().size <= 1)
        } finally {
            Composer.setTracer(null)
        }
    }

    /**
     * The web's thread box is `p-3` (12px) and every message root is `px-1`
     * except the user's own bubble: reading text starts 16px in from the
     * screen's edge, the bubble ends 12px from it.
     */
    @Test fun rowsSitAtTheWebMargins() {
        val prompt = UserTextBlock(
            id = "user-1", localId = null, createdAt = 1, invokedAt = 1,
            text = "A short prompt", attachments = null, status = null, originalText = null, meta = null,
        )
        mount(rows(0..2) + prompt)
        val root = compose.onRoot().fetchSemanticsNode().boundsInRoot
        val transcript = compose.onNodeWithTag("chat-transcript").fetchSemanticsNode().boundsInRoot
        // Past the reading column's cap the column centers instead; not a phone.
        assumeTrue("needs a phone-width screen", with(compose.density) { transcript.width.toDp() } < 776.dp)
        val bubble = compose.onNodeWithTag("chat-user-bubble").fetchSemanticsNode().boundsInRoot
        val text = compose.onNodeWithText("Message 0", substring = true, useUnmergedTree = true)
            .fetchSemanticsNode().boundsInRoot
        with(compose.density) {
            // Edges land on whole pixels; a 2.625x screen rounds 12dp to 12.19.
            val tolerance = 1.dp.toPx() / 2
            val margin = root.right - bubble.right
            val inset = text.left - root.left
            assertTrue("bubble ends $margin px from the edge", abs(margin - 12.dp.toPx()) <= tolerance)
            assertTrue("reading text starts $inset px in", abs(inset - 16.dp.toPx()) <= tolerance)
        }
    }

    private fun rows(range: IntRange): List<VisibleChatBlock> = range.map {
        AgentTextBlock(
            id = "message-$it", localId = null, createdAt = it.toLong(), invokedAt = it.toLong(),
            text = "Message $it\n\n" + ("Variable-height history content. ".repeat(1 + it % 5)), meta = null,
        )
    }

    private fun makeState(blocks: List<VisibleChatBlock>) = ChatUiState(
        sessionId = "layout-test",
        header = ChatHeaderUi("Layout test", active = false, thinking = false),
        flavor = null, basePath = null, blocks = blocks, permissionOverrides = emptyMap(),
        hasMore = true, isLoadingOlder = false, isSyncingTail = false, isInitialLoading = false,
        loadFailed = false, warning = null, tailRevision = 0,
    )

    @Test fun firstPublishedContentViewportIsAlreadyAtTheTail() {
        // Navigation owns a zero-position LazyListState before the first page
        // arrives. Recording only the post-idle viewport misses the old flash.
        val firstContentKeys = AtomicReference<List<Any>?>(null)
        val firstDrawKeys = AtomicReference<List<Any>?>(null)
        val draws = AtomicLong()
        val receipts = AtomicReference<List<Long>>(emptyList())
        mount(
            emptyList(),
            observeLayout = { version, keys ->
                if (version == 1L) firstContentKeys.compareAndSet(null, keys)
            },
            onFirstContentDraw = {
                draws.incrementAndGet()
                firstDrawKeys.set(list.layoutInfo.visibleItemsInfo.map { it.key })
            },
            onReadRevision = { revision -> receipts.set(receipts.get() + revision) },
        )
        assertEquals(0L, draws.get())
        assertTrue(receipts.get().isEmpty())
        val firstPage = rows(0..59)
        markdown.prepare(firstPage.map { (it as AgentTextBlock).text }.toSet())
        compose.runOnIdle {
            state.value = state.value.copy(
                blocks = firstPage, historyVersion = 1, messagesVersion = 1,
                isSyncingTail = true, readThroughRevision = 4L,
            )
        }
        compose.waitUntil(10_000) { firstContentKeys.get() != null && firstDrawKeys.get() != null }
        for (first in listOf(firstContentKeys.get().orEmpty(), firstDrawKeys.get().orEmpty())) {
            assertTrue("Wrong first viewport: $first", "message-59" in first && "message-0" !in first)
        }
        assertEquals(true, viewportReports.get().last())
        assertTrue(receipts.get().isEmpty())
        compose.runOnIdle { state.value = state.value.copy(isSyncingTail = false) }
        compose.waitUntil(10_000) { receipts.get().isNotEmpty() }
        assertEquals(listOf(4L), receipts.get())
        assertEquals(1L, draws.get())
    }

    @Test fun coldFirstDrawShowsReadableTailBeforeMarkdownWorkersFinish() {
        val entered = CountDownLatch(1)
        val gate = CountDownLatch(1)
        val tailText = "**Cold tail can be read immediately**"
        val slowCache = MarkdownRenderCache(parseDocument = { source ->
            if (source == tailText) {
                entered.countDown()
                check(gate.await(15, TimeUnit.SECONDS)) { "Device test did not release the parse gate" }
            }
            prepareDocument(source)
        })
        val firstDrawKeys = AtomicReference<List<Any>?>(null)
        val draws = AtomicLong()
        val firstPage = rows(0..59).dropLast(1) + AgentTextBlock(
            id = "message-59", localId = null, createdAt = 59, invokedAt = null,
            text = tailText, meta = null,
        )
        try {
            mount(emptyList(), onFirstContentDraw = {
                draws.incrementAndGet()
                firstDrawKeys.compareAndSet(null, list.layoutInfo.visibleItemsInfo.map { it.key })
            }, renderCache = slowCache)
            compose.runOnIdle {
                state.value = state.value.copy(blocks = firstPage, historyVersion = 1, messagesVersion = 1)
            }
            compose.waitUntil(8_000) { entered.count == 0L && firstDrawKeys.get() != null }
            val first = firstDrawKeys.get().orEmpty()
            assertTrue("Cold first frame used the wrong viewport: $first", "message-59" in first && "message-0" !in first)
            assertEquals(null, slowCache.cached(tailText))
            compose.onNodeWithText(tailText).assertIsDisplayed()
            compose.onNodeWithTag("chat-skeleton").assertDoesNotExist()
            gate.countDown()
            compose.waitUntil(8_000) { slowCache.cached(tailText) != null }
            compose.waitForIdle()
            compose.onNodeWithText("Cold tail can be read immediately", substring = true, useUnmergedTree = true)
                .assertIsDisplayed()
            assertEquals("Settling rich text is not a new session-open draw", 1L, draws.get())
        } finally {
            gate.countDown()
        }
    }

    @Test fun streamingProseKeepsFinishedParagraphsAndStripsTheFinalFooter() {
        mount(emptyList())
        val prefix = "First completed paragraph\n\nSecond completed paragraph\n\nWorking"
        fun publish(text: String, revision: Long, thinking: Boolean) {
            compose.runOnIdle {
                val block = AgentTextBlock("live-prose", null, 1, null, text = text, meta = null)
                state.value = state.value.copy(
                    header = state.value.header.copy(thinking = thinking),
                    blocks = listOf(block), historyVersion = 1, messagesVersion = revision,
                )
            }
        }
        publish(prefix, 1, thinking = true)
        compose.onNodeWithText("First completed paragraph", useUnmergedTree = true).assertIsDisplayed()
        for (revision in 2L..25L) publish(prefix + " token".repeat(revision.toInt() - 1), revision, thinking = true)
        val final = prefix + " token".repeat(24) + "\n\nDelivered words"
        publish(final + "\n\nAGENT_NOTIFY_SUMMARY {\"summary\":\"Fixture footer\"}", 26, thinking = false)
        compose.onNodeWithText("Delivered words", substring = true, useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("AGENT_NOTIFY_SUMMARY", substring = true, useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("agent-text-selectable", useUnmergedTree = true).assertExists()
    }

    @Test fun forwardPagingUsesTheMeasuredReplacementAnchor() {
        val old = rows(0..0).single()
        val replacement = rows(100..100).single()
        val requests = AtomicReference<List<Pair<String?, List<Any>>>>(emptyList())
        mount(listOf(old), loadNewer = { id ->
            requests.set(requests.get() + (id to list.layoutInfo.visibleItemsInfo.map { it.key }))
        })
        assertEquals(0, requests.get().size)
        compose.runOnIdle {
            state.value = state.value.copy(blocks = listOf(replacement), hasMoreNewer = true, historyVersion = 1, messagesVersion = 1)
        }
        compose.waitUntil(5_000) { requests.get().isNotEmpty() }
        compose.waitForIdle()
        val (anchorId, visibleKeys) = requests.get().single()
        assertEquals(replacement.stableId, anchorId)
        assertTrue(replacement.transcriptKey in visibleKeys)
        assertTrue(old.transcriptKey !in visibleKeys)
    }

    private fun mount(
        blocks: List<VisibleChatBlock>,
        restoration: StateRestorationTester? = null,
        observeLayout: (Long, List<Any>) -> Unit = { _, _ -> },
        onFirstContentDraw: () -> Unit = {},
        onReadRevision: (Long) -> Unit = {},
        renderCache: MarkdownRenderCache = markdown,
        loadNewer: (String?) -> Unit = {},
    ) {
        renderCache.prepare(blocks.mapNotNull { (it as? AgentTextBlock)?.text ?: (it as? AgentReasoningBlock)?.text }.toSet())
        state.value = makeState(blocks)
        val content: @Composable () -> Unit = {
            val savedScreens = rememberSaveableStateHolder()
            if (shown.value) savedScreens.SaveableStateProvider(state.value.sessionId) {
                list = rememberLazyListState()
                scope = rememberCoroutineScope()
                HapiTheme {
                    CompositionLocalProvider(LocalMarkdownRenderCache provides renderCache) {
                        ChatTranscript(
                            state = state.value, paging = ChatHistoryPagingState(), jumpToken = jumpToken.value,
                            jumpingLatest = false, onViewport = { follows, needs ->
                                viewportReports.set(viewportReports.get() + follows)
                                needsOlder.set(needs)
                            },
                            onLayout = { version, _ ->
                                observeLayout(version, list.layoutInfo.visibleItemsInfo.map { it.key })
                                layoutVersion.set(version)
                            },
                            onRetryHistory = {}, onJumpToLatest = {}, listState = list,
                            onFirstContentDraw = onFirstContentDraw,
                            onLoadNewer = loadNewer,
                            onTailDisplayed = { revision, _ -> revision?.let(onReadRevision) },
                            modifier = viewportHeight.value?.let { Modifier.height(it) } ?: Modifier,
                        )
                    }
                }
            }
        }
        if (restoration == null) compose.setContent(content) else restoration.setContent(content)
        compose.waitUntil(10_000) { layoutVersion.get() == 0L }
        compose.waitForIdle()
    }

    private fun browse(index: Int, offset: Int) {
        compose.onNodeWithTag("chat-transcript").performTouchInput { swipeDown(durationMillis = 400) }
        compose.runOnIdle { scope.launch { list.scrollToItem(index, offset) } }
        compose.waitForIdle()
    }

    private fun anchor(): Pair<Any, Int> = compose.runOnIdle {
        list.layoutInfo.visibleItemsInfo.first { it.key != "chat-history-control" }.let { it.key to it.offset }
    }

    @Test fun planUpdatesAndRecyclingPreserveTheReadingAnchor() {
        fun plan(text: String) = previewToolCall("proposal", "ExitPlanMode", input = mapOf("plan" to text))
        val initial = "# Visible proposal\n\nRead the plan without tapping a tool."
        markdown.prepare(setOf(initial))
        mount(rows(0..19) + plan(initial) + rows(21..79))
        browse(21, 0)
        compose.onNodeWithText("Visible proposal").assertIsDisplayed()
        val before = anchor()
        val updated = "# Revised proposal\n\n" + "More plan detail. ".repeat(100)
        markdown.prepare(setOf(updated))
        compose.runOnIdle {
            state.value = state.value.copy(blocks = rows(0..19) + plan(updated) + rows(21..79), messagesVersion = 1)
        }
        compose.waitForIdle()
        compose.onNodeWithText("Revised proposal").assertIsDisplayed()
        assertEquals(before, anchor())
        browse(60, 0)
        browse(21, 0)
        compose.onNodeWithText("Revised proposal").assertIsDisplayed()
        compose.onNodeWithText("Visible proposal").assertDoesNotExist()
    }

    @Test fun tailStillFollowsTallRowGrowthAppendsAndViewportResize() {
        mount(rows(0..39))
        fun assertFollowing() {
            compose.waitForIdle()
            compose.runOnIdle { assertTrue("Live tail must remain visible", !list.canScrollForward) }
            assertEquals(true, viewportReports.get().last())
        }
        assertFollowing()
        compose.runOnIdle {
            val last = state.value.blocks.last() as AgentTextBlock
            val text = last.text + "\n\n" + "Growing the live row beyond the viewport. ".repeat(100)
            markdown.prepare(setOf(text))
            state.value = state.value.copy(
                blocks = state.value.blocks.dropLast(1) + AgentTextBlock(
                    id = last.id, localId = null, createdAt = last.createdAt, invokedAt = last.invokedAt,
                    text = text, meta = null,
                ), messagesVersion = 1,
            )
        }
        assertFollowing()
        compose.runOnIdle { state.value = state.value.copy(blocks = state.value.blocks + rows(40..41), messagesVersion = 2) }
        assertFollowing()
        compose.runOnIdle { viewportHeight.value = 360.dp }
        assertFollowing()
    }

    private fun mountWithGroupSummary(restoration: StateRestorationTester? = null): ToolGroupBlock {
        val tools = (1..12).map { previewToolCall("group-child-$it", "Read", input = mapOf("file_path" to "file-$it.txt")) }
        val group = buildVisibleChatBlocks(tools, ToolGroupingOptions(hasMoreMessages = false))
            .filterIsInstance<ToolGroupBlock>().single()
        assertTrue(!group.defaultOpen)
        mount(rows(0..24) + group + rows(25..79), restoration)
        // The list has 12dp of leading content padding. Use a density-aware
        // offset past that band, so the preceding row cannot still be visible.
        browse(26, with(compose.density) { 16.dp.roundToPx() })
        // (The card is titled by what its tools did now; its header is found by its tag.)
        compose.onNodeWithTag("tool-group-header-${group.id}").performClick()
        compose.waitForIdle()
        // Tapping a summary cannot change transcript membership or height.
        assertEquals(group.id, anchor().first)
        compose.onNodeWithTag("chat-row-group-child-1").assertDoesNotExist()
        compose.runOnIdle { assertEquals(82, list.layoutInfo.totalItemsCount) }
        return group
    }

    @Test fun navigationReturnPreservesGroupSummaryAnchor() {
        mountWithGroupSummary()
        val before = anchor()
        compose.runOnIdle { shown.value = false }
        compose.waitForIdle()
        viewportReports.set(emptyList())
        compose.runOnIdle { shown.value = true }
        assertHistoryRestored(before)
    }

    @Test fun savedInstanceStateRestoresGroupSummaryAnchor() {
        val restoration = StateRestorationTester(compose)
        mountWithGroupSummary(restoration)
        val before = anchor()
        viewportReports.set(emptyList())
        restoration.emulateSavedInstanceStateRestore()
        assertHistoryRestored(before)
    }

    @Test fun groupReappearanceNeverAddsInlineChildren() {
        val restoration = StateRestorationTester(compose)
        val group = mountWithGroupSummary(restoration)
        compose.runOnIdle {
            state.value = state.value.copy(blocks = rows(0..79), messagesVersion = 1)
        }
        compose.waitForIdle()
        restoration.emulateSavedInstanceStateRestore()
        compose.runOnIdle {
            state.value = state.value.copy(blocks = rows(0..24) + group + rows(25..79), messagesVersion = 2)
        }
        browse(26, 0)
        compose.onNodeWithTag("chat-row-${group.id}").assertIsDisplayed()
        compose.onNodeWithTag("chat-row-group-child-1").assertDoesNotExist()
        compose.runOnIdle { assertEquals(82, list.layoutInfo.totalItemsCount) }
    }

    private fun assertHistoryRestored(before: Pair<Any, Int>) {
        compose.waitForIdle()
        assertEquals(before, anchor())
        assertTrue("Restored viewport must never report tail mode", viewportReports.get().let {
            it.isNotEmpty() && it.none { follows -> follows }
        })
        compose.onNodeWithTag("chat-latest").assertIsDisplayed()
        // A genuinely new command must still work after ignoring the old one.
        compose.runOnIdle { jumpToken.value += 1 }
        compose.waitForIdle()
        compose.runOnIdle { assertTrue(!list.canScrollForward) }
        assertEquals(true, viewportReports.get().last())
    }

    @Test fun navigationReturnRestoresHistoryIntentAndDoesNotReplayConsumedJump() {
        jumpToken.value = 1
        mount(rows(0..79))
        browse(25, 37)
        val before = anchor()
        compose.runOnIdle { shown.value = false }
        compose.waitForIdle()
        viewportReports.set(emptyList())
        compose.runOnIdle { shown.value = true }
        assertHistoryRestored(before)
    }

    @Test fun savedInstanceStateRestoresReadingPositionAndConsumedJumpTogether() {
        val restoration = StateRestorationTester(compose)
        jumpToken.value = 3
        mount(rows(0..79), restoration)
        browse(25, 37)
        val before = anchor()
        viewportReports.set(emptyList())
        restoration.emulateSavedInstanceStateRestore()
        assertHistoryRestored(before)
    }

    @Test fun recreatedViewModelRebasesJumpTokensWithoutTakingOverHistory() {
        val restoration = StateRestorationTester(compose)
        jumpToken.value = 1
        mount(rows(0..79), restoration)
        browse(25, 37)
        val before = anchor()
        // A new ViewModel starts at zero, independent of saved Compose state.
        compose.runOnIdle { jumpToken.value = 0 }
        compose.waitForIdle()
        viewportReports.set(emptyList())
        restoration.emulateSavedInstanceStateRestore()
        assertHistoryRestored(before)
    }

    @Test fun prependPreservesLatestReaderPositionWithBoundedWindowTrimming() {
        mount(rows(100..179))
        browse(15, 19)
        compose.runOnIdle { scope.launch { list.scrollToItem(21, 31) } }
        compose.waitForIdle()
        val before = anchor()
        compose.runOnIdle {
            state.value = state.value.copy(
                blocks = rows(80..99) + state.value.blocks.dropLast(20),
                historyVersion = 1, messagesVersion = 1,
            )
        }
        compose.waitUntil(10_000) { layoutVersion.get() == 1L }
        compose.waitForIdle()
        val after = anchor()
        assertEquals(before.first, after.first)
        assertTrue("Extra anchor displacement: " + (after.second - before.second), kotlin.math.abs(after.second - before.second) <= 1)
    }

    @Test fun streamingAndTallRowGrowthDoNotReclaimHistory() {
        mount(rows(0..79))
        browse(25, 37)
        val before = anchor()
        compose.runOnIdle {
            val last = state.value.blocks.last() as AgentTextBlock
            state.value = state.value.copy(
                blocks = state.value.blocks.dropLast(1) + AgentTextBlock(
                    id = last.id, localId = null, createdAt = last.createdAt, invokedAt = last.invokedAt,
                    text = last.text + "\n\n" + "Streaming more content. ".repeat(100), meta = null,
                ),
                messagesVersion = 1,
            )
        }
        compose.waitForIdle()
        assertEquals(before, anchor())
        compose.runOnIdle {
            val row = state.value.blocks.first { it.stableId == before.first } as AgentTextBlock
            val text = row.text + "\n\n" + "More content in the current row. ".repeat(30)
            markdown.prepare(setOf(text))
            state.value = state.value.copy(
                blocks = state.value.blocks.map { block ->
                    if (block !== row) block else AgentTextBlock(
                        id = row.id, localId = null, createdAt = row.createdAt, invokedAt = row.invokedAt,
                        text = text, meta = null,
                    )
                }, messagesVersion = 2,
            )
        }
        compose.waitForIdle()
        assertEquals(before, anchor())
    }

    @Test fun expansionSurvivesCellRecycling() {
        val blocks = rows(0..79).toMutableList()
        blocks[25] = AgentReasoningBlock(
            id = "reasoning", localId = null, createdAt = 25, invokedAt = 25,
            text = "Retained reasoning content", meta = null,
        )
        mount(blocks)
        browse(26, 0)
        compose.onNodeWithText("Reasoning").performClick()
        compose.onNodeWithText("Retained reasoning content").assertIsDisplayed()
        browse(55, 0)
        browse(26, 0)
        compose.onNodeWithText("Retained reasoning content").assertIsDisplayed()
    }

    @Test fun hiddenOnlyPageStillAcknowledgesLayoutAndShortViewportDemandsMore() {
        mount(rows(0..0))
        assertTrue(needsOlder.get())
        compose.runOnIdle { state.value = state.value.copy(historyVersion = 1, messagesVersion = 1) }
        compose.waitUntil(10_000) { layoutVersion.get() == 1L }
        assertTrue(needsOlder.get())
    }
}
