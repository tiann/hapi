package app.hapi.companion.feature.chat.blocks

import androidx.compose.ui.platform.testTag
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolState
import kotlinx.coroutines.delay
import java.math.BigDecimal
import java.math.RoundingMode

/**
 * How long a tool took, at the end of its card's title line (the web's
 * `ToolCardTimingSummary`): a finished tool its duration, a running one — and
 * a question waiting on the operator — a count that moves once a second.
 */
@Composable
internal fun ToolTiming(tool: ChatToolCall, modifier: Modifier = Modifier) {
    // web: a pending question counts its waiting time from when it was asked.
    val pendingQuestion = tool.state == ToolState.PENDING &&
        tool.permission?.status == "pending" && isQuestionDetailsTool(tool.name)
    val askedAt = tool.startedAt?.toLong() ?: tool.permission?.createdAt
    val live = tool.state == ToolState.RUNNING || (pendingQuestion && askedAt != null)
    var now by remember(tool.id, live) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(tool.id, live) {
        while (live) {
            delay(1_000)
            now = System.currentTimeMillis()
        }
    }
    val durationMs = if (pendingQuestion) askedAt?.let { maxOf(0L, now - it) } else toolDurationMs(tool, now)
    // Nothing to say rather than a misleading 0s.
    if (durationMs == null) return
    Text(
        text = formatToolDuration(durationMs),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.hapi.hint,
        modifier = modifier.testTag("tool-timing"),
    )
}

/**
 * How long a group of tools took, at the end of its card's title line (the
 * web's `getToolGroupTiming` and `ToolTimingSummary`): from the earliest
 * start to the latest end once every tool has finished; while one runs, a
 * count that moves once a second.
 */
@Composable
internal fun ToolGroupTiming(tools: List<ToolCallBlock>, modifier: Modifier = Modifier) {
    val live = tools.any { it.tool.state == ToolState.RUNNING }
    var now by remember(live) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(live) {
        while (live) {
            delay(1_000)
            now = System.currentTimeMillis()
        }
    }
    val durationMs = toolGroupTimingMs(tools, now)
    if (durationMs == null) return
    Text(
        text = formatToolDuration(durationMs),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.hapi.hint,
        modifier = modifier.testTag("tool-group-timing"),
    )
}

/** Web `getToolGroupTiming` (`durationMs`): null while any tool is pending or has not started. */
internal fun toolGroupTimingMs(tools: List<ToolCallBlock>, nowMs: Long): Long? {
    if (tools.isEmpty()) return null
    // The group's own span keeps its assumption that every member has a start:
    // the members a `startUnavailable` command adds do not move the header, and
    // each of those shows no duration of its own.
    val started = tools.filter { it.tool.state != ToolState.PENDING }
        .mapNotNull { it.tool.startedAt?.toLong() ?: it.tool.createdAt }
    val startedAt = started.minOrNull() ?: return null
    val running = tools.any { it.tool.state == ToolState.RUNNING }
    val allFinished = tools.all { it.tool.state == ToolState.COMPLETED || it.tool.state == ToolState.ERROR }
    val ends = if (allFinished) tools.mapNotNull { it.tool.completedAt?.toLong() } else emptyList()
    val completedAt = if (ends.size == tools.size) ends.maxOrNull() else null
    val durationEnd = if (running) nowMs else completedAt
    val durationMs = if (durationEnd != null && durationEnd >= startedAt) durationEnd - startedAt else null
    return durationMs
}

/**
 * Web `getToolTimingDetails` over `toolDurationMs`: a tool that finished is
 * the duration its own record gives it — a Codex command's `durationMs`
 * first, whatever the delivery clocks did — else its start-to-end span, the
 * exec pair's when both ends are known; a result-only command whose start was
 * never seen has no duration at all (`startUnavailable`, rather than a made-up
 * span from its creation time); a running one is live from its start; a
 * pending one is unknown.
 */
internal fun toolDurationMs(tool: ChatToolCall, nowMs: Long): Long? {
    if (tool.state == ToolState.PENDING) return null
    val active = tool.state == ToolState.RUNNING
    val hasExecPair = tool.execStartedAt != null && tool.execCompletedAt != null
    val end = (if (hasExecPair) tool.execCompletedAt else tool.completedAt)?.toLong()
    if (!active) {
        if (end == null) return null
        // Web `toolDurationMs`: the validated native duration, then the
        // nothing-to-subtract case, then the two clocks — both from the same
        // pair, never one of each.
        tool.executionDurationMs?.let { return Math.round(it) }
        if (tool.startUnavailable) return null
        val start = (if (hasExecPair) tool.execStartedAt else tool.startedAt ?: tool.createdAt.toDouble())?.toLong()
        val duration = end - (start ?: return null)
        return duration.takeIf { it >= 0 }
    }
    val startedAt = if (tool.startUnavailable) null else {
        if (active || !hasExecPair) tool.startedAt ?: tool.createdAt.toDouble() else tool.execStartedAt
    }
    return startedAt?.toLong()?.let { maxOf(0L, nowMs - it) }
}

/**
 * Web `formatDuration`: under a minute a tenth of a second ("18.4s"), then
 * the hours, minutes and seconds there are ("1h 2m 3s").
 */
internal fun formatToolDuration(durationMs: Long): String {
    val seconds = durationMs / 1000.0
    if (seconds < 60) {
        // Rounded on the double's exact value, as JavaScript's `toFixed` does
        // (59.95 is 59.9499… and reads "59.9"); `String.format` would go to "60.0".
        return BigDecimal(seconds).setScale(1, RoundingMode.HALF_UP).toPlainString() + "s"
    }
    val total = Math.round(seconds)
    val hours = total / 3_600
    val minutes = total % 3_600 / 60
    val rest = total % 60
    return listOfNotNull(
        "h".takeIf { hours > 0 }?.let { "${hours}h" },
        "m".takeIf { minutes > 0 }?.let { "${minutes}m" },
        "s".takeIf { rest > 0 }?.let { "${rest}s" },
    ).joinToString(" ")
}
