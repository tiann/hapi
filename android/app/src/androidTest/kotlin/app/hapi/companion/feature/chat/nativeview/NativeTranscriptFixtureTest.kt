package app.hapi.companion.feature.chat.nativeview

import android.graphics.Color
import android.graphics.Typeface
import android.os.SystemClock
import android.text.Spanned
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.graphics.Rect
import android.os.Looper
import android.view.ContextThemeWrapper
import android.view.MotionEvent
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.viewinterop.AndroidView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.feature.chat.TranscriptRow
import app.hapi.companion.feature.chat.TranscriptRun
import app.hapi.companion.feature.chat.TranscriptStyle
import app.hapi.companion.feature.chat.toComposeText
import app.hapi.companion.feature.chat.toTranscriptRow
import app.hapi.protocol.chat.UserTextBlock
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CoroutineDispatcher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/** Synthetic Compose → AndroidView → RecyclerView → TextView fixture; no hub or product route. */
class NativeTranscriptFixtureTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private lateinit var transcript: NativeTranscript

    private fun host(rows: List<TranscriptRow>, worker: ManualDiffDispatcher? = null) = mutableStateOf(rows).also { snapshot ->
        compose.setContent {
            AndroidView(
                factory = { context ->
                    // Fix the palette so ink can be distinguished from the background on-device.
                    val themed = ContextThemeWrapper(context, android.R.style.Theme_Material_Light_NoActionBar)
                    (worker?.let { NativeTranscript(themed, it) } ?: NativeTranscript(themed))
                        .apply { setBackgroundColor(Color.WHITE) }
                        .also { transcript = it }
                },
                update = { it.submitRows(snapshot.value) },
                modifier = Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing),
            )
        }
    }

    private fun body(position: Int): TextView =
        checkNotNull(transcript.findViewHolderForAdapterPosition(position)) { "No attached row $position" }
            .itemView as TextView

    private val verticalLayout get() = transcript.layoutManager as LinearLayoutManager

    @Test fun plainSendDrawsInkOnAllThreeLinesAndKeepsIdentityOnAck() {
        val initial = (0 until 40).map(::historyRow)
        val snapshot = host(initial)
        val text = "第一行\nHi 🙂\nمرحبا"
        val pending = UserTextBlock("optimistic", "local-send", 1, null, text, null, "sending", null, null)
        val echoed = UserTextBlock("server-id", "local-send", 1, null, text, null, "sent", null, null)
        val send = pending.toTranscriptRow(revision = 0, displayedText = text)
        val ack = echoed.toTranscriptRow(revision = 1, displayedText = text)
        assertEquals(send.id, ack.id)
        val beforeSend = compose.runOnIdle {
            snapshot.value = initial + send
            transcript.layoutPasses
        }
        awaitLayoutAfter(beforeSend, initial.size + 1)

        lateinit var sentBody: TextView
        var adapterId = RecyclerView.NO_ID
        val inkRects = compose.runOnIdle {
            val adapter = checkNotNull(transcript.adapter)
            assertTrue(adapter.hasStableIds())
            adapterId = adapter.getItemId(initial.size)
            sentBody = body(initial.size)
            // Distinct ink color keeps black system chrome and missing pixels from passing the test.
            sentBody.setTextColor(Color.rgb(24, 76, 185))
            assertEquals(send.text, sentBody.text.toString())
            assertEquals(3, sentBody.lineCount)
            assertFalse(transcript.canScrollVertically(1))
            val origin = IntArray(2).also(sentBody::getLocationOnScreen)
            val layout = checkNotNull(sentBody.layout)
            (0 until layout.lineCount).map { line ->
                Rect(
                    origin[0] + sentBody.totalPaddingLeft,
                    origin[1] + sentBody.totalPaddingTop + layout.getLineTop(line),
                    origin[0] + sentBody.width - sentBody.totalPaddingRight,
                    origin[1] + sentBody.totalPaddingTop + layout.getLineBottom(line),
                )
            }
        }
        assertRenderedInk(inkRects)

        compose.runOnIdle {
            // The acknowledgement updates the revision, not the identity or body.
            assertTrue(transcript.updateRow(ack))
            assertFalse(transcript.updateRow(send.copy(text = "")))
            snapshot.value = initial + send // stale host snapshot arriving after the ACK
        }
        compose.runOnIdle {
            assertEquals(initial.size + 1, transcript.adapter?.itemCount)
            assertEquals(adapterId, transcript.adapter?.getItemId(initial.size))
            assertSame(sentBody, body(initial.size))
            assertEquals(send.text, sentBody.text.toString())
            assertEquals(3, sentBody.lineCount)
        }
    }

    @Test fun inlinePlanRebindsSameRowAndKeepsTextAndOffsets() {
        val plain = TranscriptRow("same-row", 0, "粗体\ncode")
        host(listOf(plain))
        val decorated = plain.copy(
            revision = 1,
            inline = listOf(TranscriptRun(0, 2, TranscriptStyle.Strong), TranscriptRun(3, 7, TranscriptStyle.Code)),
        )
        lateinit var sameBody: TextView
        val beforeInline = compose.runOnIdle {
            sameBody = body(0)
            assertTrue(transcript.updateRow(decorated))
            transcript.layoutPasses
        }
        awaitLayoutAfter(beforeInline)
        compose.runOnIdle {
            assertSame(sameBody, body(0))
            val native = body(0).text as Spanned
            val common = decorated.toComposeText()
            assertEquals(common.text, native.toString())
            val bold = native.getSpans(0, native.length, StyleSpan::class.java).single()
            assertEquals(Typeface.BOLD, bold.style)
            val code = native.getSpans(0, native.length, TypefaceSpan::class.java).single()
            assertEquals("monospace", code.family)
            assertEquals(common.spanStyles.map { it.start to it.end }, listOf(bold, code).map {
                native.getSpanStart(it) to native.getSpanEnd(it)
            })
        }
    }

    @Test fun prependAndRevisionPayloadKeepHistoricalRowAtItsPixelOffset() {
        val initial = (0 until 80).map(::historyRow)
        host(initial)
        val anchorIndex = 25
        val pixelOffset = -7
        val anchor = initial[anchorIndex]
        val older = (-3 until 0).map(::historyRow)
        var stableId = RecyclerView.NO_ID
        compose.runOnIdle {
            assertTrue(transcript.scrollToRow(anchor.id, pixelOffset))
        }
        val beforePrepend = compose.runOnIdle {
            assertAnchor(anchorIndex, pixelOffset)
            stableId = checkNotNull(transcript.adapter).getItemId(anchorIndex)

            // Submit two history pages and revise an earlier row before RecyclerView can lay out.
            transcript.submitRows(older.drop(1) + initial)
            transcript.submitRows(older + initial)
            assertTrue(transcript.updateRow(initial[anchorIndex - 1].copy(revision = 1, text = "Grows\nby\nlines")))
            transcript.layoutPasses
        }
        awaitLayoutAfter(beforePrepend, initial.size + older.size)

        val revisedPosition = anchorIndex + older.size
        val observer = RowObserver()
        lateinit var anchoredBody: TextView
        val beforeRevision = compose.runOnIdle {
            assertAnchor(revisedPosition, pixelOffset)
            val adapter = checkNotNull(transcript.adapter)
            assertEquals(stableId, adapter.getItemId(revisedPosition))
            anchoredBody = body(revisedPosition)
            adapter.registerAdapterDataObserver(observer)
            assertTrue(transcript.updateRow(anchor.copy(revision = 1, text = "Updated anchor\nSecond line")))
            assertFalse(transcript.updateRow(anchor))
            assertEquals(listOf(revisedPosition), observer.payloadPositions)
            transcript.layoutPasses
        }
        awaitLayoutAfter(beforeRevision)
        compose.runOnIdle {
            assertAnchor(revisedPosition, pixelOffset)
            assertSame(anchoredBody, body(revisedPosition))
            assertEquals("Updated anchor\nSecond line", anchoredBody.text.toString())
            assertEquals(2, anchoredBody.lineCount)
            transcript.adapter?.unregisterAdapterDataObserver(observer)
            transcript.scrollToTail()
        }
        compose.runOnIdle { assertFalse(transcript.canScrollVertically(1)) }
    }

    @Test fun growingTailDoesNotInterruptReadingAndCanBeFollowedOnDemand() {
        val initial = (0 until 70).map(::historyRow)
        host(initial)
        val tallTail = initial.last().copy(revision = 1, text = (1..110).joinToString("\n") { "Line $it" })
        compose.runOnIdle { assertTrue(transcript.scrollToRow(initial[20].id, -7)) }
        compose.runOnIdle {
            assertTrue(transcript.updateRow(tallTail))
        }
        compose.runOnIdle {
            assertAnchor(20, -7)
            transcript.scrollToTail()
        }
        compose.runOnIdle {
            assertEquals(tallTail.text, body(initial.lastIndex).text.toString())
            assertFalse(transcript.canScrollVertically(1))
        }
    }

    @Test fun sameFrameTailRevisionsUseOnePayloadAndLayoutEvenWhenTailOutgrowsViewport() {
        val initial = (0 until 70).map(::historyRow)
        host(initial)
        val short = initial.last()
        val tallTail = short.copy(revision = 2, text = (1..110).joinToString("\n") { "Line $it" })
        val observer = RowObserver()
        lateinit var original: TextView
        var stableId = RecyclerView.NO_ID
        val before = compose.runOnIdle {
            val adapter = checkNotNull(transcript.adapter)
            assertTrue(transcript.hasFixedSize())
            original = body(initial.lastIndex)
            stableId = adapter.getItemId(initial.lastIndex)
            adapter.registerAdapterDataObserver(observer)
            assertTrue(transcript.updateRow(short.copy(revision = 1, text = "One\nTwo")))
            assertTrue(transcript.updateRow(tallTail))
            assertFalse(transcript.updateRow(tallTail.copy(text = "duplicate")))
            assertEquals(listOf(initial.lastIndex), observer.payloadPositions)
            transcript.layoutPasses
        }
        awaitLayoutAfter(before)
        val next = compose.runOnIdle {
            assertEquals(before + 1, transcript.layoutPasses)
            assertEquals(stableId, transcript.adapter?.getItemId(initial.lastIndex))
            assertSame(original, body(initial.lastIndex))
            assertEquals(tallTail.text, original.text.toString())
            assertTrue(original.height > transcript.height)
            assertEquals(transcript.height - transcript.paddingBottom, verticalLayout.getDecoratedBottom(original))
            assertFalse(transcript.canScrollVertically(1))
            // The same ID can schedule a new payload on the next batch.
            assertTrue(transcript.updateRow(tallTail.copy(revision = 3, text = tallTail.text + "\nLast line")))
            assertEquals(listOf(initial.lastIndex, initial.lastIndex), observer.payloadPositions)
            transcript.layoutPasses
        }
        awaitLayoutAfter(next)
        compose.runOnIdle {
            assertEquals(next + 1, transcript.layoutPasses)
            assertTrue(original.text.endsWith("\nLast line"))
            assertFalse(transcript.canScrollVertically(1))
            transcript.adapter?.unregisterAdapterDataObserver(observer)
        }
    }

    @Test fun touchWinsOverAlreadyQueuedTailFollow() {
        val initial = (0 until 70).map(::historyRow)
        host(initial)
        val tail = initial.last()
        val tallTail = tail.copy(revision = 1, text = (1..110).joinToString("\n") { "Line $it" })
        var topPosition = RecyclerView.NO_POSITION
        var topOffset = 0
        var downTime = 0L
        val before = compose.runOnIdle {
            topPosition = verticalLayout.findFirstVisibleItemPosition()
            topOffset = verticalLayout.getDecoratedTop(body(topPosition)) - transcript.paddingTop
            assertTrue(transcript.updateRow(tallTail))
            downTime = SystemClock.uptimeMillis()
            sendTouch(downTime, MotionEvent.ACTION_DOWN, transcript.height / 3f)
            transcript.layoutPasses
        }
        awaitLayoutAfter(before)
        val afterDrag = compose.runOnIdle {
            assertAnchor(topPosition, topOffset)
            assertTrue(transcript.canScrollVertically(1))
            sendTouch(downTime, MotionEvent.ACTION_MOVE, transcript.height * .48f)
            sendTouch(downTime, MotionEvent.ACTION_MOVE, transcript.height * .75f)
            sendTouch(downTime, MotionEvent.ACTION_CANCEL, transcript.height * .75f)
            val reading = verticalLayout.findFirstVisibleItemPosition()
            assertTrue("Finger drag should move toward history", reading < topPosition)
            assertTrue(transcript.updateRow(tallTail.copy(revision = 2, text = tallTail.text + "\nStill reading")))
            reading
        }
        compose.runOnIdle {
            assertEquals(afterDrag, verticalLayout.findFirstVisibleItemPosition())
            assertTrue(transcript.canScrollVertically(1))
        }
    }

    @Test fun completedOlderGenerationIsDroppedAndLatestSnapshotIsImmutable() {
        val initial = (0 until 40).map(::historyRow)
        val worker = ManualDiffDispatcher()
        host(initial, worker)
        val observer = RowObserver()
        val inline = mutableListOf(TranscriptRun(0, 4, TranscriptStyle.Strong))
        val latest = TranscriptRow("latest", 2, "Latest result", inline = inline)
        val input = (initial + latest + historyRow(41)).toMutableList()
        val before = compose.runOnIdle {
            val adapter = checkNotNull(transcript.adapter)
            adapter.registerAdapterDataObserver(observer)
            transcript.submitRows(initial + historyRow(40))
            worker.completeNextOffMain() // The old diff is ready, but the UI callback is still queued.
            transcript.submitRows(input)
            input[initial.size] = historyRow(42)
            inline.clear()
            assertEquals(initial.size, adapter.itemCount)
            assertEquals(1, worker.queued)
            transcript.layoutPasses
        }
        compose.runOnIdle {
            assertEquals(initial.size, transcript.adapter?.itemCount)
            assertTrue(observer.insertions.isEmpty())
        }
        worker.completeNextOffMain()
        awaitLayoutAfter(before, initial.size + 2)
        compose.runOnIdle {
            assertEquals(listOf(initial.size to 2), observer.insertions)
            assertFalse(transcript.updateRow(latest.copy(revision = 1, text = "Late")))
            assertFalse(transcript.scrollToRow("history-40"))
            assertFalse(transcript.scrollToRow("history-42"))
            val rendered = body(initial.size).text as Spanned
            assertEquals(latest.text, rendered.toString())
            assertEquals(4, rendered.getSpanEnd(rendered.getSpans(0, 4, StyleSpan::class.java).single()))
            transcript.adapter?.unregisterAdapterDataObserver(observer)
        }
    }

    @Test fun newTailAcceptsBodyRevisionsWhileItsStructureIsStillPending() {
        val initial = (0 until 40).map(::historyRow)
        val worker = ManualDiffDispatcher()
        host(initial, worker)
        val tail = TranscriptRow("new-tail", 1, "First line")
        val newest = tail.copy(revision = 3, text = "First line\nSecond line\nThird line")
        val before = compose.runOnIdle {
            transcript.submitRows(initial + tail)
            assertTrue(transcript.updateRow(newest))
            assertFalse(transcript.updateRow(tail.copy(revision = 2)))
            assertFalse(transcript.updateRow(TranscriptRow("unknown", 8, "Not in the window")))
            transcript.submitRows(initial + tail)
            assertEquals(1, worker.queued)
            transcript.layoutPasses
        }
        worker.completeNextOffMain()
        awaitLayoutAfter(before, initial.size + 1)
        compose.runOnIdle {
            val body = body(initial.size)
            assertEquals(newest.text, body.text.toString())
            assertEquals(3, body.lineCount)
            assertFalse(transcript.canScrollVertically(1))
        }
    }

    @Test fun contentStreamDoesNotInvalidateStructureAndCommitKeepsTheCurrentReadingAnchor() {
        val initial = (0 until 80).map(::historyRow)
        val worker = ManualDiffDispatcher()
        host(initial, worker)
        val older = (-3 until 0).map(::historyRow)
        val anchorIndex = 31
        val anchor = initial[anchorIndex]
        val neighbor = initial[anchorIndex + 1]
        val offset = -7
        val observer = RowObserver()
        compose.runOnIdle { assertTrue(transcript.scrollToRow(initial[13].id, -3)) }
        compose.runOnIdle {
            assertAnchor(13, -3)
            transcript.submitRows(older + initial)
            assertTrue(transcript.scrollToRow(anchor.id, offset))
        }
        var stableId = RecyclerView.NO_ID
        val before = compose.runOnIdle {
            assertAnchor(anchorIndex, offset)
            val adapter = checkNotNull(transcript.adapter)
            stableId = adapter.getItemId(anchorIndex)
            adapter.registerAdapterDataObserver(observer)
            worker.completeNextOffMain()
            for (revision in 1L..12L) {
                assertTrue(transcript.updateRow(anchor.copy(revision = revision, text = "Resident $revision")))
                transcript.submitRows(older + initial.map {
                    if (it.id == neighbor.id) it.copy(revision = revision, text = "Snapshot $revision") else it
                })
            }
            assertFalse(transcript.updateRow(anchor.copy(revision = 11)))
            assertEquals(0, worker.queued)
            assertEquals(initial.size, adapter.itemCount)
            assertEquals(listOf(anchorIndex), observer.payloadPositions)
            transcript.layoutPasses
        }
        awaitLayoutAfter(before, initial.size + older.size)
        compose.runOnIdle {
            val position = anchorIndex + older.size
            assertAnchor(position, offset)
            assertEquals(stableId, transcript.adapter?.getItemId(position))
            assertEquals("Resident 12", body(position).text.toString())
            assertEquals("Snapshot 12", body(position + 1).text.toString())
            assertEquals(listOf(anchorIndex, position + 1), observer.payloadPositions)
            transcript.adapter?.unregisterAdapterDataObserver(observer)
        }
    }

    @Test fun detachCancelsReadyDiffAndReattachOnlyCommitsNewWork() {
        val initial = (0 until 40).map(::historyRow)
        val worker = ManualDiffDispatcher()
        lateinit var container: FrameLayout
        compose.setContent {
            AndroidView(
                factory = { context ->
                    FrameLayout(context).also { parent ->
                        container = parent
                        transcript = NativeTranscript(context, worker).apply { submitRows(initial) }
                        parent.addView(transcript, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                    }
                },
                modifier = Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing),
            )
        }
        val observer = RowObserver()
        compose.runOnIdle {
            checkNotNull(transcript.adapter).registerAdapterDataObserver(observer)
            transcript.submitRows(initial + historyRow(40))
            worker.completeNextOffMain()
            container.removeView(transcript)
            assertFalse(transcript.isAttachedToWindow)
        }
        val before = compose.runOnIdle {
            assertEquals(initial.size, transcript.adapter?.itemCount)
            assertTrue(observer.insertions.isEmpty())
            transcript.submitRows(initial + historyRow(43))
            assertEquals(0, worker.queued)
            container.addView(transcript, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            assertEquals(1, worker.queued)
            transcript.layoutPasses
        }
        worker.completeNextOffMain()
        awaitLayoutAfter(before, initial.size + 1)
        compose.runOnIdle {
            assertEquals(listOf(initial.size to 1), observer.insertions)
            assertEquals("Message 43", body(initial.size).text.toString())
            assertFalse(transcript.scrollToRow("history-40"))
            transcript.adapter?.unregisterAdapterDataObserver(observer)
        }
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

    private fun sendTouch(downTime: Long, action: Int, y: Float) {
        val event = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), action, transcript.width / 2f, y, 0)
        try {
            transcript.dispatchTouchEvent(event)
        } finally {
            event.recycle()
        }
    }

    private fun assertAnchor(position: Int, offsetPx: Int) {
        assertEquals(position, verticalLayout.findFirstVisibleItemPosition())
        assertEquals(offsetPx, verticalLayout.getDecoratedTop(body(position)) - transcript.paddingTop)
    }

    private fun assertRenderedInk(lines: List<Rect>) {
        val automation = InstrumentationRegistry.getInstrumentation().uiAutomation
        // An initial adapter layout can precede the emulator's presented window buffer.
        // Wait for the pixels, not for semantics, layout, or a blind sleep.
        var lastCapture = "none"
        try {
            compose.waitUntil(timeoutMillis = 5_000) {
                val screenshot = automation.takeScreenshot() ?: return@waitUntil false
                try {
                    val viewport = Rect(0, 0, screenshot.width, screenshot.height)
                    val counts = lines.map { line ->
                        if (!viewport.contains(line)) -1 else (line.top until line.bottom).sumOf { y ->
                            (line.left until line.right).count { x ->
                                val rgb = screenshot.getPixel(x, y)
                                Color.blue(rgb) > Color.red(rgb) + 55 && Color.blue(rgb) > Color.green(rgb) + 35
                            }
                        }
                    }
                    lastCapture = "$viewport counts=$counts lines=$lines"
                    counts.all { it >= 8 }
                } finally {
                    screenshot.recycle()
                }
            }
        } catch (failure: androidx.compose.ui.test.ComposeTimeoutException) {
            throw AssertionError("Expected colored glyph ink on all three lines; last screenshot: $lastCapture", failure)
        }
    }

    private fun historyRow(index: Int) = TranscriptRow("history-$index", 0, "Message $index")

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
            Thread(task, "native-transcript-fixture-diff").start()
            // May be called inside runOnIdle to hold the UI until the result is ready to post.
            task.get(5, TimeUnit.SECONDS)
        }
    }

    private class RowObserver : RecyclerView.AdapterDataObserver() {
        val payloadPositions = mutableListOf<Int>()
        val insertions = mutableListOf<Pair<Int, Int>>()
        override fun onChanged() = error("A row revision must not invalidate the whole adapter")
        override fun onItemRangeInserted(positionStart: Int, itemCount: Int) {
            assertSame(Looper.getMainLooper(), Looper.myLooper())
            insertions += positionStart to itemCount
        }
        override fun onItemRangeChanged(positionStart: Int, itemCount: Int, payload: Any?) {
            assertSame(Looper.getMainLooper(), Looper.myLooper())
            assertEquals(1, itemCount)
            assertNotNull(payload)
            payloadPositions += positionStart
        }
    }
}
