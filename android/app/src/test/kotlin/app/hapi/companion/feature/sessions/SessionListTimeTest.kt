package app.hapi.companion.feature.sessions

import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import java.time.Instant
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals

/** The web's `formatRelativeTime` (`lib/relativeTime.ts`) and `getSessionTimeLabel`. */
class SessionListTimeTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val minute = 60_000L
    private val now = Instant.parse("2026-11-30T01:00:00Z").toEpochMilli()

    @Test
    fun `moments read as the web tells them`() {
        assertEquals(RelativeMoment.JustNow, relativeMoment(now, now - 59_999, zone))
        assertEquals(RelativeMoment.JustNow, relativeMoment(now, now, zone))
        assertEquals(RelativeMoment.MinutesAgo(1), relativeMoment(now, now - minute, zone))
        assertEquals(RelativeMoment.MinutesAgo(59), relativeMoment(now, now - 59 * minute, zone))
        assertEquals(RelativeMoment.HoursAgo(1), relativeMoment(now, now - 60 * minute, zone))
        assertEquals(RelativeMoment.HoursAgo(23), relativeMoment(now, now - 23 * 60 * minute, zone))
        assertEquals(RelativeMoment.DaysAgo(1), relativeMoment(now, now - 24 * 60 * minute, zone))
        assertEquals(RelativeMoment.DaysAgo(6), relativeMoment(now, now - 6 * 24 * 60 * minute, zone))
        // Past a week, the date — in the device's zone (09:00 in Shanghai on the 23rd).
        assertEquals(RelativeMoment.OnDate(2026, 11, 23), relativeMoment(now, now - 7 * 24 * 60 * minute, zone))
        // The device's zone decides the day: 18:00 UTC on the 23rd is already the 24th in Shanghai.
        val evening = Instant.parse("2026-11-30T18:00:00Z").toEpochMilli()
        assertEquals(RelativeMoment.OnDate(2026, 11, 23), relativeMoment(evening, evening - 7 * 24 * 60 * minute, ZoneId.of("UTC")))
        assertEquals(RelativeMoment.OnDate(2026, 11, 24), relativeMoment(evening, evening - 7 * 24 * 60 * minute, zone))
    }

    @Test
    fun `the date is written year slash month slash day`() {
        assertEquals("2026/11/06", formatSessionListDate(RelativeMoment.OnDate(2026, 11, 6)))
        assertEquals("2026/11/16", formatSessionListDate(RelativeMoment.OnDate(2026, 11, 16)))
    }

    @Test
    fun `whole seconds are accepted too`() {
        assertEquals(RelativeMoment.MinutesAgo(5), relativeMoment(now, (now - 5 * minute) / 1000, zone))
    }

    @Test
    fun `a stopped session shows when it stopped under active first`() {
        val stopped = SessionSummary(
            id = "s",
            active = false,
            activeAt = now - 10 * minute,
            updatedAt = now - 30 * minute,
            metadata = SessionSummaryMetadata(path = "/repo/app"),
        )
        assertEquals(SessionListTime.Ago(RelativeMoment.MinutesAgo(10)), sessionListTime(stopped, now, showStoppedTime = true))
        assertEquals(SessionListTime.Ago(RelativeMoment.MinutesAgo(30)), sessionListTime(stopped, now, showStoppedTime = false))
        // Updated after it stopped: that later time is the one.
        assertEquals(
            SessionListTime.Ago(RelativeMoment.MinutesAgo(4)),
            sessionListTime(stopped.copy(updatedAt = now - 4 * minute), now, showStoppedTime = true),
        )
        val live = stopped.copy(active = true)
        assertEquals(SessionListTime.Ago(RelativeMoment.MinutesAgo(30)), sessionListTime(live, now, showStoppedTime = true))
    }

    @Test
    fun `a session imported from Codex shows when it was imported`() {
        val imported = SessionSummary(
            id = "s",
            active = false,
            updatedAt = now,
            metadata = SessionSummaryMetadata(path = "/repo/app", codexImportedAt = now - 2 * 24 * 60 * minute),
        )
        assertEquals(SessionListTime.ImportedFromCodex(RelativeMoment.DaysAgo(2)), sessionListTime(imported, now, showStoppedTime = true))
    }
}
