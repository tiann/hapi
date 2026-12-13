package app.hapi.companion.feature.chat

import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.os.Trace
import android.text.TextUtils
import android.util.Log
import android.view.Choreographer
import android.view.ContextThemeWrapper
import android.view.FrameMetrics
import android.view.View
import android.view.ViewTreeObserver
import android.view.Window
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.recyclerview.widget.LinearLayoutManager
import app.hapi.companion.feature.chat.nativeview.NativeTranscript
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * Plain and supported rich-text host comparisons, not product or full Markdown parity.
 * Runs on the real window/vsync clock, without a Compose test rule. No timing budget is a test gate.
 */
class PairedTranscriptBenchmarkTest {
    @Test fun profilePlainTextPairs() = profilePairs(rich = false)
    @Test fun profileRichHistoryPairs() = profilePairs(rich = true)

    private fun profilePairs(rich: Boolean) {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue("Opt in with -e hapiPairedTranscriptBenchmark true", args.getString("hapiPairedTranscriptBenchmark") == "true")
        val pairs = args.getString("hapiPairedTranscriptPairs", "6").toInt().also {
            require(it in 1..100) { "hapiPairedTranscriptPairs must be in 1..100" }
        }
        // Retain the old benchmark-only scroll request as a positive control.
        val forceComposePayloadScroll = args.getString("hapiForceComposePayloadScroll") == "true"
        // Mechanism probe only: strip the interactive link from both hosts, not a product optimization.
        val tailLink = rich && args.getString("hapiDisableRichTailLink") != "true"
        val target = InstrumentationRegistry.getInstrumentation().targetContext
        val out = File(checkNotNull(target.getExternalFilesDir(null)), "paired-transcript-profile")
        check(out.isDirectory || out.mkdirs()) { "Create $out" }
        val raw = File(out, if (rich) "frames-rich-history.jsonl" else "frames.jsonl").apply { writeText("") }
        Log.i(LOG_TAG, "Raw JSONL: ${raw.absolutePath}")

        // Both hosts receive the same prebuilt immutable fixture; construction is outside the timer.
        val fixture = runBlocking { makeFixture(rich, tailLink) }
        // Warm both implementations once; each measured arm gets a new, already-drawn empty host.
        for (kind in HostKind.entries) runArm(kind, fixture, forceComposePayloadScroll)
        for (pair in 1..pairs) {
            val order = HostKind.entries.let { if (pair % 2 == 1) it else it.reversed() }
            val arms = order.mapIndexed { index, kind ->
                runArm(kind, fixture, forceComposePayloadScroll).also { result ->
                    raw.appendText(result.json(pair, index + 1, rich, forceComposePayloadScroll, tailLink).toString() + "\n")
                    for (phase in result.phases) Log.i(LOG_TAG, phase.summary().apply {
                        put("pair", pair)
                        put("host", kind.label)
                    }.toString())
                }
            }
            assertEquals("Pair $pair viewport changed between hosts", arms[0].viewport, arms[1].viewport)
            for ((a, b) in arms[0].phases.zip(arms[1].phases)) {
                assertEquals("Pair $pair ${a.name} checkpoint lines", a.lastDraw.target!!.lines, b.lastDraw.target!!.lines)
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun runArm(kind: HostKind, fixture: Fixture, forceComposePayloadScroll: Boolean): ArmResult =
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            val host = Host(kind, fixture.observedIds, forceComposePayloadScroll)
            val frames = WindowFrames()
            val probe = DrawProbe(host, composeHost = kind == HostKind.Compose)
            host.onComposeTargetDraw = probe::onComposeTargetDraw
            var decor: View? = null
            var refreshRateHz = 0f
            var density = 0f
            var fontScale = 0f
            val shell = Input("empty_shell", null, 0)
            try {
                scenario.onActivity { activity ->
                    val root = activity.window.decorView.also { decor = it }
                    check(root.isHardwareAccelerated) { "FrameMetrics needs a hardware-accelerated window" }
                    refreshRateHz = activity.windowManager.defaultDisplay.refreshRate
                    density = activity.resources.displayMetrics.density
                    fontScale = activity.resources.configuration.fontScale
                    frames.start(activity.window)
                    root.viewTreeObserver.addOnDrawListener(probe)
                    probe.start()
                    probe.publish(shell) {}
                    val theme = ContextThemeWrapper(activity, android.R.style.Theme_Material_Light_NoActionBar)
                    val textColor = Color(TextView(theme).currentTextColor)
                    activity.setContent { host.Content(theme, textColor) }
                }
                val shellDraw = shell.awaitDraw()
                val window = checkNotNull(decor)
                awaitMetrics(shellDraw, frames, window)
                settle()

                val first = Input("first_window", fixture.first.last(), fixture.first.size)
                probe.enqueue(first) { host.submit(fixture.first) }
                val firstPhase = phase(first.name, listOf(first), frames, window)
                settle()

                val append = Input("append", fixture.appended.last(), fixture.appended.size)
                probe.enqueue(append) { host.submit(fixture.appended) }
                val appendPhase = phase(append.name, listOf(append), frames, window)
                settle()

                // Real fixed-cadence inputs (rather than waiting for a draw on each update).
                // An intermediate revision can be coalesced; the raw event still records it.
                val stream = fixture.revisions.map { Input("tail_payload", it, fixture.appended.size) }
                val baseMs = SystemClock.uptimeMillis() + STREAM_INTERVAL_MS
                stream.forEachIndexed { index, input ->
                    probe.enqueue(input, baseMs + index * STREAM_INTERVAL_MS) {
                        host.update(checkNotNull(input.row))
                    }
                }
                val streamPhase = phase("tail_stream", stream, frames, window)
                assertTrue("Expected multiple distinct rendered tail updates", streamPhase.observedCount > 1)
                val phases = mutableListOf(firstPhase, appendPhase, streamPhase)
                val history = fixture.history
                if (history != null) {
                    settle()
                    val anchor = history.initial
                    val ready = Input("history_anchor", anchor, fixture.appended.size, history.initialPosition, requireTail = false)
                    probe.enqueue(ready) { host.openHistory(anchor.id, firstPhase.lastDraw.target!!.heightPx) }
                    val top = requireNotNull(ready.awaitDraw().target).topPx
                    awaitMetrics(requireNotNull(ready.draw), frames, window)
                    settle()
                    val prepend = Input("history_prepend", history.prependAnchor, history.prepend.size,
                        history.prependPosition, requireTail = false, expectedTopPx = top)
                    probe.enqueue(prepend) { host.submit(history.prepend, following = false) }
                    phases += phase(prepend.name, listOf(prepend), frames, window)
                    settle()
                    val rebase = Input("history_rebase", history.rebaseAnchor, history.rebase.size,
                        history.rebasePosition, requireTail = false, expectedTopPx = top)
                    probe.enqueue(rebase) { host.submit(history.rebase, following = false) }
                    phases += phase(rebase.name, listOf(rebase), frames, window)
                }
                ArmResult(kind, shellDraw.viewport, refreshRateHz, density, fontScale, phases)
            } finally {
                try {
                    scenario.onActivity { activity ->
                        probe.close()
                        decor?.viewTreeObserver?.removeOnDrawListener(probe)
                        frames.stop(activity.window)
                    }
                } finally {
                    frames.close()
                }
            }
        }

    private fun awaitMetrics(draw: Draw, probe: WindowFrames, root: View): Frame {
        // HWUI can buffer the most recent four frames waiting for Surface stats (e.g. on API 35).
        // End the measured interval at the target vsync, then drain via subsequent real draws.
        if (!probe.hasFrame(draw.vsyncNs)) settle(drainRoot = root)
        return probe.awaitFrame(draw.vsyncNs)
    }

    private fun phase(name: String, inputs: List<Input>, probe: WindowFrames, root: View): Phase {
        val end = inputs.last().awaitDraw()
        val endFrame = awaitMetrics(end, probe, root)
        val samples = probe.snapshot().filter { frame ->
            val first = inputs.first()
            frame.vsyncNs in minOf(first.publishedNs, first.draw?.vsyncNs ?: endFrame.vsyncNs)..endFrame.vsyncNs
        }
        assertTrue("$name did not produce a measured window frame", samples.any { it == endFrame })
        val sample = checkNotNull(end.target)
        val requested = checkNotNull(inputs.last().row)
        val finalInput = inputs.last()
        assertEquals("$name wrong target position", finalInput.position, sample.position)
        assertTrue("$name target not fully visible: $sample", sample.fullyVisible)
        if (finalInput.requireTail) assertTrue("$name wrong tail: $sample", sample.atTail)
        finalInput.expectedTopPx?.let { top -> assertTrue("${sample.topPx} moved from $top", abs(sample.topPx - top) <= 1) }
        assertTrue("$name folded an explicit newline", sample.lines >= requested.text.count { it == '\n' } + 1)
        assertTrue("$name sent an unapplied input", inputs.all { it.publishedNs != 0L && it.appliedNs >= it.publishedNs })
        return Phase(name, inputs, samples, probe.droppedThrough(endFrame))
    }

    /** Let async work drain for a few vsync opportunities without a blind fixed sleep. */
    private fun settle(drainRoot: View? = null) {
        val ready = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post {
            val choreographer = Choreographer.getInstance()
            choreographer.postFrameCallback(object : Choreographer.FrameCallback {
                private var left = if (drainRoot == null) 4 else 8
                override fun doFrame(frameTimeNanos: Long) {
                    if (--left == 0) {
                        ready.countDown()
                    } else {
                        drainRoot?.invalidate()
                        choreographer.postFrameCallback(this)
                    }
                }
            })
        }
        check(ready.await(TIMEOUT_SECONDS, TimeUnit.SECONDS)) { "Window did not receive real vsync callbacks" }
    }

    private enum class HostKind(val label: String) {
        Compose("compose_lazy_column_basic_text"),
        Native("android_view_recycler_view_text_view"),
    }

    private data class Fixture(
        val first: List<TranscriptRow>,
        val appended: List<TranscriptRow>,
        val revisions: List<TranscriptRow>,
        val history: History? = null,
    ) {
        val observedIds = setOfNotNull(first.last().id, appended.last().id, history?.initial?.id)
    }

    private data class History(
        val initial: TranscriptRow,
        val initialPosition: Int,
        val prepend: List<TranscriptRow>,
        val prependAnchor: TranscriptRow,
        val prependPosition: Int,
        val rebase: List<TranscriptRow>,
        val rebaseAnchor: TranscriptRow,
        val rebasePosition: Int,
    )

    private suspend fun makeFixture(rich: Boolean, tailLink: Boolean): Fixture {
        val cache = MarkdownRenderCache()
        suspend fun model(id: String, text: String, revision: Long = 0): TranscriptRow {
            if (!rich) return TranscriptRow(id, revision, text)
            val plan = cache.transcriptRichPlan(text, preserveSoftBreaks = true)
            check(plan is TranscriptRichPlan.Rich) { "Fixture not supported by the rich projector: $id/$revision" }
            return plan.toTranscriptRow(id, revision)
        }
        val first = (1..20).map { index ->
            model("plain-$index", if (rich) "**Message $index**\n_Transcript_ `row`" else "Message $index\nPlain transcript")
        }
        val middle = if (tailLink) "[Second line](https://example.test)" else "Second line"
        val base = if (rich) "**Streaming reply**\n$middle\n_Third line_" else
            "Streaming reply\nSecond line\nThird line"
        val append = first + model("stream-tail", base)
        val revisions = (1..32).map { revision ->
            val tokens = (1..revision).chunked(8).joinToString("\n") { group ->
                group.joinToString(" ") { if (rich) "`ok`" else "ok" }
            }
            model("stream-tail", "$base\n$tokens", revision.toLong())
        }
        if (!rich) return Fixture(first, append, revisions)
        val anchorIndex = 10
        val anchor = first[anchorIndex]
        val firstWith = { replacement: TranscriptRow -> first.map { if (it.id == anchor.id) replacement else it } }
        val prependedAnchor = model(anchor.id, "**Message 11**\n_Revised_ `row`", 1)
        val rebasedAnchor = model(anchor.id, "**Message 11**\n_Rebased_ `row`", 2)
        val older = (1..48).map { model("older-$it", "**Older $it**\nSecond `line`") }
        val appended = model("newer-while-reading", "**Newer row**\nSecond `line`")
        val prepend = older + firstWith(prependedAnchor) + revisions.last()
        val rebase = older.drop(24) + firstWith(rebasedAnchor) + revisions.last() + appended
        return Fixture(first, append, revisions, History(anchor, anchorIndex, prepend, prependedAnchor,
            older.size + anchorIndex, rebase, rebasedAnchor, older.size - 24 + anchorIndex))
    }

    private class Slot(initial: TranscriptRow) {
        val id = initial.id
        val row = mutableStateOf(initial)
    }

    private class Host(
        private val kind: HostKind,
        private val observedIds: Set<String>,
        private val forceComposePayloadScroll: Boolean,
    ) {
        var viewport = IntSize.Zero
            private set
        private val rows = mutableStateOf<List<Slot>>(emptyList())
        private var byId = emptyMap<String, Slot>()
        private val list = LazyListState()
        private lateinit var native: NativeTranscript
        // Only the two probe targets get callbacks; no snapshot writes in draw.
        private val lineCounts = HashMap<String, Int>()
        var onComposeTargetDraw: ((TranscriptRow) -> Unit)? = null

        @Composable fun Content(theme: ContextThemeWrapper, textColor: Color) {
            CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
                Box(
                    Modifier.fillMaxSize().background(Color.White).windowInsetsPadding(WindowInsets.safeDrawing),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(Modifier.widthIn(max = 320.dp).heightIn(max = 400.dp).fillMaxSize().onSizeChanged { viewport = it }) {
                        if (kind == HostKind.Compose) {
                            LazyColumn(Modifier.fillMaxSize(), state = list, reverseLayout = true) {
                                items(rows.value, key = { it.id }) { slot ->
                                    val row = slot.row.value
                                    val observed = row.id in observedIds
                                    SelectionContainer(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
                                        val modifier = Modifier.fillMaxWidth().then(if (observed) Modifier.drawWithContent {
                                            drawContent()
                                            onComposeTargetDraw?.invoke(row)
                                        } else Modifier)
                                        val style = TextStyle(
                                            color = textColor,
                                            fontFamily = FontFamily.SansSerif,
                                            fontSize = 16.sp,
                                            platformStyle = PlatformTextStyle(includeFontPadding = true),
                                        )
                                        val onLayout: ((androidx.compose.ui.text.TextLayoutResult) -> Unit)? =
                                            if (observed) ({ layout -> lineCounts[row.id] = layout.lineCount }) else null
                                        if (row.inline.isEmpty() && row.links.isEmpty()) {
                                            BasicText(row.text, modifier = modifier, style = style, onTextLayout = onLayout)
                                        } else {
                                            val annotated = remember(row) { row.toComposeText {} }
                                            BasicText(annotated, modifier = modifier, style = style, onTextLayout = onLayout)
                                        }
                                    }
                                }
                            }
                        } else {
                            AndroidView(
                                factory = { NativeTranscript(theme, onLink = {}).apply { layoutDirection = View.LAYOUT_DIRECTION_LTR }.also { native = it } },
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    }
                }
            }
        }

        fun openHistory(id: String, rowHeightPx: Int) {
            if (kind == HostKind.Native) {
                check(native.scrollToRow(id, viewport.height - rowHeightPx))
            } else {
                val reversedIndex = rows.value.indexOfFirst { it.id == id }
                check(reversedIndex >= 0)
                list.requestScrollToItem(reversedIndex)
            }
        }

        fun submit(snapshot: List<TranscriptRow>, following: Boolean = true) {
            if (kind == HostKind.Native) {
                native.submitRows(snapshot)
                return
            }
            val slots = snapshot.map { row ->
                byId[row.id]?.also { if (row.revision > it.row.value.revision) it.row.value = row } ?: Slot(row)
            }
            byId = slots.associateBy { it.id }
            // Reverse layout puts index 0 at the bottom; new structure must follow it rather than
            // preserving the old bottom stable key. Content-only updates already keep this anchor.
            if (following) list.requestScrollToItem(0)
            rows.value = slots.asReversed()
        }

        fun update(row: TranscriptRow) {
            if (kind == HostKind.Native) {
                check(native.updateRow(row)) { "Native host did not accept ${row.id} revision ${row.revision}" }
            } else {
                val slot = checkNotNull(byId[row.id])
                check(row.revision > slot.row.value.revision)
                // In reverse layout an already visible index 0 at zero offset stays
                // bottom-pinned while it grows. Re-requesting a scroll for this
                // payload can enqueue a stale layout before the new text composes.
                if (forceComposePayloadScroll) list.requestScrollToItem(0)
                slot.row.value = row
            }
        }

        fun readTarget(input: Input, row: TranscriptRow, composeDraw: TranscriptRow?): Target? {
            val rowCount = input.rowCount
            if (kind == HostKind.Native) {
                val count = native.adapter?.itemCount
                if (count != rowCount) return input.reject("native rows=$count expected=$rowCount")
                val position = input.position
                val body = native.findViewHolderForAdapterPosition(position)?.itemView as? TextView
                    ?: return input.reject("native position=$position not attached")
                val textMatches = TextUtils.equals(body.text, row.text)
                if (!textMatches || body.layout == null || !body.isTextSelectable) {
                    return input.reject("native textMatches=$textMatches actualLength=${body.length()} " +
                        "expectedLength=${row.text.length} layout=${body.layout != null} selectable=${body.isTextSelectable}")
                }
                val manager = native.layoutManager as LinearLayoutManager
                val first = manager.findFirstVisibleItemPosition()
                val last = manager.findLastVisibleItemPosition()
                return Target(
                    position, body.lineCount, body.height, last - first + 1,
                    body.top >= native.paddingTop && body.bottom <= native.height - native.paddingBottom,
                    position == rowCount - 1 && last == position && !native.canScrollVertically(1),
                    body.top,
                )
            }
            val info = list.layoutInfo
            if (info.totalItemsCount != rowCount) return input.reject("compose rows=${info.totalItemsCount} expected=$rowCount")
            val wantedIndex = rowCount - 1 - input.position
            val item = info.visibleItemsInfo.firstOrNull { it.index == wantedIndex && it.key == row.id }
                ?: return input.reject("compose target ${row.id} not visible, first=${list.firstVisibleItemIndex} offset=${list.firstVisibleItemScrollOffset}")
            // Text layout may not notify for a text-only paint with unchanged geometry.
            // The per-text draw modifier supplies the revision that actually reached drawing.
            if (composeDraw != row) return input.reject("compose did not draw ${row.id}/${row.revision}")
            val lines = lineCounts[row.id] ?: return input.reject("compose no text layout for ${row.id}")
            return Target(
                rowCount - 1 - item.index, lines, item.size, info.visibleItemsInfo.size,
                item.offset >= info.viewportStartOffset && item.offset + item.size <= info.viewportEndOffset,
                input.position == rowCount - 1 && list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset == 0,
                info.viewportEndOffset - item.offset - item.size,
            )
        }
    }

    private data class Target(
        val position: Int,
        val lines: Int,
        val heightPx: Int,
        val visibleRows: Int,
        val fullyVisible: Boolean,
        val atTail: Boolean,
        val topPx: Int,
    ) {
        fun json() = JSONObject()
            .put("position", position).put("lines", lines).put("heightPx", heightPx).put("visibleRows", visibleRows)
            .put("fullyVisible", fullyVisible).put("atTail", atTail).put("topPx", topPx)
    }

    private data class Draw(val observedNs: Long, val vsyncNs: Long, val viewport: IntSize, val target: Target?)

    private class Input(
        val name: String,
        val row: TranscriptRow?,
        val rowCount: Int,
        val position: Int = rowCount - 1,
        val requireTail: Boolean = true,
        val expectedTopPx: Int? = null,
    ) {
        var scheduledUptimeMs = 0L
        @Volatile var publishedNs = 0L
        @Volatile var appliedNs = 0L
        @Volatile var draw: Draw? = null
        @Volatile var error: Throwable? = null
        @Volatile private var lastRejection: String? = null
        val done = CountDownLatch(1)

        fun reject(detail: String): Nothing? {
            lastRejection = detail
            return null
        }

        fun awaitDraw(): Draw {
            check(done.await(TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
                "No draw for $name/${row?.revision} (published=$publishedNs applied=$appliedNs lastRejected=$lastRejection)"
            }
            error?.let { throw AssertionError("Failed to publish $name/${row?.revision}", it) }
            return checkNotNull(draw)
        }

        fun json() = JSONObject().apply {
            put("revision", row?.revision)
            put("rowId", row?.id)
            put("rows", rowCount)
            put("expectedPosition", position)
            put("expectedTopPx", expectedTopPx ?: JSONObject.NULL)
            put("bodyUtf16Length", row?.text?.length)
            put("scheduledUptimeMs", scheduledUptimeMs)
            put("publishNs", publishedNs)
            put("applyReturnedNs", appliedNs)
            put("drawObservedNs", draw?.observedNs ?: JSONObject.NULL)
            put("drawVsyncNs", draw?.vsyncNs ?: JSONObject.NULL)
            put("target", draw?.target?.json() ?: JSONObject.NULL)
        }
    }

    private class DrawProbe(private val host: Host, private val composeHost: Boolean) :
        ViewTreeObserver.OnDrawListener, Choreographer.FrameCallback {
        private val handler = Handler(Looper.getMainLooper())
        private var pending: Input? = null
        private var vsyncNs = 0L
        private var lastObservedVsync = 0L

        fun start() {
            Choreographer.getInstance().postFrameCallback(this)
        }

        override fun doFrame(frameTimeNanos: Long) {
            vsyncNs = frameTimeNanos
            Choreographer.getInstance().postFrameCallback(this)
        }

        fun enqueue(input: Input, atUptimeMs: Long = SystemClock.uptimeMillis(), apply: () -> Unit) {
            input.scheduledUptimeMs = atUptimeMs
            handler.postAtTime({ publish(input, apply) }, atUptimeMs)
        }

        fun publish(input: Input, apply: () -> Unit) {
            pending = input
            Trace.beginSection("HapiPairedTranscript:${input.name}")
            try {
                input.publishedNs = System.nanoTime()
                apply()
                input.appliedNs = System.nanoTime()
            } catch (e: Exception) {
                input.error = e
                pending = null
                input.done.countDown()
            } finally {
                Trace.endSection()
            }
        }

        override fun onDraw() {
            if (!composeHost || pending?.row == null) capture(composeDraw = null)
        }

        fun onComposeTargetDraw(row: TranscriptRow) {
            if (pending?.row?.id == row.id) capture(composeDraw = row)
        }

        private fun capture(composeDraw: TranscriptRow?) {
            val input = pending ?: return
            if (host.viewport == IntSize.Zero) {
                input.reject("empty viewport")
                return
            }
            val target = input.row?.let { host.readTarget(input, it, composeDraw) ?: return }
            if (target != null && (!target.fullyVisible || (input.requireTail && !target.atTail))) {
                input.reject("textMatches=true viewport=${host.viewport} target=$target")
                return
            }
            // OnDraw checks the native TextView layout; Compose reports after the row's draw.
            // FrameMetrics must still confirm the hardware window frame for this vsync.
            if (vsyncNs == 0L || vsyncNs == lastObservedVsync) return
            lastObservedVsync = vsyncNs
            input.draw = Draw(System.nanoTime(), vsyncNs, host.viewport, target)
            pending = null
            input.done.countDown()
        }

        fun close() {
            Choreographer.getInstance().removeFrameCallback(this)
            handler.removeCallbacksAndMessages(null)
            pending = null
        }
    }

    private data class Frame(
        val intendedNs: Long,
        val vsyncNs: Long,
        val durationsNs: List<Long>,
        val droppedBefore: Int,
        val cumulativeDrops: Int,
    ) {
        fun json() = JSONArray(listOf(intendedNs, vsyncNs) + durationsNs + droppedBefore)
    }

    /** The same hardware-window FrameMetrics approach as ChatFrameProfileTest, keyed by vsync. */
    private class WindowFrames {
        private val thread = HandlerThread("PairedTranscriptFrames").apply { start() }
        private val gate = java.lang.Object()
        private val frames = mutableListOf<Frame>()
        private var drops = 0
        private var registered = false
        private val listener = Window.OnFrameMetricsAvailableListener { _, metrics, dropped ->
            val intended = metrics.getMetric(FrameMetrics.INTENDED_VSYNC_TIMESTAMP)
            val vsync = metrics.getMetric(FrameMetrics.VSYNC_TIMESTAMP)
            val values = listOf(
                metrics.getMetric(FrameMetrics.TOTAL_DURATION),
                metrics.getMetric(FrameMetrics.LAYOUT_MEASURE_DURATION),
                metrics.getMetric(FrameMetrics.DRAW_DURATION),
                metrics.getMetric(FrameMetrics.SYNC_DURATION),
                metrics.getMetric(FrameMetrics.COMMAND_ISSUE_DURATION),
                metrics.getMetric(FrameMetrics.SWAP_BUFFERS_DURATION),
                if (Build.VERSION.SDK_INT >= 31) metrics.getMetric(FrameMetrics.DEADLINE) else -1L,
                metrics.getMetric(FrameMetrics.FIRST_DRAW_FRAME),
            )
            synchronized(gate) {
                drops += dropped
                frames += Frame(intended, vsync, values, dropped, drops)
                gate.notifyAll()
            }
        }

        fun start(window: Window) {
            window.addOnFrameMetricsAvailableListener(listener, Handler(thread.looper))
            registered = true
        }

        fun hasFrame(vsyncNs: Long): Boolean = synchronized(gate) { matching(vsyncNs) != null }

        private fun matching(vsyncNs: Long): Frame? = frames.lastOrNull { it.vsyncNs == vsyncNs }
            ?: frames.lastOrNull { it.intendedNs == vsyncNs }

        fun awaitFrame(vsyncNs: Long): Frame = synchronized(gate) {
            val deadline = SystemClock.uptimeMillis() + TIMEOUT_SECONDS * 1_000
            var match = matching(vsyncNs)
            while (match == null) {
                val remaining = deadline - SystemClock.uptimeMillis()
                check(remaining > 0) { "No hardware FrameMetrics for draw at vsync $vsyncNs (${frames.size} reports, $drops dropped)" }
                gate.wait(remaining)
                match = matching(vsyncNs)
            }
            match
        }

        fun snapshot(): List<Frame> = synchronized(gate) { frames.toList() }
        fun droppedThrough(frame: Frame): Int = frame.cumulativeDrops

        fun stop(window: Window) {
            if (registered) window.removeOnFrameMetricsAvailableListener(listener)
        }

        fun close() {
            thread.quitSafely()
            thread.join(TimeUnit.SECONDS.toMillis(TIMEOUT_SECONDS))
        }
    }

    private data class Phase(val name: String, val events: List<Input>, val frames: List<Frame>, val droppedThroughPhase: Int) {
        val lastDraw get() = checkNotNull(events.last().draw)
        val observedCount get() = events.count { it.draw != null }

        fun summary() = JSONObject().apply {
            put("phase", name)
            put("inputs", events.size)
            put("observedTargetDraws", observedCount)
            put("windowFrames", frames.size)
            put("droppedReportsSinceShell", droppedThroughPhase)
            put("lastPublishToDrawMs", (lastDraw.observedNs - events.last().publishedNs) / 1e6)
            put("target", lastDraw.target?.json())
        }

        fun json() = summary().apply {
            put("events", JSONArray(events.map { it.json() }))
            put("frames", JSONArray(frames.map { it.json() }))
        }
    }

    private data class ArmResult(
        val kind: HostKind,
        val viewport: IntSize,
        val refreshRateHz: Float,
        val density: Float,
        val fontScale: Float,
        val phases: List<Phase>,
    ) {
        fun json(pair: Int, order: Int, rich: Boolean, forceComposePayloadScroll: Boolean, tailLink: Boolean) = JSONObject().apply {
            put("schemaVersion", 1)
            put("scope", if (rich) "supported_rich_text_and_history_hosts_not_full_product_parity" else
                "synthetic_plain_text_hosts_not_product_or_rich_text_parity")
            put("clock", "monotonic_ns_window_draw_and_frame_metrics_not_surface_presentation")
            put("pair", pair)
            put("order", order)
            put("host", kind.label)
            put("drawObservedBoundary", when (kind) {
                HostKind.Compose -> "after_compose_target_draw_content"
                HostKind.Native -> "window_on_draw_after_native_target_layout"
            })
            put("api", Build.VERSION.SDK_INT)
            put("device", Build.MODEL)
            put("viewportWidthPx", viewport.width)
            put("viewportHeightPx", viewport.height)
            put("density", density)
            put("fontScale", fontScale)
            put("refreshRateHz", refreshRateHz)
            put("fontSp", 16)
            put("rowHorizontalPaddingDp", 16)
            put("rowVerticalPaddingDp", 8)
            put("selectable", true)
            put("streamIntervalMs", STREAM_INTERVAL_MS)
            put("tailInteractiveLink", tailLink)
            put("composePayloadScrollPolicy", if (forceComposePayloadScroll) "force_index_zero" else "preserve_bottom_anchor")
            put("frameColumns", JSONArray(listOf(
                "intendedVsyncNs", "vsyncNs", "totalNs", "layoutMeasureNs", "drawNs", "syncNs",
                "commandIssueNs", "swapBuffersNs", "deadlineNs", "firstDrawFrame", "droppedReportsBefore",
            )))
            put("phases", JSONArray(phases.map { it.json() }))
        }
    }

    private companion object {
        const val LOG_TAG = "HapiPairedTranscript"
        const val STREAM_INTERVAL_MS = 50L
        const val TIMEOUT_SECONDS = 8L
    }
}
