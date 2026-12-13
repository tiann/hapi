package app.hapi.companion.feature.chat

import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.os.Trace
import android.view.Choreographer
import android.view.FrameMetrics
import android.view.View
import android.view.ViewTreeObserver
import android.view.Window
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.ui.markdown.LocalMarkdownRenderCache
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.math.min
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

/** Real window clock and the product list, no AndroidComposeTestRule or parser prewarming. */
class LiveTranscriptFrameProfileTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    @Suppress("DEPRECATION")
    @Test fun profileColdWindowAndLiveProse() {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue(args.getString("hapiLiveTranscriptProfile") == "true")
        val label = args.getString("hapiProfileArm", "unlabelled")
        val withLink = args.getString("hapiLiveTranscriptLink") == "true"
        val withCode = args.getString("hapiLiveTranscriptCode") == "true"
        val tailBody = when {
            withCode -> liveBody + (if (withLink) " [readable reference](https://example.test/docs)" else "") + liveCode
            withLink -> liveBody + " [readable reference](https://example.test/docs)"
            else -> liveBody
        }
        val output = checkNotNull(instrumentation.targetContext.getExternalFilesDir(null))
        val sample = File(output, "live-transcript-frames.json").apply { delete() }
        val cache = MarkdownRenderCache()
        val rows = fixture(tailBody)
        val revisions = (2L..33L).map { revision ->
            rows.dropLast(1) + assistant("live-tail", 40, tailBody + " word".repeat(revision.toInt() - 1))
        }
        val state = mutableStateOf(state(emptyList(), 0))
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            lateinit var window: Window
            lateinit var decor: View
            val probe = Probe()
            try {
                var refreshRate = 0f
                scenario.onActivity { host ->
                    window = host.window
                    decor = window.decorView
                    refreshRate = host.windowManager.defaultDisplay.refreshRate
                    probe.attach(window, decor)
                    host.setContent {
                        HapiTheme(darkTheme = false, dynamicColor = false) {
                            CompositionLocalProvider(LocalMarkdownRenderCache provides cache) {
                                ChatTranscript(
                                    state.value, ChatHistoryPagingState(), 0, false,
                                    onViewport = { _, _ -> }, onLayout = { _, _ -> },
                                    onRetryHistory = {}, onJumpToLatest = {},
                                    onFirstContentDraw = { probe.firstDraw() },
                                    onTailDisplayed = { revision, _ -> revision?.let(probe::receipt) },
                                )
                            }
                        }
                    }
                }
                instrumentation.waitForIdleSync()
                probe.drain(decor)
                scenario.onActivity {
                    probe.publish(1L) { state.value = state(rows, 1L) }
                }
                val first = probe.await(1L)
                val firstContent = probe.awaitFirstDraw()
                probe.drain(decor)
                val open = probe.phase("cold_window", 1L, 1L, first)
                    .put("firstContentDraw", JSONArray(listOf(firstContent.observedNs, firstContent.vsyncNs)))

                val handler = Handler(Looper.getMainLooper())
                val start = SystemClock.uptimeMillis() + 120
                revisions.forEachIndexed { index, next ->
                    val revision = index + 2L
                    handler.postAtTime({ probe.publish(revision) { state.value = state(next, revision) } }, start + index * 50L)
                }
                val end = probe.await(33L)
                probe.drain(decor)
                val live = probe.phase("live_tail", 2L, 33L, end)
                assertTrue("The test must see multiple actual window frames", live.getJSONArray("frames").length() > 10)
                assertTrue("The product must draw successive revisions", live.getJSONArray("receipts").length() > 1)
                sample.writeText(JSONObject().apply {
                    put("arm", label)
                    put("api", Build.VERSION.SDK_INT)
                    put("device", Build.MODEL)
                    put("refreshRateHz", refreshRate)
                    put("windowWidthPx", decor.width)
                    put("windowHeightPx", decor.height)
                    put("rows", rows.size)
                    put("intervalMs", 50)
                    put("interactiveTailLink", withLink)
                    put("liveCodeFence", withCode)
                    put("boundary", "product_transcript_draw_receipt_not_glyph_or_surface_presentation")
                    put("phases", JSONArray(listOf(open, live)))
                }.toString())
            } finally {
                scenario.onActivity { probe.detach(window, decor) }
                probe.join()
            }
        }
    }

    private fun state(rows: List<VisibleChatBlock>, revision: Long) = ChatUiState(
        sessionId = "profile-live-real", header = ChatHeaderUi("Live profile", active = true, thinking = rows.isNotEmpty()),
        flavor = null, basePath = null, blocks = rows, permissionOverrides = emptyMap(),
        hasMore = false, isLoadingOlder = false, isSyncingTail = false, isInitialLoading = false,
        loadFailed = false, warning = null, tailRevision = 0,
        historyVersion = if (rows.isEmpty()) 0 else 1,
        messagesVersion = revision, readThroughRevision = revision.takeIf { it > 0 },
    )

    private fun fixture(tailBody: String): List<VisibleChatBlock> = buildList {
        repeat(19) { index ->
            add(UserTextBlock("sent-$index", "local-$index", index.toLong(), null, "What changed in chapter $index?", null, null, null, null))
            add(assistant("done-$index", index, "**Chapter $index**\n\nA complete answer with an inline `example`."))
        }
        add(UserTextBlock("latest-question", "local-last", 39, null, "Write a short review", null, null, null, null))
        add(assistant("live-tail", 40, tailBody))
    }

    private fun assistant(id: String, time: Int, text: String) = AgentTextBlock(id, null, time.toLong(), null, text = text, meta = null)

    private class Probe : Choreographer.FrameCallback, ViewTreeObserver.OnDrawListener {
        private val lock = Object()
        private val statsThread = HandlerThread("LiveTranscriptFrameMetrics").apply { start() }
        private val frames = mutableListOf<Frame>()
        private val publications = LinkedHashMap<Long, Long>()
        private val receipts = LinkedHashMap<Long, Receipt>()
        private var firstContent: Receipt? = null
        private var vsyncNs = 0L
        private var lastDrawVsyncNs = 0L
        private var active = false
        private val listener = Window.OnFrameMetricsAvailableListener { _, metrics, drops ->
            synchronized(lock) {
                frames += Frame(
                    metrics.getMetric(FrameMetrics.VSYNC_TIMESTAMP),
                    metrics.getMetric(FrameMetrics.TOTAL_DURATION),
                    metrics.getMetric(FrameMetrics.LAYOUT_MEASURE_DURATION),
                    metrics.getMetric(FrameMetrics.DRAW_DURATION),
                    if (Build.VERSION.SDK_INT >= 31) metrics.getMetric(FrameMetrics.DEADLINE) else -1L,
                    drops,
                )
                lock.notifyAll()
            }
        }

        fun attach(window: Window, decor: View) {
            active = true
            window.addOnFrameMetricsAvailableListener(listener, Handler(statsThread.looper))
            decor.viewTreeObserver.addOnDrawListener(this)
            Choreographer.getInstance().postFrameCallback(this)
        }

        override fun doFrame(frameTimeNanos: Long) {
            if (!active) return
            vsyncNs = frameTimeNanos
            Choreographer.getInstance().postFrameCallback(this)
        }

        override fun onDraw() {
            lastDrawVsyncNs = vsyncNs
        }

        fun publish(revision: Long, action: () -> Unit) {
            Trace.beginSection("HapiLiveTranscript:publish")
            try {
                synchronized(lock) { publications[revision] = System.nanoTime() }
                action()
            } finally {
                Trace.endSection()
            }
        }

        fun receipt(revision: Long) {
            synchronized(lock) {
                receipts.putIfAbsent(revision, Receipt(System.nanoTime(), lastDrawVsyncNs))
                lock.notifyAll()
            }
        }

        fun firstDraw() = synchronized(lock) {
            if (firstContent == null) firstContent = Receipt(System.nanoTime(), lastDrawVsyncNs)
            lock.notifyAll()
        }

        fun await(revision: Long): Receipt = await("draw receipt $revision") { receipts[revision] }
        fun awaitFirstDraw(): Receipt = await("first viewport draw") { firstContent }

        private fun <T : Any> await(what: String, condition: () -> T?): T {
            val deadline = SystemClock.uptimeMillis() + 10_000L
            synchronized(lock) {
                while (true) {
                    condition()?.let { return it }
                    val remaining = deadline - SystemClock.uptimeMillis()
                    check(remaining > 0) { "Missing $what; published=${publications.keys}, receipts=${receipts.keys}" }
                    lock.wait(remaining)
                }
            }
        }

        fun drain(root: View) {
            val finished = java.util.concurrent.CountDownLatch(1)
            root.post {
                val choreographer = Choreographer.getInstance()
                choreographer.postFrameCallback(object : Choreographer.FrameCallback {
                    private var remaining = 8
                    override fun doFrame(frameTimeNanos: Long) {
                        if (--remaining == 0) finished.countDown()
                        else {
                            root.invalidate()
                            choreographer.postFrameCallback(this)
                        }
                    }
                })
            }
            check(finished.await(10, TimeUnit.SECONDS)) { "No hardware window vsyncs" }
        }

        fun phase(name: String, from: Long, to: Long, end: Receipt): JSONObject {
            await("FrameMetrics for revision $to") { frames.firstOrNull { it.vsyncNs == end.vsyncNs } }
            return synchronized(lock) {
                val published = checkNotNull(publications[from])
                val firstReceiptVsync = receipts.entries.firstOrNull { it.key in from..to }?.value?.vsyncNs ?: end.vsyncNs
                val firstContentVsync = if (from == 1L) firstContent?.vsyncNs ?: firstReceiptVsync else firstReceiptVsync
                val start = minOf(published, firstReceiptVsync, firstContentVsync)
                JSONObject().apply {
                    put("phase", name)
                    put("frames", JSONArray(frames.filter { it.vsyncNs in min(start, end.vsyncNs)..end.vsyncNs }.map { it.json() }))
                    put("publications", JSONArray(publications.filterKeys { it in from..to }.map { (revision, ns) -> JSONArray(listOf(revision, ns)) }))
                    put("receipts", JSONArray(receipts.filterKeys { it in from..to }.map { (revision, r) -> JSONArray(listOf(revision, r.observedNs, r.vsyncNs)) }))
                }
            }
        }

        fun detach(window: Window, decor: View) {
            active = false
            Choreographer.getInstance().removeFrameCallback(this)
            window.removeOnFrameMetricsAvailableListener(listener)
            decor.viewTreeObserver.removeOnDrawListener(this)
            statsThread.quitSafely()
        }

        fun join() { statsThread.join(5_000) }
    }

    private data class Receipt(val observedNs: Long, val vsyncNs: Long)
    private data class Frame(val vsyncNs: Long, val totalNs: Long, val layoutNs: Long, val drawNs: Long, val deadlineNs: Long, val drops: Int) {
        fun json() = JSONArray(listOf(vsyncNs, totalNs, layoutNs, drawNs, deadlineNs, drops))
    }

    private companion object {
        val liveCode = "\n\n```kotlin\n" + (1..20).joinToString("\n") { "val entry$it = $it // simulated tool result" }
        val liveBody = (1..12).joinToString("\n\n") { "Completed part $it with **formatted words** and a stable line." } + "\n\nCurrently writing:"
    }
}
