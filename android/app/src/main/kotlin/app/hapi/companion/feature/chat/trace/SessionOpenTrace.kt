package app.hapi.companion.feature.chat.trace

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

enum class OpenTraceLegKind {
    LATEST,
    CATCH_UP,
    MANIFEST,
    DETAIL,
}

data class SessionOpenTraceLeg(
    val kind: OpenTraceLegKind,
    val startMs: Long,
    val totalMs: Long,
    val rows: Int? = null,
    val failed: Boolean = false,
)

data class SessionOpenTrace(
    val sessionId: String,
    val openedAtMs: Long,
    val fromCache: Boolean,
    val firstRowMs: Long? = null,
    val settledMs: Long? = null,
    val rowCount: Int = 0,
    val legs: List<SessionOpenTraceLeg> = emptyList(),
    val done: Boolean = false,
    /** First laid-out transcript content submitted for drawing; not a presented frame. */
    val firstContentDrawMs: Long? = null,
)

class SessionOpenTraceTracker(
    private val nowMs: () -> Long = System::currentTimeMillis,
) {
    private val mutableTrace = MutableStateFlow<SessionOpenTrace?>(null)
    val trace: StateFlow<SessionOpenTrace?> = mutableTrace.asStateFlow()

    fun beginOpen(sessionId: String, fromCache: Boolean, initialRows: Int, startedAtMs: Long = nowMs()) {
        val elapsed = (nowMs() - startedAtMs).coerceAtLeast(0L)
        mutableTrace.value = SessionOpenTrace(
            sessionId = sessionId,
            openedAtMs = startedAtMs,
            fromCache = fromCache,
            firstRowMs = elapsed.takeIf { initialRows > 0 },
            rowCount = initialRows,
        )
    }

    fun markWindowOpened(initialRows: Int) {
        if (initialRows <= 0) return
        val at = nowMs()
        mutableTrace.update { current ->
            current?.copy(
                fromCache = true,
                firstRowMs = current.firstRowMs ?: (at - current.openedAtMs).coerceAtLeast(0L),
                rowCount = initialRows,
            )
        }
    }

    fun markFirstRow(rowCount: Int) {
        if (rowCount <= 0) return
        val at = nowMs()
        mutableTrace.update { current ->
            if (current == null || current.firstRowMs != null) current else current.copy(
                firstRowMs = (at - current.openedAtMs).coerceAtLeast(0L), rowCount = rowCount,
            )
        }
    }

    fun markFirstContentDraw() {
        val at = nowMs()
        mutableTrace.update { current ->
            if (current == null || current.firstContentDrawMs != null) current else current.copy(
                firstContentDrawMs = (at - current.openedAtMs).coerceAtLeast(0L),
            )
        }
    }

    fun recordLeg(
        kind: OpenTraceLegKind,
        startTimestampMs: Long,
        endTimestampMs: Long = nowMs(),
        rows: Int? = null,
        failed: Boolean = false,
    ) {
        mutableTrace.update { current ->
            if (current == null || startTimestampMs < current.openedAtMs) current else current.copy(
                legs = current.legs + SessionOpenTraceLeg(
                    kind = kind,
                    startMs = startTimestampMs - current.openedAtMs,
                    totalMs = (endTimestampMs - startTimestampMs).coerceAtLeast(0L),
                    rows = rows,
                    failed = failed,
                ),
            )
        }
    }

    fun finish(rowCount: Int) {
        val at = nowMs()
        mutableTrace.update { current ->
            if (current == null || current.done) current else {
                val settled = (at - current.openedAtMs).coerceAtLeast(0L)
                current.copy(
                    firstRowMs = current.firstRowMs ?: settled.takeIf { rowCount > 0 },
                    settledMs = settled,
                    rowCount = rowCount,
                    done = true,
                )
            }
        }
    }
}

fun formatOpenTraceMs(ms: Long): String =
    if (ms < 1_000L) "${ms}ms" else String.format(java.util.Locale.US, "%.1fs", ms / 1000.0)
