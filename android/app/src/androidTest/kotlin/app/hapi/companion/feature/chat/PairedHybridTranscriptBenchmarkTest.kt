package app.hapi.companion.feature.chat

import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.os.Trace
import android.view.Choreographer
import android.view.View
import android.view.ViewTreeObserver
import android.view.Window
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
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
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCompositionContext
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.companion.feature.chat.nativeview.HybridFixtureAction
import app.hapi.companion.feature.chat.nativeview.HybridFixtureActions
import app.hapi.companion.feature.chat.nativeview.HybridTranscriptRowsFixture
import app.hapi.companion.feature.chat.nativeview.NativeComposeSlotItem
import app.hapi.companion.feature.chat.nativeview.NativeTranscript
import app.hapi.companion.feature.chat.nativeview.NativeTranscriptItem
import app.hapi.companion.feature.chat.nativeview.rememberNativeComposeSlotHost
import app.hapi.companion.ui.markdown.LocalMarkdownRenderCache
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatAttachment
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test

/**
 * Paired hybrid-host comparison over the stock row renderer. Both hosts consume the exact same
 * message window: the Compose arm is a [LazyColumn] of stock [TranscriptMessageContent] rows; the
 * native arm is a [NativeTranscript] with the same card rows in recycled Compose slots and the
 * prepared rich-text row on a TextView. Neither host reimplements a card, attachment, or send row.
 *
 * Phases: first mixed-window draw, an optimistic three-line send, its in-place acknowledgement,
 * a real click expanding the tool group, and the attachment thumbnail's arrival. Pass criteria are
 * semantic and real-rendering checks — displayed stock semantics nodes, per-line ink read with
 * `UiAutomation.takeScreenshot` from the presented window, row visibility and count — and no
 * timing budget is a gate. Both hosts share the same row-root `drawWithContent` checkpoint, so no
 * host-specific draw delay is compared; the horizontal numbers are the Window
 * [android.view.FrameMetrics] frames only.
 *
 * Opt in: `-e hapiPairedHybridStockBenchmark true` (pairs via `-e hapiPairedHybridStockPairs N`).
 * Raw events and frames go to `paired-transcript-profile/frames-hybrid-stock.jsonl`, summarized by
 * `scripts/paired-hybrid-stock-summary.py`. Content is prepared before the timers for BOTH arms,
 * so this is a pre-projected host comparison, not a first-open end-to-end benchmark and not a
 * cold Markdown parse measurement (cold open is collected separately).
 */
class PairedHybridTranscriptBenchmarkTest {
    @get:Rule val compose = createEmptyComposeRule()

    @Test fun profileHybridStockPairs() {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue("Opt in with -e hapiPairedHybridStockBenchmark true",
            args.getString("hapiPairedHybridStockBenchmark") == "true")
        val pairs = args.getString("hapiPairedHybridStockPairs", "3").toInt().also {
            require(it in 1..100) { "hapiPairedHybridStockPairs must be in 1..100" }
        }
        val target = InstrumentationRegistry.getInstrumentation().targetContext
        val out = File(checkNotNull(target.getExternalFilesDir(null)), "paired-transcript-profile")
        check(out.isDirectory || out.mkdirs()) { "Create $out" }
        val raw = File(out, "frames-hybrid-stock.jsonl").apply { writeText("") }
        val events = mutableListOf<HybridFixtureAction>()

        // Warm both hosts once; every measured arm gets a fresh activity and a fresh fixture.
        for (kind in HostKind.entries) runArm(kind, events)
        for (pair in 1..pairs) {
            val order = HostKind.entries.let { if (pair % 2 == 1) it else it.reversed() }
            val arms = order.mapIndexed { index, kind ->
                runArm(kind, events).also { result ->
                    raw.appendText(result.json(pair, index + 1).toString() + "\n")
                }
            }
            assertEquals("Pair $pair viewport changed between hosts", arms[0].viewport, arms[1].viewport)
            for ((a, b) in arms[0].phases.zip(arms[1].phases)) {
                assertEquals("Pair $pair ${a.event.name} replayed a different window", a.event.shape(), b.event.shape())
                for (phase in listOf(a, b)) {
                    val event = phase.event
                    assertTrue("${event.name} target row not fully visible: ${event.target}", event.fullyVisible)
                    for ((key, value) in event.checks) when (value) {
                        is Boolean -> assertTrue("${event.name} check $key failed", value)
                        is Int -> assertTrue("${event.name} check $key=$value failed", value > 0)
                    }
                    event.inkBands?.let { bands ->
                        assertEquals("${event.name} ink band count", 3, bands.size)
                        assertTrue("${event.name} lost line ink: $bands", bands.all { it > 4 })
                    }
                }
            }
        }
    }

    private enum class HostKind(val label: String) {
        Compose("compose_lazy_column_stock_content"),
        Native("android_view_recycler_view_hybrid_stock"),
    }

    // ------------------------------------------------------------------ fixture

    /** One hybrid row. The same row drives both hosts; [pending] renders the stock waiting shape. */
    private class HybridRow(
        val key: String,
        val revision: Long,
        val block: VisibleChatBlock?,
        val nativeText: TranscriptRow? = null,
        val pending: Boolean = false,
        val toolOnly: Boolean = false,
        val footer: ResponseFooter? = null,
    )

    private class ArmFixture(
        val base: List<HybridRow>,
        val sendPending: HybridRow,
        val sendAck: HybridRow,
        val attachmentArrived: HybridRow,
        val cache: MarkdownRenderCache,
        val toolGroup: ToolGroupBlock,
        val toolMemberId: String,
        val attachmentKey: String,
        val sendKey: String,
        val tailKey: String,
    ) {
        val positions: Map<String, Int> = base.mapIndexed { index, row -> row.key to index }.toMap()
        val toolGroupKey: String get() = toolGroup.transcriptKey
    }

    private fun makeArmFixture(): ArmFixture {
        val stock = HybridTranscriptRowsFixture()
        val cache = MarkdownRenderCache()
        val fillers = (0 until 4).map { index ->
            userBlock("hybrid-filler-$index", "hybrid-local-filler-$index", "History filler $index")
        }
        // Tail order: failed text, the staged attachment (file chip only), the tool group with the
        // response footer, the standalone tool, rich text, the plain prompt, then filler history.
        val baseBlocks = fillers +
            listOf(stock.plain, stock.rich, stock.standaloneTool, stock.toolGroup, attachmentBlock(staged = false), stock.failedTextOnly)
        val groups = messageLayout(baseBlocks)
        val footers = buildResponseFooters(baseBlocks, emptyMap())
        val richRow = runBlocking { stock.richRow(cache) }
        val base = baseBlocks.mapIndexed { index, block ->
            HybridRow(
                key = block.transcriptKey,
                revision = 0,
                block = block,
                nativeText = if (block === stock.rich) richRow else null,
                toolOnly = groups.toolOnly[index],
                footer = footers[block.stableId],
            )
        }
        val sendText = "第一行 Alpha\n第二行 Beta\n第三行 Gamma"
        val sendKey = "user-local:hybrid-local-send-3l"
        val sendPending = HybridRow(
            sendKey, 0,
            UserTextBlock("hybrid-send-3l", "hybrid-local-send-3l", SEND_TIME, null, sendText, null, "sending", null, null),
            pending = true,
        )
        // The acknowledgement keeps the same localId (row key) and hands over the server id.
        val sendAck = HybridRow(
            sendKey, 1,
            UserTextBlock("hybrid-echo-3l", "hybrid-local-send-3l", SEND_TIME, SEND_TIME, sendText, null, "sent", null, null),
        )
        val attachmentKey = "user-local:hybrid-local-attach-3"
        val attachmentArrived = HybridRow(attachmentKey, 1, attachmentBlock(staged = true))
        return ArmFixture(
            base, sendPending, sendAck, attachmentArrived, cache, stock.toolGroup,
            stock.toolGroup.tools.first().id, attachmentKey, sendKey, base.last().key,
        )
    }

    /** Failed send row whose image attachment arrives in a later revision (file chip first). */
    private fun attachmentBlock(staged: Boolean): UserTextBlock {
        val file = ChatAttachment("hybrid-file", HybridTranscriptRowsFixture.FILE_NAME, "application/pdf", 2_048.0,
            "/uploads/${HybridTranscriptRowsFixture.FILE_NAME}")
        val attachments = if (staged) {
            listOf(file, ChatAttachment("hybrid-image", HybridTranscriptRowsFixture.IMAGE_NAME, "image/png", 111.0,
                "/uploads/${HybridTranscriptRowsFixture.IMAGE_NAME}", previewUrl = "data:image/png;base64,$CHECKERBOARD_PNG"))
        } else {
            listOf(file)
        }
        return UserTextBlock(
            "hybrid-attach-3", "hybrid-local-attach-3", ATTACH_TIME, null,
            "Please review these attachments.", attachments, "failed", null, null,
        )
    }

    private fun userBlock(id: String, localId: String, text: String): UserTextBlock =
        UserTextBlock(id, localId, HISTORY_TIME, HISTORY_TIME, text, null, "sent", null, null)

    // ------------------------------------------------------------------ hosts

    private class RowSlot(initial: HybridRow) {
        val key = initial.key
        val row = mutableStateOf(initial)
    }

    private inner class Host(
        private val kind: HostKind,
        private val fx: ArmFixture,
        private val probe: DrawProbe,
        private val events: MutableList<HybridFixtureAction>,
    ) {
        var viewport = IntSize.Zero
            private set
        private val rowSlots = mutableStateOf<List<RowSlot>>(emptyList())
        private var byId = emptyMap<String, RowSlot>()
        private val lazy = LazyListState()
        private lateinit var platform: NativeTranscript

        @Composable
        fun Content() {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalMarkdownRenderCache provides fx.cache) {
                    HybridFixtureActions({ events += it }) {
                        Box(
                            Modifier.fillMaxSize().background(Color.White).windowInsetsPadding(WindowInsets.safeDrawing),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(Modifier.widthIn(max = 320.dp).heightIn(max = 400.dp).fillMaxSize().onSizeChanged { viewport = it }) {
                                if (kind == HostKind.Compose) {
                                    LazyColumn(Modifier.fillMaxSize(), state = lazy) {
                                        items(rowSlots.value, key = { it.key }) { slot ->
                                            HybridRowContent(slot.row.value, Modifier, probe)
                                        }
                                    }
                                } else {
                                    val parent = rememberCompositionContext()
                                    val slotHost = rememberNativeComposeSlotHost(parent)
                                    AndroidView(
                                        factory = { context ->
                                            NativeTranscript(context, slotHost, onLink = {
                                                events += HybridFixtureAction.OpenLink(it)
                                            }).also { platform = it }
                                        },
                                        modifier = Modifier.fillMaxSize(),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        fun submit(entries: List<HybridRow>) {
            if (kind == HostKind.Native) {
                platform.submitItems(entries.map(::toNativeItem))
                return
            }
            val slots = entries.map { entry ->
                byId[entry.key]?.also { slot ->
                    if (entry.revision >= slot.row.value.revision) slot.row.value = entry
                } ?: RowSlot(entry)
            }
            byId = slots.associateBy { it.key }
            // The product transcript follows the tail this way (ChatTranscript requestScrollToItem(last, MAX_VALUE)).
            lazy.requestScrollToItem(max(0, slots.size - 1), Int.MAX_VALUE)
            rowSlots.value = slots
        }

        fun revise(entry: HybridRow) {
            if (kind == HostKind.Native) {
                check(platform.updateItem(toNativeItem(entry))) { "Native host rejected ${entry.key} r${entry.revision}" }
            } else {
                checkNotNull(byId[entry.key]) { "Compose host has no slot for ${entry.key}" }.row.value = entry
            }
        }

        fun goTo(key: String) {
            val position = checkNotNull(fx.positions[key]) { "No position for $key" }
            if (kind == HostKind.Native) {
                check(platform.scrollToRow(key))
            } else {
                lazy.requestScrollToItem(position)
            }
        }

        private fun toNativeItem(entry: HybridRow): NativeTranscriptItem {
            entry.nativeText?.let { return NativeTranscriptItem.Text(it) }
            return NativeComposeSlotItem(
                entry.key, entry.revision, checkNotNull(entry.block).contentKind, entry.block,
            ) { modifier -> HybridRowContent(entry, modifier, probe) }
        }

        /** Reads the target row's visibility; both hosts report the same fields. Call on the UI thread. */
        fun readTarget(position: Int, rowCount: Int): Target {
            if (kind == HostKind.Native) {
                val adapter = checkNotNull(platform.adapter)
                check(adapter.itemCount == rowCount) { "native rows=${adapter.itemCount} expected=$rowCount" }
                val holder = checkNotNull(platform.findViewHolderForAdapterPosition(position)) {
                    "native position=$position not attached"
                }
                val manager = platform.layoutManager as LinearLayoutManager
                val first = manager.findFirstVisibleItemPosition()
                val last = manager.findLastVisibleItemPosition()
                return Target(
                    position, holder.itemView.height, last - first + 1,
                    holder.itemView.top >= platform.paddingTop &&
                        holder.itemView.bottom <= platform.height - platform.paddingBottom,
                    position == rowCount - 1 && last == position && !platform.canScrollVertically(1),
                    holder.itemView.top,
                )
            }
            val info = lazy.layoutInfo
            check(info.totalItemsCount == rowCount) { "compose rows=${info.totalItemsCount} expected=$rowCount" }
            val item = checkNotNull(info.visibleItemsInfo.firstOrNull { it.index == position }) {
                "compose position=$position not visible (first=${lazy.firstVisibleItemIndex})"
            }
            return Target(
                position, item.size, info.visibleItemsInfo.size,
                item.offset >= info.viewportStartOffset && item.offset + item.size <= info.viewportEndOffset,
                position == rowCount - 1 && info.visibleItemsInfo.last().index == rowCount - 1 && !lazy.canScrollForward,
                item.offset,
            )
        }
    }

    /** The shared row renderer: stock card content inside one instrumented wrapper box. */
    @Composable
    private fun HybridRowContent(entry: HybridRow, modifier: Modifier, probe: DrawProbe) {
        Box(
            modifier.fillMaxWidth().padding(horizontal = 12.dp).drawWithContent {
                drawContent()
                // A native in-place rebind lands mid-layout: the next draw can still carry the
                // old content. The captured entry's revision says which one actually rendered.
                probe.onRowDraw(entry.key, size, entry.revision)
            },
        ) {
            if (entry.pending) {
                // The stock waiting shape: the bubble plus the real send-status line.
                Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
                    UserTextBlockView(entry.block as UserTextBlock)
                    MessageActionsRow(alignEnd = true, sendStatus = { WaitingStatusLine() })
                }
            } else {
                TranscriptMessageContent(
                    block = checkNotNull(entry.block),
                    toolOnly = entry.toolOnly,
                    basePath = HybridTranscriptRowsFixture.BASE_PATH,
                    footer = entry.footer,
                )
            }
        }
    }

    /** The production waiting row's status line: the icon, the words, the spinner. */
    @Composable
    private fun WaitingStatusLine() {
        val ink = sendLineInk(SendLineSurface.Panel)
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            SendStatusIcon(SendPhase.Sending, ink)
            BasicText(
                text = stringResource(SendPhase.Sending.label),
                style = sendLineStyle.copy(color = ink),
                maxLines = 1,
            )
        }
    }

    // ------------------------------------------------------------------ arm runner

    private fun runArm(kind: HostKind, events: MutableList<HybridFixtureAction>): ArmResult {
        val fx = makeArmFixture()
        val probe = DrawProbe()
        val host = Host(kind, fx, probe, events)
        val frames = WindowFrames()
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val phases = mutableListOf<Phase>()
        var decor: View? = null
        var refreshRateHz = 0f
        var density = 0f
        var fontScale = 0f
        try {
            ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
                val shell = Event("shell", null, 0, 0)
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
                    activity.setContent { host.Content() }
                }
                val shellDraw = probe.awaitWindowDraw(shell.publishedNs)
                awaitMetrics(shellDraw, frames, checkNotNull(decor))
                settle()
                val root = checkNotNull(decor)

                // 1. First draw of the mixed window (tool group, attachments, rich text, failures).
                val first = Event("first_window", fx.tailKey, 0, fx.base.size)
                probe.enqueue(first) { host.submit(fx.base) }
                phases += runPhase(first, probe, frames, root) { event ->
                    event.target = onMain { host.readTarget(fx.positions.getValue(fx.tailKey), fx.base.size) }
                    firstWindowChecks(fx)
                }
                settle()

                // 2. The optimistic three-line send lands in its own row with the real send line.
                val send = Event("send_three_lines", fx.sendKey, 0, fx.base.size + 1)
                probe.enqueue(send) { host.submit(fx.base + fx.sendPending) }
                phases += runPhase(send, probe, frames, root) { event ->
                    event.target = onMain { host.readTarget(fx.base.size, fx.base.size + 1) }
                    event.inkBands = sendChecks(root)
                }
                settle()

                // 3. The acknowledgement replaces the waiting row in place under the same localId.
                val ack = Event("send_ack", fx.sendKey, 1, fx.base.size + 1)
                probe.enqueue(ack) { host.revise(fx.sendAck) }
                phases += runPhase(ack, probe, frames, root, requireRevision = ack.revision) { event ->
                    event.target = onMain { host.readTarget(fx.base.size, fx.base.size + 1) }
                    event.inkBands = ackChecks(root)
                }
                settle()

                // 4. A real click expands the tool group; the row must grow and draw the member.
                onMain { host.goTo(fx.toolGroupKey) }
                settle()
                val groupHeight = checkNotNull(probe.rowHeight(fx.toolGroupKey)) { "No draw for the group row" }
                val expand = Event("tool_expand", fx.toolGroupKey, 1, fx.base.size + 1)
                expand.publishedNs = System.nanoTime()
                compose.onNodeWithTag("tool-group-header-${fx.toolGroup.id}", useUnmergedTree = true).performClick()
                expand.appliedNs = System.nanoTime()
                phases += runPhase(expand, probe, frames, root, minHeightPx = groupHeight) { event ->
                    event.target = onMain { host.readTarget(fx.positions.getValue(fx.toolGroupKey), fx.base.size + 1) }
                    compose.onNodeWithTag("tool-group-row-press-${fx.toolMemberId}", useUnmergedTree = true).assertIsDisplayed()
                    event.check("memberDisplayed", true)
                    val grew = checkNotNull(probe.rowHeight(fx.toolGroupKey)) - groupHeight
                    event.check("rowGrewPx", max(1, grew))
                }
                settle()

                // 5. The thumbnail arrives in a revision: the row grows, then the image shows ink.
                onMain { host.goTo(fx.attachmentKey) }
                settle()
                val attachHeight = checkNotNull(probe.rowHeight(fx.attachmentKey)) { "No draw for the attachment row" }
                val arrive = Event("attachment_row_update", fx.attachmentKey, 1, fx.base.size + 1)
                probe.enqueue(arrive) { host.revise(fx.attachmentArrived) }
                phases += runPhase(arrive, probe, frames, root, minHeightPx = attachHeight, requireRevision = arrive.revision) { event ->
                    // Time the draw of the new row revision. Sample the presented image separately:
                    // the on-device screenshot probe itself may induce more frames.
                    event.check("thumbnailInkPx", awaitThumbnailInk(root))
                    event.target = onMain { host.readTarget(fx.positions.getValue(fx.attachmentKey), fx.base.size + 1) }
                }
            }
            return ArmResult(kind, host.viewport, refreshRateHz, density, fontScale, phases)
        } finally {
            try {
                instrumentation.runOnMainSync {
                    probe.close()
                    decor?.viewTreeObserver?.removeOnDrawListener(probe)
                }
            } finally {
                frames.stop()
            }
        }
    }

    /** Runs one measured operation: publish, await the row draw, metrics, then the checks. */
    private fun runPhase(
        event: Event,
        probe: DrawProbe,
        frames: WindowFrames,
        root: View,
        minHeightPx: Int = 0,
        requireRevision: Long = 0,
        checks: (Event) -> Unit,
    ): Phase {
        val key = checkNotNull(event.rowKey)
        // The instrumentation rule supplies the same Compose clock for both hosts. Do not park
        // the rule thread on a latch before a post-update composition has had a chance to run.
        compose.waitUntil(TIMEOUT_SECONDS * 1_000L) {
            event.publishedNs != 0L && probe.hasRowDraw(key, event.publishedNs, minHeightPx, requireRevision)
        }
        val draw = probe.awaitRowDraw(key, event.publishedNs, minHeightPx, requireRevision)
        event.draw = draw
        val endFrame = awaitMetrics(draw, frames, root)
        checks(event)
        event.check("fullyVisible", event.target?.fullyVisible == true)
        // A row at the end of the window must also be the one the viewport follows.
        event.target?.takeIf { it.position == event.rows - 1 }?.let { event.check("atTail", it.atTail) }
        val samples = frames.snapshot().filter { frame ->
            frame.vsyncNs in minOf(event.publishedNs, draw.vsyncNs)..endFrame.vsyncNs
        }
        assertTrue("${event.name} produced no measured window frame", samples.any { it == endFrame })
        return Phase(event, samples, frames.droppedThrough(endFrame))
    }

    // ------------------------------------------------------------------ pass checks (real semantics + ink)

    private fun firstWindowChecks(fx: ArmFixture) {
        compose.onNodeWithTag("tool-group-header-${fx.toolGroup.id}", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText(HybridTranscriptRowsFixture.FILE_NAME, useUnmergedTree = true).assertIsDisplayed()
    }

    private fun sendChecks(root: View): List<Int> {
        compose.onNodeWithTag("chat-user-prompt-plain", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("send-spinner", useUnmergedTree = true).assertIsDisplayed()
        return awaitPromptInk(root)
    }

    private fun ackChecks(root: View): List<Int> {
        compose.onNodeWithTag("send-spinner", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithText(sendStatusLabel(), substring = true, useUnmergedTree = true).assertDoesNotExist()
        return awaitPromptInk(root)
    }

    private fun sendStatusLabel(): String =
        InstrumentationRegistry.getInstrumentation().targetContext.getString(SendPhase.Sending.label)

    /** Per-third ink of the prompt node, read from the presented window via UiAutomation. */
    private fun awaitPromptInk(root: View): List<Int> {
        val node = compose.onNodeWithTag("chat-user-prompt-plain", useUnmergedTree = true)
        val deadline = SystemClock.uptimeMillis() + 10_000
        var last: List<Int> = emptyList()
        while (true) {
            val bounds = node.fetchSemanticsNode().boundsInWindow
            val bitmap = screenCrop(root, bounds)
            if (bitmap != null) {
                last = (0 until 3).map { band ->
                    val from = band * bitmap.height / 3
                    val to = (band + 1) * bitmap.height / 3
                    (from until to).sumOf { y -> (0 until bitmap.width).count { x -> isInk(bitmap.getPixel(x, y)) } }
                }
                if (last.all { it > 4 }) return last
            }
            check(SystemClock.uptimeMillis() < deadline) { "three-line prompt lost ink: $last" }
            Thread.sleep(50)
        }
    }

    /** Waits for the thumbnail's semantics, then for real ink on the presented screen. */
    private fun awaitThumbnailInk(root: View): Int {
        compose.waitUntil(10_000) {
            compose.onAllNodes(hasContentDescription(HybridTranscriptRowsFixture.IMAGE_NAME), useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty()
        }
        val deadline = SystemClock.uptimeMillis() + 10_000
        while (true) {
            val nodes = compose.onAllNodes(hasContentDescription(HybridTranscriptRowsFixture.IMAGE_NAME), useUnmergedTree = true)
                .fetchSemanticsNodes()
            val bounds = nodes.firstOrNull()?.boundsInWindow
            if (bounds != null) {
                val colors = screenCrop(root, bounds)?.let { bitmap ->
                    try {
                        var blue = 0
                        var gold = 0
                        for (y in 0 until bitmap.height) for (x in 0 until bitmap.width) {
                            val pixel = bitmap.getPixel(x, y)
                            val r = (pixel shr 16) and 255
                            val g = (pixel shr 8) and 255
                            val b = pixel and 255
                            if (b > r + 80 && b > g + 40) blue++
                            if (r > b + 100 && g > b + 65) gold++
                        }
                        blue to gold
                    } finally {
                        bitmap.recycle()
                    }
                }
                if (colors != null && colors.first > 8 && colors.second > 8) return colors.first + colors.second
            }
            check(SystemClock.uptimeMillis() < deadline) { "thumbnail never showed ink" }
            Thread.sleep(50)
        }
    }

    private fun isInk(pixel: Int): Boolean {
        if (pixel ushr 24 <= 179) return false
        val r = (pixel shr 16) and 0xFF
        val g = (pixel shr 8) and 0xFF
        val b = pixel and 0xFF
        return 0.2126f * r + 0.7152f * g + 0.0722f * b < 90f
    }

    /** Crops the node's window-space bounds out of a full-screen UiAutomation screenshot. */
    private fun screenCrop(root: View, bounds: Rect): Bitmap? {
        val location = IntArray(2).also { root.getLocationOnScreen(it) }
        val left = max(0, bounds.left.toInt() + location[0])
        val top = max(0, bounds.top.toInt() + location[1])
        val right = min(bounds.right.toInt() + location[0], location[0] + root.width)
        val bottom = min(bounds.bottom.toInt() + location[1], location[1] + root.height)
        if (right - left <= 0 || bottom - top <= 0) return null
        val shot = InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot() ?: return null
        return try {
            val clampedLeft = min(left, max(0, shot.width - 1))
            val clampedTop = min(top, max(0, shot.height - 1))
            val width = min(right - left, shot.width - clampedLeft)
            val height = min(bottom - top, shot.height - clampedTop)
            if (width <= 0 || height <= 0) null else Bitmap.createBitmap(shot, clampedLeft, clampedTop, width, height)
        } finally {
            shot.recycle()
        }
    }

    private fun <T> onMain(block: () -> T): T {
        var value: Any? = null
        InstrumentationRegistry.getInstrumentation().runOnMainSync { value = block() }
        @Suppress("UNCHECKED_CAST")
        return value as T
    }

    // ------------------------------------------------------------------ probe + metrics

    private class RowDraw(val observedNs: Long, val vsyncNs: Long, val widthPx: Int, val heightPx: Int, val revision: Long)

    /**
     * Records real draws: window-level OnDraw for the shell, and the row-root drawWithContent
     * wrapper for both hosts' card rows — the same checkpoint for both, no host-specific delay.
     */
    private class DrawProbe : Choreographer.FrameCallback, ViewTreeObserver.OnDrawListener {
        private val handler = Handler(Looper.getMainLooper())
        private val gate = java.lang.Object()
        @Volatile private var vsyncNs = 0L
        private val rowDraws = HashMap<String, MutableList<RowDraw>>()
        private val windowDraws = mutableListOf<RowDraw>()

        fun start() {
            Choreographer.getInstance().postFrameCallback(this)
        }

        override fun doFrame(frameTimeNanos: Long) {
            vsyncNs = frameTimeNanos
            Choreographer.getInstance().postFrameCallback(this)
        }

        override fun onDraw() {
            synchronized(gate) {
                windowDraws += RowDraw(System.nanoTime(), vsyncNs, 0, 0, 0L)
                gate.notifyAll()
            }
        }

        fun onRowDraw(key: String, size: Size, revision: Long) {
            synchronized(gate) {
                rowDraws.getOrPut(key) { mutableListOf() } +=
                    RowDraw(System.nanoTime(), vsyncNs, size.width.toInt(), size.height.toInt(), revision)
                gate.notifyAll()
            }
        }

        fun publish(event: Event, apply: () -> Unit) {
            handler.post {
                Trace.beginSection("HapiPairedHybridStock:${event.name}")
                try {
                    event.publishedNs = System.nanoTime()
                    apply()
                    event.appliedNs = System.nanoTime()
                } finally {
                    Trace.endSection()
                }
            }
        }

        fun enqueue(event: Event, apply: () -> Unit) = publish(event, apply)

        fun awaitWindowDraw(afterNs: Long): RowDraw {
            val deadline = SystemClock.uptimeMillis() + TIMEOUT_SECONDS * 1_000
            while (true) {
                synchronized(gate) {
                    windowDraws.lastOrNull { it.observedNs >= afterNs }?.let { return it }
                    val remaining = deadline - SystemClock.uptimeMillis()
                    check(remaining > 0) { "Window never drew after publish" }
                    gate.wait(min(remaining, 50L))
                }
            }
        }

        fun hasRowDraw(key: String, afterNs: Long, minHeightPx: Int, minRevision: Long): Boolean = synchronized(gate) {
            rowDraws[key]?.any { it.observedNs >= afterNs && it.heightPx > minHeightPx && it.revision >= minRevision } == true
        }

        fun awaitRowDraw(key: String, afterNs: Long, minHeightPx: Int, minRevision: Long): RowDraw {
            val deadline = SystemClock.uptimeMillis() + TIMEOUT_SECONDS * 1_000
            while (true) {
                synchronized(gate) {
                    rowDraws[key]?.firstOrNull {
                        it.observedNs >= afterNs && it.heightPx > minHeightPx && it.revision >= minRevision
                    }?.let { return it }
                    val remaining = deadline - SystemClock.uptimeMillis()
                    val history = rowDraws[key]
                    check(remaining > 0) {
                        "Row $key never drew taller than $minHeightPx px after publish " +
                            "(draws=${history?.size ?: 0} lastHeight=${history?.lastOrNull()?.heightPx ?: -1})"
                    }
                    gate.wait(min(remaining, 50L))
                }
            }
        }

        fun rowHeight(key: String): Int? = synchronized(gate) { rowDraws[key]?.lastOrNull()?.heightPx }

        fun close() {
            Choreographer.getInstance().removeFrameCallback(this)
            handler.removeCallbacksAndMessages(null)
        }
    }

    /** The same hardware-window FrameMetrics collection as PairedTranscriptBenchmarkTest. */
    private class WindowFrames {
        private val thread = HandlerThread("PairedHybridStockFrames").apply { start() }
        private val gate = java.lang.Object()
        private val frames = mutableListOf<Frame>()
        private var drops = 0
        private var registered: Window? = null
        private val listener = Window.OnFrameMetricsAvailableListener { _, metrics, dropped ->
            val intended = metrics.getMetric(android.view.FrameMetrics.INTENDED_VSYNC_TIMESTAMP)
            val vsync = metrics.getMetric(android.view.FrameMetrics.VSYNC_TIMESTAMP)
            val values = listOf(
                metrics.getMetric(android.view.FrameMetrics.TOTAL_DURATION),
                metrics.getMetric(android.view.FrameMetrics.LAYOUT_MEASURE_DURATION),
                metrics.getMetric(android.view.FrameMetrics.DRAW_DURATION),
                metrics.getMetric(android.view.FrameMetrics.SYNC_DURATION),
                metrics.getMetric(android.view.FrameMetrics.COMMAND_ISSUE_DURATION),
                metrics.getMetric(android.view.FrameMetrics.SWAP_BUFFERS_DURATION),
                if (Build.VERSION.SDK_INT >= 31) metrics.getMetric(android.view.FrameMetrics.DEADLINE) else -1L,
                metrics.getMetric(android.view.FrameMetrics.FIRST_DRAW_FRAME),
            )
            synchronized(gate) {
                drops += dropped
                frames += Frame(intended, vsync, values, dropped, drops)
                gate.notifyAll()
            }
        }

        fun start(window: Window) {
            window.addOnFrameMetricsAvailableListener(listener, Handler(thread.looper))
            registered = window
        }

        fun hasFrame(vsyncNs: Long): Boolean = synchronized(gate) { matching(vsyncNs) != null }

        private fun matching(vsyncNs: Long): Frame? = frames.lastOrNull { it.vsyncNs == vsyncNs }
            ?: frames.lastOrNull { it.intendedNs == vsyncNs }

        fun awaitFrame(vsyncNs: Long): Frame = synchronized(gate) {
            val deadline = SystemClock.uptimeMillis() + TIMEOUT_SECONDS * 1_000
            var match = matching(vsyncNs)
            while (match == null) {
                val remaining = deadline - SystemClock.uptimeMillis()
                check(remaining > 0) { "No hardware FrameMetrics for vsync $vsyncNs (${frames.size} reports, $drops dropped)" }
                gate.wait(remaining)
                match = matching(vsyncNs)
            }
            match
        }

        /** The latest frame after the given vsync, or null within the timeout (ink already there). */
        fun awaitFrameAfter(vsyncNs: Long, timeoutMs: Long): Frame? = synchronized(gate) {
            val deadline = SystemClock.uptimeMillis() + timeoutMs
            var match = frames.lastOrNull { it.vsyncNs > vsyncNs }
            while (match == null) {
                val remaining = deadline - SystemClock.uptimeMillis()
                if (remaining <= 0) return null
                gate.wait(remaining)
                match = frames.lastOrNull { it.vsyncNs > vsyncNs }
            }
            match
        }

        fun snapshot(): List<Frame> = synchronized(gate) { frames.toList() }

        fun droppedThrough(frame: Frame): Int = frame.cumulativeDrops

        fun stop() {
            registered?.removeOnFrameMetricsAvailableListener(listener)
            registered = null
            thread.quitSafely()
            thread.join(TimeUnit.SECONDS.toMillis(TIMEOUT_SECONDS))
        }
    }

    /** HWUI can buffer the most recent frames waiting for Surface stats; drain with real draws. */
    private fun awaitMetrics(draw: RowDraw, frames: WindowFrames, root: View): Frame {
        if (!frames.hasFrame(draw.vsyncNs)) settle(drainRoot = root)
        return frames.awaitFrame(draw.vsyncNs)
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

    // ------------------------------------------------------------------ JSON

    private class Target(
        val position: Int,
        val heightPx: Int,
        val visibleRows: Int,
        val fullyVisible: Boolean,
        val atTail: Boolean,
        val topPx: Int,
    ) {
        fun json() = JSONObject()
            .put("position", position).put("heightPx", heightPx).put("visibleRows", visibleRows)
            .put("fullyVisible", fullyVisible).put("atTail", atTail).put("topPx", topPx)
    }

    private class Event(val name: String, val rowKey: String?, val revision: Long, val rows: Int) {
        @Volatile var publishedNs = 0L
        @Volatile var appliedNs = 0L
        var draw: RowDraw? = null
        var target: Target? = null
        var inkBands: List<Int>? = null
        val checks = mutableMapOf<String, Any>()

        fun check(key: String, value: Any) {
            checks[key] = value
        }

        fun shape(): Triple<String, Int, Long> = Triple(name, rows, revision)

        val fullyVisible: Boolean get() = target?.fullyVisible == true

        fun json(): JSONObject = JSONObject().apply {
            put("name", name)
            put("rowKey", rowKey)
            put("revision", revision)
            put("rows", rows)
            put("publishNs", publishedNs)
            put("applyReturnedNs", appliedNs)
            put("drawObservedNs", draw?.observedNs ?: JSONObject.NULL)
            put("drawVsyncNs", draw?.vsyncNs ?: JSONObject.NULL)
            put("drawHeightPx", draw?.heightPx ?: JSONObject.NULL)
            put("drawRevision", draw?.revision ?: JSONObject.NULL)
            put("target", target?.json() ?: JSONObject.NULL)
            put("checks", JSONObject().apply { for ((key, value) in checks) put(key, value) })
            put("inkBands", JSONArray(inkBands ?: emptyList<Int>()))
        }
    }

    private class Phase(val event: Event, val frames: List<Frame>, val droppedThroughPhase: Int) {
        fun json(): JSONObject = JSONObject().apply {
            put("phase", event.name)
            put("publishToDrawMs", ((event.draw?.observedNs ?: 0L) - event.publishedNs) / 1e6)
            put("applyToDrawMs", ((event.draw?.observedNs ?: 0L) - event.appliedNs) / 1e6)
            put("observedTargetDraws", if (event.draw != null) 1 else 0)
            put("windowFrames", frames.size)
            put("droppedReportsSinceShell", droppedThroughPhase)
            put("target", event.target?.json() ?: JSONObject.NULL)
            put("checks", JSONObject().apply { for ((key, value) in event.checks) put(key, value) })
            put("inkBands", JSONArray(event.inkBands ?: emptyList<Int>()))
            put("events", JSONArray(listOf(event.json())))
            put("frames", JSONArray(frames.map { it.json() }))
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

    private class ArmResult(
        val kind: HostKind,
        val viewport: IntSize,
        val refreshRateHz: Float,
        val density: Float,
        val fontScale: Float,
        val phases: List<Phase>,
    ) {
        fun json(pair: Int, order: Int) = JSONObject().apply {
            put("schemaVersion", 1)
            put("scope", "shared_stock_tools_attachments_send_receipt_rows_content_prepared_outside_timers")
            put("clock", "monotonic_ns_window_draw_and_frame_metrics_not_surface_presentation")
            put("pair", pair)
            put("order", order)
            put("host", kind.label)
            put("drawObservedBoundary", "row_root_draw_with_content_wrapper_shared_by_both_hosts")
            put("api", Build.VERSION.SDK_INT)
            put("device", Build.MODEL)
            put("viewportWidthPx", viewport.width)
            put("viewportHeightPx", viewport.height)
            put("viewportMaxWidthDp", 320)
            put("viewportMaxHeightDp", 400)
            put("rowHorizontalPaddingDp", 12)
            put("density", density)
            put("fontScale", fontScale)
            put("refreshRateHz", refreshRateHz)
            put("frameColumns", JSONArray(listOf(
                "intendedVsyncNs", "vsyncNs", "totalNs", "layoutMeasureNs", "drawNs", "syncNs",
                "commandIssueNs", "swapBuffersNs", "deadlineNs", "firstDrawFrame", "droppedReportsBefore",
            )))
            put("phases", JSONArray(phases.map { it.json() }))
        }
    }

    private companion object {
        const val TIMEOUT_SECONDS = 10L
        val SEND_TIME = 1_797_000_008_000L
        val ATTACH_TIME = 1_797_000_006_000L
        val HISTORY_TIME = 1_797_000_001_000L
        // The fixture's checkerboard PNG, duplicated so the shared fixture file stays untouched.
        const val CHECKERBOARD_PNG =
            "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAANklEQVR4nGP4digMK1Ip2IgVkaqeYdSCUQuGgAXUMgiX+lELRi0YChZQyyBc6kctGLVgCFgAAEYG/L2nRBIBAAAAAElFTkSuQmCC"
    }
}
