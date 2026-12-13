package app.hapi.companion.feature.chat.composer

import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.ResolverStyle
import java.util.Locale

/**
 * Scheduled-send domain (B-M16b) — the web `ScheduleTimePicker.tsx` /
 * `SessionChat.tsx` pending-schedule contract as pure functions, so the
 * preset set, send-time resolution, validation windows and edit restore are
 * unit-testable without Compose.
 *
 * web 同构/分歧:
 * - The preset set is exactly the web `PRESETS` — `+5m/+30m/+1h/+4h` (no
 *   `+15m`); the button labels are the raw preset strings, unlocalized,
 *   exactly like the web renders them.
 * - A preset stores only its key; the absolute time is computed at SEND time
 *   ([resolvePendingSchedule] with the send instant), so "+5m" means five
 *   minutes from the Send tap, not from the picker tap.
 * - Specific times validate with the web's 30 s past-grace (minute-resolution
 *   picks can go stale before Submit) and 7-day ceiling. The web's
 *   `datetime-local` min/max attributes are browser input affordances, not
 *   the gate — deliberately not mirrored; [validateSpecificDatetime] is the
 *   gate, like the web's real check.
 * - 分歧: the web blocks *file pastes* while a schedule is pending (the whole
 *   paste is dropped); the Android composer has no clipboard-file paste path,
 *   so nothing to block — the illegal combos are instead made unreachable at
 *   three layers (tray gates: schedule button disabled with attachments,
 *   attach button disabled while pending; the picker panel closes when a chip
 *   appears; and the ViewModel rejects arming over a non-empty tray and
 *   validates again before consuming uploads), the same mutual exclusion the
 *   web enforces.
 */
sealed interface PendingSchedule {
    /** A relative preset key (`+5m`/`+30m`/`+1h`/`+4h`); resolved at send time. */
    data class Preset(val preset: String) : PendingSchedule

    /** A user-chosen instant, epoch ms; sent unchanged. */
    data class Absolute(val ms: Long) : PendingSchedule
}

/** Pure helpers around [PendingSchedule] (web `ScheduleTimePicker.tsx` twins). */
object ScheduleSend {
    /** The web `PRESETS` enumeration, order-stable. */
    val PRESETS: List<String> = listOf("+5m", "+30m", "+1h", "+4h")

    /** Past tolerance for specific picks (web `GRACE_MS`). */
    const val SPECIFIC_GRACE_MS: Long = 30_000

    /** Ceiling for any scheduled fire time (web: "must be within 7 days"). */
    const val MAX_SCHEDULE_MS: Long = 7L * 24 * 60 * 60 * 1000

    /** Web `parsePreset`: preset key → epoch ms against [now]. */
    fun parsePreset(preset: String, now: Long): Long = when (preset) {
        "+5m" -> now + 5 * 60_000L
        "+30m" -> now + 30 * 60_000L
        "+1h" -> now + 60 * 60_000L
        "+4h" -> now + 4 * 60 * 60_000L
        else -> throw IllegalArgumentException("Unknown preset: $preset")
    }

    /**
     * Web `resolvePendingSchedule`: pending → epoch ms at send time; null →
     * null. Presets resolve against [sendNow]; absolute picks pass through.
     */
    fun resolvePendingSchedule(pending: PendingSchedule?, sendNow: Long): Long? = when (pending) {
        null -> null
        is PendingSchedule.Preset -> parsePreset(pending.preset, sendNow)
        is PendingSchedule.Absolute -> pending.ms
    }

    /**
     * Why a specific datetime was rejected. [Invalid] is Android-only: the
     * web's `datetime-local` box cannot hold a malformed shape (the browser
     * affordances enforce it), while two masked text fields can be submitted
     * half-typed.
     */
    enum class SpecificError { Past, TooFar, Invalid }

    /** Web `validateSpecificDatetime`: 30 s past-grace, 7-day ceiling, else null. */
    fun validateSpecificDatetime(value: Long, now: Long): SpecificError? {
        if (value < now - SPECIFIC_GRACE_MS) return SpecificError.Past
        if (value > now + MAX_SCHEDULE_MS) return SpecificError.TooFar
        return null
    }

    /**
     * Web `computeEditPendingSchedule` (queued-bar Edit): a future fire time
     * re-arms the composer as an absolute pick; past/null → null so the
     * re-send goes out immediately.
     */
    fun computeEditPendingSchedule(scheduledAt: Long?, now: Long): PendingSchedule? =
        if (scheduledAt == null || scheduledAt <= now) null else PendingSchedule.Absolute(scheduledAt)

    /** Web `shouldAutoClearPendingSchedule`: only absolute picks expire on the clock. */
    fun shouldAutoClearPendingSchedule(pending: PendingSchedule?): Boolean =
        pending is PendingSchedule.Absolute

    private val strictDate = DateTimeFormatter.ofPattern("uuuu-MM-dd").withResolverStyle(ResolverStyle.STRICT)
    private val clockTime = DateTimeFormatter.ofPattern("HH:mm")

    /**
     * Auto-format the Specific-tab date field for digit keyboards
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
     * Where the caret goes in text that [maskDateInput] or [maskTimeInput] has
     * just reshaped: after the [digits]th digit, past a separator that follows
     * it (a separator belongs between that digit and the next). None typed yet:
     * the start. More digits than the shape keeps (it caps them): the end.
     *
     * A field that holds its text as a plain string keeps its caret where it was
     * counted in characters, which is before any separator put in since: on a
     * number pad, where every digit arrives on its own, the fifth digit of a
     * date landed before the fourth — "20261207" came out "2026-10-72", and
     * "1430" came out "14:03" (2026-12-06, on a device).
     */
    fun caretAfterDigits(text: String, digits: Int): Int {
        if (digits <= 0) return 0
        var seen = 0
        text.forEachIndexed { index, ch ->
            if (ch in '0'..'9') {
                seen++
                if (seen == digits) {
                    var caret = index + 1
                    while (caret < text.length && text[caret] !in '0'..'9') caret++
                    return caret
                }
            }
        }
        return text.length
    }

    /**
     * Parse the two specific-tab fields (`YYYY-MM-DD` + `HH:mm`, the web's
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
