package app.hapi.companion.feature.chat.trace

import android.util.Log
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import kotlin.math.roundToInt

internal val LocalPromptDrawRecorder = compositionLocalOf<PromptDrawRecorder?> { null }
internal enum class PromptDrawPhase { Pending, Failed, Settled }
internal enum class PromptDrawRoute { Plain, Markdown }

/** A receipt from app draw, not proof of text pixels or Surface presentation. */
internal data class PromptDrawReceipt(
    val row: Int,
    val phase: PromptDrawPhase,
    val expectsBody: Boolean,
    val bubblePx: IntSize,
    val route: PromptDrawRoute?,
    val bodyDrawSeen: Boolean,
    val bodyPx: IntSize?,
    val bodyOffsetPx: IntOffset?,
    /** Visible text-view bounds relative to the text view's own origin. */
    val clippedBodyPx: IntRect?,
    val lines: Int?,
    /** Extent of line boxes, not glyph pixels. */
    val lineBoxesPx: IntRect?,
    val overflow: Boolean?,
) {
    fun toLogLine() = "row=$row phase=$phase expectsBody=$expectsBody bubble=$bubblePx " +
        "route=${route ?: "none"} bodyDrawSeen=$bodyDrawSeen bodyPx=$bodyPx bodyOffsetPx=$bodyOffsetPx " +
        "clippedBodyPx=$clippedBodyPx " +
        "lines=$lines lineBoxesPx=$lineBoxesPx overflow=$overflow"
}

/** Main-thread, screen-local and opt-in. No text, URLs, or wire/local IDs are ever emitted. */
internal class PromptDrawRecorder(
    private val maxRows: Int = 32,
    private val maxReports: Int = 128,
    private val sink: (PromptDrawReceipt) -> Unit,
) {
    private val rowAliases = LinkedHashMap<String, Int>(16, 0.75f, true)
    private val lastReceipts = HashMap<Int, PromptDrawReceipt>()
    private var nextRow = 0
    private var reports = 0

    init { require(maxRows > 0 && maxReports > 0) }

    fun observe(localId: String, phase: PromptDrawPhase, expectsBody: Boolean): PromptDrawObservation {
        val row = rowAliases[localId] ?: (++nextRow).also { alias ->
            rowAliases[localId] = alias
            if (rowAliases.size > maxRows) {
                val oldest = rowAliases.entries.iterator()
                lastReceipts.remove(oldest.next().value)
                oldest.remove()
            }
        }
        return PromptDrawObservation(row, phase, expectsBody, ::record)
    }

    private fun record(receipt: PromptDrawReceipt) {
        if (reports >= maxReports || receipt.row !in rowAliases.values) return
        if (lastReceipts.put(receipt.row, receipt) == receipt) return
        reports++
        sink(receipt)
    }

    companion object {
        const val LOG_TAG = "HapiPromptDraw"
        fun fromLogcatSetting(): PromptDrawRecorder? = if (Log.isLoggable(LOG_TAG, Log.DEBUG)) {
            PromptDrawRecorder { Log.d(LOG_TAG, it.toLogLine()) }
        } else null
    }
}

/** Only primitives are kept from the layout pass. Never retain the TextLayoutResult or its text. */
internal class PromptDrawObservation(
    private val row: Int,
    private val phase: PromptDrawPhase,
    private val expectsBody: Boolean,
    private val report: (PromptDrawReceipt) -> Unit,
) {
    private var route: PromptDrawRoute? = null
    private var bodyDrawSeen = false
    private var bodyPx: IntSize? = null
    private var bubbleOrigin: Offset? = null
    private var bodyOrigin: Offset? = null
    private var clippedBodyPx: IntRect? = null
    private var lines: Int? = null
    private var lineBoxesPx: IntRect? = null
    private var overflow: Boolean? = null

    fun onPlainLayout(result: TextLayoutResult) {
        lines = result.lineCount
        val count = result.lineCount
        lineBoxesPx = if (count == 0) null else (0 until count).let { indices ->
            Rect(indices.minOf(result::getLineLeft), result.getLineTop(0),
                indices.maxOf(result::getLineRight), result.getLineBottom(count - 1)).roundedOrNull()
        }
        overflow = result.hasVisualOverflow
    }

    fun bodyModifier(path: PromptDrawRoute): Modifier = Modifier.onGloballyPositioned { coordinates ->
        val window = coordinates.boundsInWindow()
        val origin = coordinates.positionInWindow()
        bodyOrigin = origin.takeIf(Offset::isUsable)
        clippedBodyPx = when {
            bodyOrigin == null -> null
            window.isEmpty -> IntRect(0, 0, 0, 0)
            else -> window.translate(-origin).roundedOrNull()
        }
    }.drawWithContent {
        drawContent()
        route = path
        bodyDrawSeen = true
        bodyPx = IntSize(size.width.roundToInt(), size.height.roundToInt())
    }

    fun bubbleModifier(): Modifier = Modifier.onGloballyPositioned { coordinates ->
        bubbleOrigin = coordinates.positionInWindow().takeIf(Offset::isUsable)
    }.drawWithContent {
        drawContent()
        onBubbleDraw(IntSize(size.width.roundToInt(), size.height.roundToInt()))
    }

    internal fun onBubbleDraw(size: IntSize) {
        val offset = bodyOrigin?.let { body -> bubbleOrigin?.let { bubble -> body - bubble } }
        val px = offset?.let { IntOffset(it.x.roundToInt(), it.y.roundToInt()) }
        report(PromptDrawReceipt(row, phase, expectsBody, size, route, bodyDrawSeen, bodyPx, px, clippedBodyPx,
            lines, lineBoxesPx, overflow))
    }
}

private fun Offset.isUsable() = this != Offset.Unspecified && x.isFinite() && y.isFinite()

private fun Rect.roundedOrNull(): IntRect? = if (
    left.isFinite() && top.isFinite() && right.isFinite() && bottom.isFinite()
) IntRect(left.roundToInt(), top.roundToInt(), right.roundToInt(), bottom.roundToInt()) else null
