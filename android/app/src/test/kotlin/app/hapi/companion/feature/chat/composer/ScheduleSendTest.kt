package app.hapi.companion.feature.chat.composer

import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Pure-logic tests for [ScheduleSend] (B-M16b). The preset set, send-time
 * resolution, validation windows, edit restore and formatter mirror the web
 * `ScheduleTimePicker.test.tsx` / `scheduledTime.test.ts` suites — including
 * the timezone boundaries where zone math (not local math) decides the answer.
 */
class ScheduleSendTest {

    // ------------------------------------------------------------ presets --

    @Test
    fun `the preset set is exactly the web four without plus 15m`() {
        assertEquals(listOf("+5m", "+30m", "+1h", "+4h"), ScheduleSend.PRESETS)
        assertFalse("+15m" in ScheduleSend.PRESETS)
    }

    @Test
    fun `parsePreset maps each key to its offset from now`() {
        val now = 1_000L
        assertEquals(now + 5 * 60_000L, ScheduleSend.parsePreset("+5m", now))
        assertEquals(now + 30 * 60_000L, ScheduleSend.parsePreset("+30m", now))
        assertEquals(now + 60 * 60_000L, ScheduleSend.parsePreset("+1h", now))
        assertEquals(now + 4 * 60 * 60_000L, ScheduleSend.parsePreset("+4h", now))
    }

    @Test
    fun `parsePreset rejects unknown keys loudly`() {
        assertFailsWith<IllegalArgumentException> { ScheduleSend.parsePreset("+15m", 0L) }
        assertFailsWith<IllegalArgumentException> { ScheduleSend.parsePreset("", 0L) }
    }

    // ---------------------------------------------------------- resolution --

    @Test
    fun `resolvePendingSchedule computes presets at the send instant not the pick instant`() {
        assertNull(ScheduleSend.resolvePendingSchedule(null, sendNow = 10_000L))
        // Picked at t=0, sent at t=10_000 → "+30m" anchors to the Send tap.
        assertEquals(
            10_000L + 30 * 60_000L,
            ScheduleSend.resolvePendingSchedule(PendingSchedule.Preset("+30m"), sendNow = 10_000L),
        )
    }

    @Test
    fun `resolvePendingSchedule passes absolute picks through unchanged`() {
        assertEquals(
            123_456L,
            ScheduleSend.resolvePendingSchedule(PendingSchedule.Absolute(123_456L), sendNow = 999L),
        )
    }

    // ----------------------------------------------------------- validation --

    @Test
    fun `specific datetimes tolerate exactly 30 seconds into the past`() {
        val now = 1_000_000L
        assertNull(ScheduleSend.validateSpecificDatetime(now, now))
        assertNull(ScheduleSend.validateSpecificDatetime(now - ScheduleSend.SPECIFIC_GRACE_MS, now))
        assertEquals(
            ScheduleSend.SpecificError.Past,
            ScheduleSend.validateSpecificDatetime(now - ScheduleSend.SPECIFIC_GRACE_MS - 1, now),
        )
    }

    @Test
    fun `specific datetimes cap at exactly 7 days out`() {
        val now = 1_000_000L
        assertNull(ScheduleSend.validateSpecificDatetime(now + ScheduleSend.MAX_SCHEDULE_MS, now))
        assertEquals(
            ScheduleSend.SpecificError.TooFar,
            ScheduleSend.validateSpecificDatetime(now + ScheduleSend.MAX_SCHEDULE_MS + 1, now),
        )
        assertEquals(7L * 24 * 60 * 60 * 1000, ScheduleSend.MAX_SCHEDULE_MS)
    }

    // ---------------------------------------------------------- edit restore --

    @Test
    fun `edit restore re-arms only strictly future fire times`() {
        assertEquals(
            PendingSchedule.Absolute(99_999L),
            ScheduleSend.computeEditPendingSchedule(99_999L, now = 1_000L),
        )
        // Boundary: exactly now is "past" (the web's `<= Date.now()` check).
        assertNull(ScheduleSend.computeEditPendingSchedule(1_000L, now = 1_000L))
        assertNull(ScheduleSend.computeEditPendingSchedule(999L, now = 1_000L))
        assertNull(ScheduleSend.computeEditPendingSchedule(null, now = 1_000L))
    }

    @Test
    fun `only absolute picks auto-clear on the clock`() {
        assertFalse(ScheduleSend.shouldAutoClearPendingSchedule(null))
        assertFalse(ScheduleSend.shouldAutoClearPendingSchedule(PendingSchedule.Preset("+5m")))
        assertTrue(ScheduleSend.shouldAutoClearPendingSchedule(PendingSchedule.Absolute(5L)))
    }

    // ------------------------------------------------------- specific parse --

    @Test
    fun `parseSpecificInput reads local wall time in the given zone`() {
        assertEquals(
            Instant.parse("2026-06-15T09:00:00Z").toEpochMilli(),
            ScheduleSend.parseSpecificInput("2026-06-15", "09:00", ZoneOffset.UTC),
        )
        // Same wall clock, different zone → a full 9-hour epoch shift.
        val utc = ScheduleSend.parseSpecificInput("2026-06-15", "09:00", ZoneOffset.UTC)
        val tokyo = ScheduleSend.parseSpecificInput("2026-06-15", "09:00", ZoneId.of("Asia/Tokyo"))
        assertEquals(9 * 60 * 60_000L, utc!! - tokyo!!)
    }

    @Test
    fun `parseSpecificInput is strict about calendars and shapes`() {
        // Feb 30 and non-leap Feb 29 are invalid dates, not adjusted.
        assertNull(ScheduleSend.parseSpecificInput("2026-02-30", "09:00", ZoneOffset.UTC))
        assertNull(ScheduleSend.parseSpecificInput("2027-02-29", "09:00", ZoneOffset.UTC))
        assertEquals(
            Instant.parse("2028-02-29T00:00:00Z").toEpochMilli(),
            ScheduleSend.parseSpecificInput("2028-02-29", "00:00", ZoneOffset.UTC),
        )
        // Malformed shapes and empties parse to null (web: isNaN → ignore).
        assertNull(ScheduleSend.parseSpecificInput("15/06/2026", "09:00", ZoneOffset.UTC))
        assertNull(ScheduleSend.parseSpecificInput("", "09:00", ZoneOffset.UTC))
        // "24:00" is java.time's ISO end-of-day alias for midnight — the
        // HTML time input can never type it, but a Number keyboard can; it
        // lands on the same date's 00:00, still behind the validation gate.
        assertEquals(
            Instant.parse("2026-06-15T00:00:00Z").toEpochMilli(),
            ScheduleSend.parseSpecificInput("2026-06-15", "24:00", ZoneOffset.UTC),
        )
        assertNull(ScheduleSend.parseSpecificInput("2026-06-15", "25:00", ZoneOffset.UTC))
        assertNull(ScheduleSend.parseSpecificInput("2026-06-15", "nine", ZoneOffset.UTC))
        assertNull(ScheduleSend.parseSpecificInput("2026-06-15", "", ZoneOffset.UTC))
        // Surrounding whitespace is tolerated like an input field's stragglers.
        assertEquals(
            Instant.parse("2026-06-15T09:00:00Z").toEpochMilli(),
            ScheduleSend.parseSpecificInput(" 2026-06-15 ", " 09:00 ", ZoneOffset.UTC),
        )
    }

    // ----------------------------------------------------------- input mask --

    @Test
    fun `date mask inserts separators as digits arrive for digit keyboards`() {
        // Keystroke-by-keystroke: a numeric IME (no `-` key) can build the
        // full shape; each intermediate value stays a legal prefix of it.
        val keystrokes = "20261105"
        var typed = ""
        val expected = listOf("2", "20", "202", "2026", "2026-1", "2026-11", "2026-11-0", "2026-11-05")
        keystrokes.forEachIndexed { index, digit ->
            typed = ScheduleSend.maskDateInput(typed + digit)
            assertEquals(expected[index], typed)
        }
    }

    @Test
    fun `time mask inserts the colon after the second digit`() {
        var typed = ""
        val expected = listOf("1", "14", "14:3", "14:30")
        "1430".forEachIndexed { index, digit ->
            typed = ScheduleSend.maskTimeInput(typed + digit)
            assertEquals(expected[index], typed)
        }
    }

    @Test
    fun `masks round-trip already formatted text unchanged`() {
        // Pasting a full "2026-11-05" (hardware keyboard, clipboard) must
        // not be mangled — the mask is idempotent on its own output.
        assertEquals("2026-11-05", ScheduleSend.maskDateInput("2026-11-05"))
        assertEquals("14:30", ScheduleSend.maskTimeInput("14:30"))
        assertEquals("2026-11-05", ScheduleSend.maskDateInput(ScheduleSend.maskDateInput("20261105")))
        assertEquals("14:30", ScheduleSend.maskTimeInput(ScheduleSend.maskTimeInput("1430")))
    }

    @Test
    fun `masks drop non-digits and cap the shape`() {
        // Letters and stray separators are dropped, overflow digits capped
        // at the wire shape (8 date digits / 4 time digits) — the field can
        // never grow past YYYY-MM-DD or HH:mm.
        assertEquals("2026-11-05", ScheduleSend.maskDateInput("2a0b2c6d1e1f0g5h9"))
        assertEquals("2026-11-05", ScheduleSend.maskDateInput("2026-11-05-99"))
        assertEquals("14:30", ScheduleSend.maskTimeInput("14:3099"))
        assertEquals("", ScheduleSend.maskDateInput("-:-"))
        assertEquals("", ScheduleSend.maskTimeInput(":"))
    }

    @Test
    fun `digits typed one key at a time land in their places`() {
        // A number pad sends one digit at a time, each at the caret the last one left. With the caret kept where it
        // was counted in characters it sat before a separator put in since, and every digit after it landed before
        // the one before it: "20261207" came out "2026-10-72", "1430" came out "14:03" (on a device, 2026-12-06).
        assertEquals("2026-12-07", typed("", 0, "20261207", ScheduleSend::maskDateInput))
        assertEquals("2026-11-05", typed("", 0, "20261105", ScheduleSend::maskDateInput))
        assertEquals("14:30", typed("", 0, "1430", ScheduleSend::maskTimeInput))
        assertEquals("09:05", typed("", 0, "0905", ScheduleSend::maskTimeInput))
    }

    @Test
    fun `the caret in a shaped field sits after a digit, never on a separator`() {
        assertEquals(0, ScheduleSend.caretAfterDigits("2026-12-07", 0))
        assertEquals(4, ScheduleSend.caretAfterDigits("2026", 4))
        assertEquals(5, ScheduleSend.caretAfterDigits("2026-12-07", 4))
        assertEquals(8, ScheduleSend.caretAfterDigits("2026-12-07", 6))
        assertEquals(10, ScheduleSend.caretAfterDigits("2026-12-07", 8))
        assertEquals(3, ScheduleSend.caretAfterDigits("14:30", 2))
        // More digits before the caret than the shape keeps: the end.
        assertEquals(10, ScheduleSend.caretAfterDigits("2026-12-07", 9))
    }

    @Test
    fun `deleting and typing in the middle keep the other digits where they were`() {
        // Two keys of backspace at the end of a date, then 15: the day is 15.
        assertEquals("2026-12-15", typed("2026-12-07", 10, "\b\b15", ScheduleSend::maskDateInput))
        // A digit put in between the two digits of a month: the month's second digit is now the first of the day.
        assertEquals("2026-19-2", typed("2026-12", 6, "9", ScheduleSend::maskDateInput))
        // Everything taken out, one key at a time.
        assertEquals("", typed("14:30", 5, "\b\b\b\b\b", ScheduleSend::maskTimeInput))
    }

    @Test
    fun `mask output feeds the parser unchanged`() {
        // The mask's output IS the parser's input format: a fully-typed
        // digit sequence parses exactly like hand-formatted text.
        assertEquals(
            ScheduleSend.parseSpecificInput("2026-11-05", "14:30", ZoneOffset.UTC),
            ScheduleSend.parseSpecificInput(
                ScheduleSend.maskDateInput("20261105"),
                ScheduleSend.maskTimeInput("1430"),
                ZoneOffset.UTC,
            ),
        )
        // Partial mask output is a malformed parse (null), surfaced by the
        // picker's Invalid error, never a silently wrong instant.
        assertNull(ScheduleSend.parseSpecificInput(ScheduleSend.maskDateInput("20261"), "14:30", ZoneOffset.UTC))
        assertNull(ScheduleSend.parseSpecificInput("2026-11-05", ScheduleSend.maskTimeInput("14"), ZoneOffset.UTC))
    }

    // ------------------------------------------------------------- format --

    @Test
    fun `formatScheduledTime matches the web label without the year in-year`() {
        val now = Instant.parse("2026-06-01T00:00:00Z").toEpochMilli()
        assertEquals(
            "Oct 25, 2:30 PM",
            ScheduleSend.formatScheduledTime(
                scheduledAt = Instant.parse("2026-10-25T14:30:00Z").toEpochMilli(),
                zone = ZoneOffset.UTC,
                locale = Locale.US,
                now = { now },
            ),
        )
    }

    @Test
    fun `formatScheduledTime appends the year only when it differs`() {
        val now = Instant.parse("2026-06-01T00:00:00Z").toEpochMilli()
        assertEquals(
            "Jan 5, 2027, 9:05 AM",
            ScheduleSend.formatScheduledTime(
                scheduledAt = Instant.parse("2027-01-05T09:05:00Z").toEpochMilli(),
                zone = ZoneOffset.UTC,
                locale = Locale.US,
                now = { now },
            ),
        )
    }

    @Test
    fun `formatScheduledTime year and wall time follow the zone`() {
        // 2026-12-31T23:30Z: still 2026 in UTC, already 2027 in Tokyo. The
        // current year is computed in the SAME zone, so only the Tokyo render
        // both shifts a day and needs the year.
        val now = Instant.parse("2026-01-01T00:00:00Z").toEpochMilli()
        val fire = Instant.parse("2026-12-31T23:30:00Z").toEpochMilli()
        assertEquals(
            "Dec 31, 11:30 PM",
            ScheduleSend.formatScheduledTime(fire, ZoneOffset.UTC, Locale.US, now = { now }),
        )
        assertEquals(
            "Jan 1, 2027, 8:30 AM",
            ScheduleSend.formatScheduledTime(fire, ZoneId.of("Asia/Tokyo"), Locale.US, now = { now }),
        )
    }

    @Test
    fun `formatScheduledTime uses the 24-hour cycle and locale date order for ru and zh`() {
        val now = Instant.parse("2026-06-01T00:00:00Z").toEpochMilli()
        val fire = Instant.parse("2026-10-25T14:30:00Z").toEpochMilli()
        assertEquals(
            "25 окт., 14:30",
            ScheduleSend.formatScheduledTime(fire, ZoneOffset.UTC, Locale("ru"), now = { now }),
        )
        assertEquals(
            "10月25日 14:30",
            ScheduleSend.formatScheduledTime(fire, ZoneOffset.UTC, Locale.SIMPLIFIED_CHINESE, now = { now }),
        )
        assertEquals(
            "10月25日 14:30",
            ScheduleSend.formatScheduledTime(fire, ZoneOffset.UTC, Locale.JAPAN, now = { now }),
        )
        assertEquals(
            "25 окт., 2027, 14:30",
            ScheduleSend.formatScheduledTime(
                Instant.parse("2027-10-25T14:30:00Z").toEpochMilli(),
                ZoneOffset.UTC, Locale("ru"), now = { now },
            ),
        )
    }

    /** [keys] typed one at a time into a field that holds [start] with its caret at [caret]; `\b` is backspace. What it holds. */
    private fun typed(start: String, caret: Int, keys: String, mask: (String) -> String): String {
        var text = start
        var at = caret
        for (key in keys) {
            if (key == '\b') {
                if (at == 0) continue
                text = text.substring(0, at - 1) + text.substring(at)
                at--
            } else {
                text = text.substring(0, at) + key + text.substring(at)
                at++
            }
            val typed = text
            text = mask(typed)
            at = ScheduleSend.caretAfterDigits(text, typed.substring(0, at).count { it in '0'..'9' })
        }
        return text
    }
}
