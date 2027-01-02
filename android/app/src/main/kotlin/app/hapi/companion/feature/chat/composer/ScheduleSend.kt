package app.hapi.companion.feature.chat.composer

import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.ResolverStyle
import java.util.Locale

/** The send time the operator chose, epoch ms. It is fixed when picked. */
data class PendingSchedule(val ms: Long)

/**
 * Scheduled-send domain (B-M16b) as pure functions: validation window, edit
 * restore, field masks and labels (web `ScheduleTimePicker.tsx` twin).
 *
 * 分歧: the web blocks *file pastes* while a schedule is pending; the Android
 * composer has no clipboard-file paste path. The illegal combos are
 * unreachable at three layers instead: the schedule button is disabled with
 * attachments and the attach button while pending, the panel closes when a
 * chip appears, and the ViewModel rejects arming over a non-empty tray and
 * validates again before consuming uploads.
 */
object ScheduleSend {
    /** Ceiling for any scheduled fire time (web: "must be within 7 days"). */
    const val MAX_SCHEDULE_MS: Long = 7L * 24 * 60 * 60 * 1000

    /**
     * Why a specific datetime was rejected. [Invalid] is Android-only: the
     * web's `datetime-local` box cannot hold a malformed shape (the browser
     * affordances enforce it), while two masked text fields can be submitted
     * half-typed.
     */
    enum class SpecificError { Past, TooFar, Invalid }

    /** Web `validateSpecificDatetime`: must be in the future, at most 7 days ahead. */
    fun validateSpecificDatetime(value: Long, now: Long): SpecificError? {
        if (value <= now) return SpecificError.Past
        if (value > now + MAX_SCHEDULE_MS) return SpecificError.TooFar
        return null
    }

    /**
     * Web `computeEditPendingSchedule` (queued-bar Edit): a future fire time
     * re-arms the composer as an absolute pick; past/null → null so the
     * re-send goes out immediately.
     */
    fun computeEditPendingSchedule(scheduledAt: Long?, now: Long): PendingSchedule? =
        if (scheduledAt == null || scheduledAt <= now) null else PendingSchedule(scheduledAt)

    private val strictDate = DateTimeFormatter.ofPattern("uuuu-MM-dd").withResolverStyle(ResolverStyle.STRICT)
    private val clockTime = DateTimeFormatter.ofPattern("HH:mm")

    /**
     * Auto-format the date field for digit keyboards
     * (`KeyboardType.Number`): the IME exposes no `-` key, so the field
     * inserts the `YYYY-MM-DD` separators itself as the digits arrive —
     * "20261105" renders (and round-trips through the state) as
     * "2026-11-05". Non-digits are dropped and the shape is capped at 8
     * digits; already-formatted text round-trips unchanged (pasting
     * "2026-11-05" stays put). Deleting just re-masks the remaining digits.
     */
    fun maskDateInput(input: String): String {
        val digits = input.filter { it in '0'..'9' }.take(8)
        return buildString {
            digits.forEachIndexed { index, digit ->
                if (index == 4 || index == 6) append('-')
                append(digit)
            }
        }
    }

    /**
     * [maskDateInput]'s time twin: the `HH:mm` colon appears after the
     * second digit — "1430" becomes "14:30" — because common numeric IMEs
     * (Gboard's number pad) have no `:` key.
     */
    fun maskTimeInput(input: String): String {
        val digits = input.filter { it in '0'..'9' }.take(4)
        return buildString {
            digits.forEachIndexed { index, digit ->
                if (index == 2) append(':')
                append(digit)
            }
        }
    }

    /**
     * Parse the two custom-time fields (`YYYY-MM-DD` + `HH:mm`, the web's
     * `datetime-local` minute resolution split across two boxes) as local
     * wall time in [zone] → epoch ms. Strict date resolution (Feb 30 is
     * invalid, not adjusted); null on empty, malformed or impossible input
     * (web: `isNaN(parsed)` → ignore).
     */
    fun parseSpecificInput(dateText: String, timeText: String, zone: ZoneId): Long? {
        val date = runCatching { LocalDate.parse(dateText.trim(), strictDate) }.getOrNull() ?: return null
        val time = runCatching { LocalTime.parse(timeText.trim(), clockTime) }.getOrNull() ?: return null
        return date.atTime(time).atZone(zone).toInstant().toEpochMilli()
    }

    /**
     * Web `scheduledTime.ts#formatScheduledTime` twin: an absolute fire time
     * like "Oct 25, 2:30 PM"; the year appears only when it differs from the
     * current year in [zone]. The hour cycle follows the locale like web Intl:
     * 24-hour for the shipped ru/zh locales ("25 окт., 14:30"), 12-hour AM/PM
     * elsewhere. Locale/zone/[now] injectable for tests.
     */
    fun formatScheduledTime(
        scheduledAt: Long,
        zone: ZoneId = ZoneId.systemDefault(),
        locale: Locale = Locale.getDefault(),
        now: () -> Long = System::currentTimeMillis,
    ): String {
        val fireTime = Instant.ofEpochMilli(scheduledAt).atZone(zone)
        val currentYear = Instant.ofEpochMilli(now()).atZone(zone).year
        // Date section + hour cycle follow web Intl output per locale:
        // ru "25 окт., 14:30", zh/ja "10月25日 14:30", en "Oct 25, 2:30 PM".
        val dateAndTimePattern = when (locale.language) {
            "ru" -> "d MMM, HH:mm"
            "zh", "ja" -> "M月d日 HH:mm"
            else -> "MMM d, h:mm a"
        }
        val pattern = if (fireTime.year == currentYear) {
            dateAndTimePattern
        } else {
            when (locale.language) {
                "ru" -> "d MMM, yyyy, HH:mm"
                "zh", "ja" -> "yyyy年M月d日 HH:mm"
                else -> "MMM d, yyyy, h:mm a"
            }
        }
        return fireTime.format(DateTimeFormatter.ofPattern(pattern, locale))
    }
}
