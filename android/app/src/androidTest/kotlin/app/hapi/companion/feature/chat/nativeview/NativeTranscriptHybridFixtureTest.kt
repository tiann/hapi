package app.hapi.companion.feature.chat.nativeview

import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCompositionContext
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.viewinterop.AndroidView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.feature.chat.contentKind
import app.hapi.companion.feature.chat.transcriptKey
import app.hapi.companion.ui.markdown.LocalMarkdownRenderCache
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test

/**
 * Hybrid-row lifecycle on the real fixture blocks: text rows stay native
 * TextViews, complex rows share one recycled Compose slot pool, saveable state
 * survives recycling into another pooled slot and window detach, revisions
 * swap content in place on the same holder, and structural races keep the
 * text-path rules. Card-level interactions (expansion details, attachments,
 * send actions, copy) are covered by `HybridStockRowsTest`; these tests are
 * the transcript mechanics under them.
 */
class NativeTranscriptHybridFixtureTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val fixture = HybridTranscriptRowsFixture()
    private val events = mutableListOf<HybridFixtureAction>()
    private val cache = MarkdownRenderCache()
    private lateinit var transcript: NativeTranscript

    @Before fun resetEvents() {
        events.clear()
    }

    private fun filler(index: Int) = UserTextBlock(
        "filler-$index", null, 500L + index, 500L + index, "Filler $index", null, "sent", null, null,
    )

    /** UserTextBlock is a plain mutable class: revisions build a fresh instance. */
    private fun withText(block: UserTextBlock, text: String) = UserTextBlock(
        block.id, block.localId, block.createdAt, block.invokedAt, text,
        block.attachments, block.status, block.originalText, block.meta, block.steered,
    )

    private fun slotItem(block: VisibleChatBlock, revision: Long = 0): NativeComposeSlotItem =
        NativeComposeSlotItem(block.transcriptKey, revision, block.contentKind, block) { modifier ->
            HybridFixtureCard(block, { events += it }, modifier)
        }

    private fun items(
        fillers: Int = 36,
        failedTextOnly: NativeComposeSlotItem = slotItem(fixture.failedTextOnly),
    ): List<NativeTranscriptItem> = buildList {
        add(NativeTranscriptItem.Text(fixture.plainRow()))
        add(slotItem(fixture.toolGroup))
        add(NativeTranscriptItem.Text(runBlocking { fixture.richRow(cache) }))
        add(slotItem(fixture.standaloneTool))
        add(slotItem(fixture.failedWithAttachment))
        add(failedTextOnly)
        repeat(fillers) { index -> add(slotItem(filler(index))) }
    }

    private fun host(
        items: List<NativeTranscriptItem>,
        worker: ManualDiffDispatcher? = null,
    ) = mutableStateOf(items).also { snapshot ->
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                androidx.compose.runtime.CompositionLocalProvider(LocalMarkdownRenderCache provides cache) {
                    HybridFixtureActions({ events += it }) {
                        val parent = rememberCompositionContext()
                        val slots = rememberNativeComposeSlotHost(parent)
                        AndroidView(
                            factory = { context ->
                                (if (worker != null) NativeTranscript(context, worker, null, slots)
                                else NativeTranscript(context, slots, onLink = {
                                    events += HybridFixtureAction.OpenLink(it)
                                })).also { transcript = it }
                            },
                            update = { it.submitItems(snapshot.value) },
                            modifier = Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing),
                        )
                    }
                }
            }
        }
    }

    private val verticalLayout: LinearLayoutManager get() = transcript.layoutManager as LinearLayoutManager

    private fun itemView(position: Int): View =
        checkNotNull(transcript.findViewHolderForAdapterPosition(position)) { "No attached row $position" }.itemView

    private fun slotView(position: Int): ComposeView {
        val container = itemView(position) as FrameLayout
        return container.getChildAt(0) as ComposeView
    }

    private fun goTo(id: String) {
        compose.runOnIdle { assertTrue(transcript.scrollToRow(id)) }
    }

    @Test fun mixedRowsRenderNativeTextAndShareOneRecycledSlotPool() {
        host(items())
        // The initial layout follows the tail; walk to the head to see the fixture rows.
        goTo(fixture.plain.transcriptKey)
        compose.runOnIdle {
            // Rich text stays native: one TextView per text row.
            assertTrue(itemView(0) is NativeTranscriptText)
            assertTrue(itemView(2) is NativeTranscriptText)
            // Complex rows are Compose slots, not text rows.
            assertTrue(itemView(1) is FrameLayout)
            assertTrue(slotView(1) is ComposeView)
        }
        // Walk every filler slot row: they must not hold one container each.
        val containers = HashSet<View>()
        for (index in 0 until 36) {
            goTo("filler-$index")
            compose.runOnIdle { containers += itemView(6 + index) }
        }
        assertTrue(
            "36 slot rows should share a bounded recycled pool, saw ${containers.size} containers",
            containers.size < 30,
        )
    }

    @Test fun sameKeyRevisionSwapsContentInPlaceOnTheSameHolder() {
        val revised = withText(fixture.failedTextOnly, "Revised body after the revision")
        host(items())
        val position = 5
        goTo(fixture.failedTextOnly.transcriptKey)
        var stableId = 0L
        var composeView: ComposeView? = null
        val before = compose.runOnIdle {
            stableId = checkNotNull(transcript.adapter).getItemId(position)
            composeView = slotView(position)
            assertTrue(composeView!!.hasComposition)
            // A strictly newer revision with a changed presentation rebinds the row.
            assertTrue(transcript.updateItem(slotItem(revised, revision = 1)))
            transcript.layoutPasses
        }
        awaitLayoutAfter(before)
        compose.runOnIdle {
            assertEquals(stableId, checkNotNull(transcript.adapter).getItemId(position))
            assertSame(composeView, slotView(position))
            // Same logical key and family: the slot is rebound, never restarted.
            assertTrue(slotView(position).hasComposition)
        }
        compose.onNodeWithText("Revised body after the revision", useUnmergedTree = true).assertIsDisplayed()
    }

    @Test fun visibleSameFamilyUpdatesReachComposeWithoutAdapterPayloadOrNewHolder() {
        val initial = items()
        host(initial)
        val block = fixture.failedTextOnly
        goTo(block.transcriptKey)
        val observer = object : RecyclerView.AdapterDataObserver() {
            var payloads = 0
            override fun onItemRangeChanged(positionStart: Int, itemCount: Int, payload: Any?) {
                payloads += itemCount
            }
        }
        val holder = compose.runOnIdle {
            val adapter = checkNotNull(transcript.adapter)
            adapter.registerAdapterDataObserver(observer)
            assertTrue(transcript.updateItem(slotItem(withText(block, "First in-frame revision"), 1)))
            val latest = slotItem(withText(block, "Newest in-frame revision"), 2)
            transcript.submitItems(initial.toMutableList().apply { this[5] = latest })
            itemView(5)
        }
        compose.onNodeWithText("Newest in-frame revision", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("First in-frame revision", useUnmergedTree = true).assertDoesNotExist()
        compose.runOnIdle {
            assertSame(holder, itemView(5))
            assertEquals(0, observer.payloads)
            transcript.adapter?.unregisterAdapterDataObserver(observer)
        }
    }

    @Test fun saveableStateSurvivesRecyclingIntoAnotherPooledSlot() {
        host(items())
        val group = fixture.toolGroup
        val tool = group.tools.first()
        val toolTag = "tool-group-row-press-${tool.id}"
        goTo(group.transcriptKey)
        compose.onNodeWithTag(toolTag, useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("tool-group-header-${group.id}", useUnmergedTree = true).performClick()
        compose.onNodeWithTag(toolTag, useUnmergedTree = true).assertIsDisplayed()

        // Scroll well past the group and back until the row lands on another
        // pooled container; the expanded group must come back with it.
        val original = itemView(1)
        var current = original
        var rounds = 0
        while (current === original && rounds < 8) {
            goTo("filler-35")
            goTo(group.transcriptKey)
            compose.runOnIdle { current = itemView(1) }
            rounds++
        }
        assertNotSame("scroll round-trips should hand the row to another pooled slot", original, current)
        compose.onNodeWithTag(toolTag, useUnmergedTree = true).assertIsDisplayed()
    }

    @Test fun offscreenSlotCompletionKeepsTheReadingAnchorAndComposesTheLatestContent() {
        host(items())
        val anchorIndex = 6 // filler-0's adapter position: 6 fixture rows precede the fillers
        val offset = -7
        compose.runOnIdle { assertTrue(transcript.scrollToRow("filler-0", offset)) }
        // Explicit adapter measurement: settle the anchored layout before observing it.
        awaitAnchor(anchorIndex, offset)
        compose.runOnIdle { assertAnchor(anchorIndex, offset) }
        val completed = withText(filler(30), "Filler 30 (completed)")
        compose.runOnIdle {
            assertTrue(transcript.updateItem(slotItem(completed, revision = 1)))
        }
        compose.runOnIdle {
            // Offscreen payloads may need no layout at all; reading is unaffected either way.
            assertAnchor(anchorIndex, offset)
        }
        goTo("filler-30")
        compose.onNodeWithText("Filler 30 (completed)", substring = true, useUnmergedTree = true).assertIsDisplayed()
    }

    @Test fun newTailAcceptsSlotRevisionsWhileItsStructureIsStillPending() {
        val initial = items(fillers = 4)
        val worker = ManualDiffDispatcher()
        host(initial, worker)
        val tail = filler(40)
        val newest = withText(tail, "First line\nSecond line")
        val before = compose.runOnIdle {
            transcript.submitItems(initial + slotItem(tail))
            assertTrue(transcript.updateItem(slotItem(newest, revision = 3)))
            assertFalse(transcript.updateItem(slotItem(tail, revision = 2)))
            assertEquals(1, worker.queued)
            transcript.layoutPasses
        }
        worker.completeNextOffMain()
        awaitLayoutAfter(before, initial.size + 1)
        compose.runOnIdle {
            assertEquals(initial.size + 1, checkNotNull(transcript.adapter).itemCount)
            assertNotNullRow(initial.size)
        }
        compose.onNodeWithText("Second line", substring = true, useUnmergedTree = true).assertIsDisplayed()
    }

    @Test fun staleReadyBucketDiffRebasesWithoutDispatchingWrongViewTypes() {
        val initial = items(fillers = 4)
        val worker = ManualDiffDispatcher()
        host(initial, worker)
        val position = 2
        val original = (initial[position] as NativeTranscriptItem.Text).row
        val newest = original.copy(revision = 2, text = original.text + " newest")
        val target = initial.toMutableList().apply {
            this[position] = slotItem(fixture.rich, revision = 1)
            add(slotItem(filler(40)))
        }
        var stable = 0L
        val before = compose.runOnIdle {
            stable = checkNotNull(transcript.adapter).getItemId(position)
            transcript.submitItems(target)
            assertTrue(transcript.updateRow(newest))
            transcript.layoutPasses
        }
        worker.completeNextOffMain()
        compose.waitUntil(5_000) { worker.queued == 1 }
        compose.runOnIdle {
            assertEquals(initial.size, checkNotNull(transcript.adapter).itemCount)
            assertEquals(stable, checkNotNull(transcript.adapter).getItemId(position))
        }
        worker.completeNextOffMain()
        awaitLayoutAfter(before, target.size)
        goTo(original.id)
        compose.runOnIdle {
            assertEquals(stable, checkNotNull(transcript.adapter).getItemId(position))
            assertEquals(newest.text, (itemView(position) as NativeTranscriptText).text.toString())
        }
    }

    @Test fun bucketChangeRestartsTheRowUnderAFreshStableIdWithoutDisturbingNeighbours() {
        host(items(fillers = 4))
        val position = 2 // the rich text row
        var textId = 0L
        var neighbourId = 0L
        compose.runOnIdle {
            val adapter = checkNotNull(transcript.adapter)
            textId = adapter.getItemId(position)
            neighbourId = adapter.getItemId(position + 1)
        }
        val swapped = items(fillers = 4).toMutableList().also { list ->
            list[position] = slotItem(fixture.rich, revision = 1)
        }
        val before = compose.runOnIdle {
            transcript.submitItems(swapped)
            transcript.layoutPasses
        }
        awaitLayoutAfter(before)
        compose.runOnIdle {
            val adapter = checkNotNull(transcript.adapter)
            assertEquals(10, adapter.itemCount)
            // Change-kind protection: the same logical id never rebinds across view types.
            assertNotSame(textId, adapter.getItemId(position))
            assertEquals(neighbourId, adapter.getItemId(position + 1))
        }
        // The row now renders the same block as a real Compose card.
        goTo(fixture.rich.transcriptKey)
        compose.runOnIdle {
            assertTrue(itemView(position) is FrameLayout)
            assertTrue(slotView(position).hasComposition)
        }
        compose.onNodeWithText("details", substring = true, useUnmergedTree = true).assertIsDisplayed()
    }

    @Test fun detachDisposesSlotCompositionsAndReattachRestoresContentAndSaveableState() {
        val group = fixture.toolGroup
        val tool = group.tools.first()
        val toolTag = "tool-group-row-press-${tool.id}"
        lateinit var container: FrameLayout
        lateinit var groupSlot: ComposeView
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                androidx.compose.runtime.CompositionLocalProvider(LocalMarkdownRenderCache provides cache) {
                    HybridFixtureActions({ events += it }) {
                        val parent = rememberCompositionContext()
                        val slots = rememberNativeComposeSlotHost(parent)
                        AndroidView(
                            factory = { context ->
                                FrameLayout(context).also { host ->
                                    container = host
                                    transcript = NativeTranscript(context, slots).also {
                                        it.submitItems(items(fillers = 4))
                                    }
                                    host.addView(
                                        transcript,
                                        ViewGroup.LayoutParams.MATCH_PARENT,
                                        ViewGroup.LayoutParams.MATCH_PARENT,
                                    )
                                }
                            },
                            modifier = Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing),
                        )
                    }
                }
            }
        }
        goTo(group.transcriptKey)
        compose.runOnIdle {
            groupSlot = slotView(1)
            assertTrue(groupSlot.hasComposition)
        }
        compose.onNodeWithTag("tool-group-header-${group.id}", useUnmergedTree = true).performClick()
        compose.onNodeWithTag(toolTag, useUnmergedTree = true).assertIsDisplayed()
        compose.runOnIdle {
            container.removeView(transcript)
            assertFalse(transcript.isAttachedToWindow)
            // Window detach disposed the slot compositions (pooling cleanup).
            assertFalse(groupSlot.hasComposition)
        }
        compose.runOnIdle {
            container.addView(
                transcript,
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }
        compose.waitForIdle()
        compose.runOnIdle {
            // After re-attach the slot compositions are re-created on their views.
            assertTrue(groupSlot.hasComposition)
        }
        goTo(group.transcriptKey)
        // The row's content and its saveable state (expansion) came back with the composition.
        compose.onNodeWithTag(toolTag, useUnmergedTree = true).assertIsDisplayed()
    }

    @Test fun slotRowsWithoutAHostAreRejectedInsteadOfDegrading() {
        compose.setContent {
            AndroidView(
                factory = { context -> NativeTranscript(context).also { transcript = it } },
                modifier = Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing),
            )
        }
        compose.runOnIdle {
            assertThrows(IllegalArgumentException::class.java) {
                transcript.submitItems(listOf(slotItem(fixture.toolGroup)))
            }
        }
    }

    private fun assertNotNullRow(position: Int) {
        checkNotNull(transcript.findViewHolderForAdapterPosition(position)) { "No attached row $position" }
    }

    private fun awaitLayoutAfter(previous: Int, itemCount: Int? = null) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        // Compose idleness tracks neither the worker nor RecyclerView's animation callback.
        compose.waitUntil(timeoutMillis = 5_000) {
            var ready = false
            instrumentation.runOnMainSync {
                ready = transcript.layoutPasses > previous && !transcript.hasPendingAdapterUpdates() &&
                    (itemCount == null || transcript.adapter?.itemCount == itemCount)
            }
            ready
        }
    }

    /** Waits until the adapter layout settles on the explicit reading anchor. */
    private fun awaitAnchor(position: Int, offsetPx: Int) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        compose.waitUntil(timeoutMillis = 5_000) {
            var ready = false
            instrumentation.runOnMainSync {
                val view = verticalLayout.findViewByPosition(position)
                ready = view != null &&
                    verticalLayout.findFirstVisibleItemPosition() == position &&
                    verticalLayout.getDecoratedTop(view) - transcript.paddingTop == offsetPx
            }
            ready
        }
    }

    private fun assertAnchor(position: Int, offsetPx: Int) {
        assertEquals(position, verticalLayout.findFirstVisibleItemPosition())
        assertEquals(offsetPx, verticalLayout.getDecoratedTop(itemView(position)) - transcript.paddingTop)
    }

    private class ManualDiffDispatcher : CoroutineDispatcher() {
        private val work = ConcurrentLinkedQueue<Runnable>()
        val queued: Int get() = work.size

        override fun dispatch(context: CoroutineContext, block: Runnable) {
            work.add(block)
        }

        fun completeNextOffMain() {
            val task = FutureTask<Unit> {
                check(Looper.myLooper() != Looper.getMainLooper())
                checkNotNull(work.poll()) { "No diff scheduled" }.run()
            }
            Thread(task, "native-transcript-hybrid-fixture-diff").start()
            // May be called inside runOnIdle to hold the UI until the result is ready to post.
            task.get(5, TimeUnit.SECONDS)
        }
    }
}
