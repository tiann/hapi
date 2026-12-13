package app.hapi.companion.feature.sessions

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import app.hapi.companion.R
import app.hapi.protocol.wire.SessionSummary
import java.time.Instant
import java.time.ZoneId

/**
 * How long ago a moment was, as the web's `formatRelativeTime` tells it
 * (`lib/relativeTime.ts`): "just now" under a minute, then minutes, hours
 * and days, and past a week the date itself (`2026/11/16`, zero-padded).
 */
sealed interface RelativeMoment {
    data object JustNow : RelativeMoment
    data class MinutesAgo(val count: Long) : RelativeMoment
    data class HoursAgo(val count: Long) : RelativeMoment
    data class DaysAgo(val count: Long) : RelativeMoment
    data class OnDate(val year: Int, val month: Int, val day: Int) : RelativeMoment
}

/**
 * What a list row's time reads (web `getSessionTimeLabel`): how long ago the
 * session was updated — or, for one imported from Codex, when that import
 * was — and for a session that has stopped, when it stopped, in a list that
 * sorts stopped sessions by that.
 */
sealed interface SessionListTime {
    val moment: RelativeMoment

    data class Ago(override val moment: RelativeMoment) : SessionListTime
    data class ImportedFromCodex(override val moment: RelativeMoment) : SessionListTime
}

/** `formatRelativeTime`: [timeMs] may be milliseconds or whole seconds (the web accepts both). */
fun relativeMoment(nowMs: Long, timeMs: Long, zone: ZoneId = ZoneId.systemDefault()): RelativeMoment {
    val ms = if (timeMs < 1_000_000_000_000L) timeMs * 1000 else timeMs
    val delta = nowMs - ms
    if (delta < 60_000) return RelativeMoment.JustNow
    val minutes = delta / 60_000
    if (minutes < 60) return RelativeMoment.MinutesAgo(minutes)
    val hours = minutes / 60
    if (hours < 24) return RelativeMoment.HoursAgo(hours)
    val days = hours / 24
    if (days < 7) return RelativeMoment.DaysAgo(days)
    return Instant.ofEpochMilli(ms).atZone(zone).toLocalDate().let { RelativeMoment.OnDate(it.year, it.monthValue, it.dayOfMonth) }
}

/**
 * A session row's time. [showStoppedTime] is the web's: with "Active first"
 * on and no search, a stopped session shows when it stopped — its `activeAt`
 * when that is later than its last update (web `getStoppedSessionTime`).
 */
fun sessionListTime(summary: SessionSummary, nowMs: Long, showStoppedTime: Boolean): SessionListTime {
    val importedAt = summary.metadata?.codexImportedAt
    if (importedAt != null) return SessionListTime.ImportedFromCodex(relativeMoment(nowMs, importedAt))
    val stopped = showStoppedTime && !summary.active
    val time = if (stopped) maxOf(summary.activeAt, summary.updatedAt) else summary.updatedAt
    return SessionListTime.Ago(relativeMoment(nowMs, time))
}

/** `formatSessionListDate`: the web's `YYYY/MM/DD`. */
fun formatSessionListDate(date: RelativeMoment.OnDate): String =
    "${date.year}/${date.month.toString().padStart(2, '0')}/${date.day.toString().padStart(2, '0')}"

/** How long ago [moment] was, in words. */
@Composable
fun relativeMomentLabel(moment: RelativeMoment): String = when (moment) {
    RelativeMoment.JustNow -> stringResource(R.string.sessions_time_just_now)
    is RelativeMoment.MinutesAgo -> stringResource(R.string.sessions_time_minutes_ago, moment.count)
    is RelativeMoment.HoursAgo -> stringResource(R.string.sessions_time_hours_ago, moment.count)
    is RelativeMoment.DaysAgo -> stringResource(R.string.sessions_time_days_ago, moment.count)
    is RelativeMoment.OnDate -> formatSessionListDate(moment)
}

/** The web's `formatRelativeTime`, in words: how long ago [timeMs] was. */
@Composable
fun relativeTimeLabel(nowMs: Long, timeMs: Long): String = relativeMomentLabel(relativeMoment(nowMs, timeMs))

/** [sessionListTime] in words. */
@Composable
fun sessionTimeLabel(time: SessionListTime): String {
    val moment = time.moment
    if (time is SessionListTime.ImportedFromCodex && moment !is RelativeMoment.OnDate) {
        // A week past, the import is a date like any other.
        val count = when (moment) {
            RelativeMoment.JustNow -> 0L
            is RelativeMoment.MinutesAgo -> moment.count
            is RelativeMoment.HoursAgo -> moment.count
            is RelativeMoment.DaysAgo -> moment.count
            is RelativeMoment.OnDate -> error("handled above")
        }
        return stringResource(
            when (moment) {
                RelativeMoment.JustNow -> R.string.sessions_time_imported_just_now
                is RelativeMoment.MinutesAgo -> R.string.sessions_time_imported_minutes_ago
                is RelativeMoment.HoursAgo -> R.string.sessions_time_imported_hours_ago
                is RelativeMoment.DaysAgo -> R.string.sessions_time_imported_days_ago
                is RelativeMoment.OnDate -> error("handled above")
            },
            count,
        )
    }
    return relativeMomentLabel(moment)
}
