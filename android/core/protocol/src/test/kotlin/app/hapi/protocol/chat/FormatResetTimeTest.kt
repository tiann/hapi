package app.hapi.protocol.chat

import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Locale
import kotlin.test.assertEquals
import org.junit.Test

/**
 * The web's `formatResetTime`: `Intl.DateTimeFormat` in the default locale —
 * the time alone for today, else month, day and time. The expected strings
 * are what the web's engine prints for the same instant (Chromium/ICU).
 */
class FormatResetTimeTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    /** 2026-08-12 23:00 in Shanghai, as the wire carries a timestamp (seconds). */
    private val value = ZonedDateTime.of(2026, 8, 12, 23, 0, 0, 0, zone).toInstant().toEpochMilli() / 1000.0
    private val anotherDay = LocalDate.of(2026, 12, 1)
    private val sameDay = LocalDate.of(2026, 8, 12)

    @Test fun anotherDayIsTheMonthsDayAndTheTimeInTheFormatsLocale() {
        assertEquals("8月12日 23:00", formatResetTime(value, zone, anotherDay, Locale.SIMPLIFIED_CHINESE))
        assertEquals("8月12日 23:00", formatResetTime(value, zone, anotherDay, Locale.JAPAN))
        assertEquals("Aug 12, 11:00 PM", formatResetTime(value, zone, anotherDay, Locale.US))
        assertEquals("12 Aug, 23:00", formatResetTime(value, zone, anotherDay, Locale.UK))
        assertEquals("12 авг., 23:00", formatResetTime(value, zone, anotherDay, Locale("ru")))
    }

    @Test fun todayIsTheTimeAlone() {
        assertEquals("23:00", formatResetTime(value, zone, sameDay, Locale.SIMPLIFIED_CHINESE))
        assertEquals("11:00 PM", formatResetTime(value, zone, sameDay, Locale.US))
    }

    @Test fun aMillisecondTimestampReadsTheSame() {
        val millis = ZonedDateTime.of(2026, 8, 12, 23, 0, 0, 0, zone).toInstant().toEpochMilli().toDouble()
        assertEquals("8月12日 23:00", formatResetTime(millis, zone, anotherDay, Locale.SIMPLIFIED_CHINESE))
    }
}
