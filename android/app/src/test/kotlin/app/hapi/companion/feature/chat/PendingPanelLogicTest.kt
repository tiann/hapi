package app.hapi.companion.feature.chat

import androidx.compose.ui.unit.dp
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskError
import app.hapi.protocol.wire.SessionTaskItem
import java.time.Instant
import java.time.ZoneId
import java.util.Locale
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The pending panel's arithmetic, as the web's `lib/pendingPanel.ts`,
 * `pending-messages.ts` and `scheduledTime.ts` work it out.
 */
class PendingPanelLogicTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private val minute = 60_000L
    private val hour = 60 * minute
    private val day = 24 * hour

    /** 2026-12-01 19:18 in Shanghai: a fixed "now". */
    private val now = Instant.parse("2026-12-01T11:18:00Z").toEpochMilli()

    private fun row(id: String, scheduledAt: Long? = null) =
        QueuedRowUi(id = id, localId = id, text = id, attachmentNames = emptyList(), scheduledAt = scheduledAt, canAct = true, canSteer = false)

    @Test
    fun `a send whose time has passed waits for the agent like any other message`() {
        val summary = PendingSummary.of(
            listOf(row("sent"), row("past", scheduledAt = now - minute), row("ahead", scheduledAt = now + hour), row("sooner", scheduledAt = now + 5 * minute)),
            now,
        )
        assertEquals(listOf("sent", "past"), summary.waiting.map { it.id })
        assertEquals(listOf("sooner", "ahead"), summary.scheduled.map { it.id })
        assertEquals(4, summary.count)
        assertEquals(now + 5 * minute, summary.nextAt(now))
        assertTrue(summary.visible)
    }

    @Test
    fun `nothing waiting means no tab and no next time`() {
        val summary = PendingSummary.of(emptyList(), now)
        assertEquals(0, summary.count)
        assertNull(summary.nextAt(now))
        assertFalse(summary.visible)
        // Messages sent now have no time to show.
        assertNull(PendingSummary.of(listOf(row("sent")), now).nextAt(now))
    }

    @Test
    fun `how far ahead a moment is rounds each step up`() {
        assertEquals(FutureDelay.Soon, futureDelay(now, now))
        assertEquals(FutureDelay.Soon, futureDelay(now - 1, now))
        assertEquals(FutureDelay.UnderAMinute, futureDelay(now + minute - 1, now))
        assertEquals(FutureDelay.Minutes(1), futureDelay(now + minute, now))
        assertEquals(FutureDelay.Minutes(2), futureDelay(now + minute + 1, now))
        assertEquals(FutureDelay.Hours(1), futureDelay(now + hour, now))
        assertEquals(FutureDelay.Hours(2), futureDelay(now + hour + 1, now))
        assertEquals(FutureDelay.Days(1), futureDelay(now + day, now))
        assertEquals(FutureDelay.Days(6), futureDelay(now + 6 * day, now))
        // Each step rounds up, so six days and a minute is already 145 hours, 7 days: a date, as on the web.
        assertEquals(FutureDelay.BeyondAWeek, futureDelay(now + 6 * day + minute, now))
        assertEquals(FutureDelay.BeyondAWeek, futureDelay(now + 7 * day, now))
    }

    @Test
    fun `the tab shows the clock time today the weekday within a week and the date beyond`() {
        val tonight = Instant.parse("2026-12-01T12:18:00Z").toEpochMilli()
        assertEquals("8:18 PM", pendingTabTime(tonight, now, zone, Locale.US))
        assertEquals("20:18", pendingTabTime(tonight, now, zone, Locale.SIMPLIFIED_CHINESE))
        // Just before midnight counts as today too; the day after as tomorrow.
        assertEquals("11:59 PM", pendingTabTime(Instant.parse("2026-12-01T15:59:00Z").toEpochMilli(), now, zone, Locale.US))
        assertEquals("Wed", pendingTabTime(Instant.parse("2026-12-02T12:18:00Z").toEpochMilli(), now, zone, Locale.US))
        assertEquals("周三", pendingTabTime(Instant.parse("2026-12-02T12:18:00Z").toEpochMilli(), now, zone, Locale.SIMPLIFIED_CHINESE))
        assertEquals("12/10", pendingTabTime(Instant.parse("2026-12-10T12:18:00Z").toEpochMilli(), now, zone, Locale.US))
        assertEquals("10.12", pendingTabTime(Instant.parse("2026-12-10T12:18:00Z").toEpochMilli(), now, zone, Locale("ru")))
    }

    @Test
    fun `the sheet is all but a scrim strip wide and never wider than a cap`() {
        // A phone (the web's reference is 412 wide): 48 of scrim, 364 of sheet.
        assertEquals(364.dp, threadSidePanelWidth(412.dp))
        assertEquals(384.dp, threadSidePanelWidth(800.dp))
        // Narrower than the strip: no sheet to show, and no negative width.
        assertEquals(0.dp, threadSidePanelWidth(40.dp))
    }

    // ---- the session's tasks on the tab (web `summarizePendingPanel` with `tasks` and `tasksFailed`) ----

    private fun task(id: String, state: String = SessionTask.STATE_ACTIVE, nextRunAt: Long? = now + 2 * hour, lastError: String? = null) = SessionTask(
        id = id, sessionId = "s", kind = SessionTask.KIND_REPEAT, state = state,
        items = listOf(SessionTaskItem(id)), intervalMs = 600_000, nextRunAt = nextRunAt, lastError = lastError,
    )

    @Test
    fun `the tasks count on the tab and the soonest of their next runs and the scheduled sends is next`() {
        val summary = PendingSummary.of(
            listOf(row("ahead", scheduledAt = now + hour)),
            now,
            listOf(task("later"), task("sooner", nextRunAt = now + 5 * minute)),
        )
        assertEquals(3, summary.count)
        assertEquals(now + 5 * minute, summary.nextAt(now))
        assertFalse(summary.needsAttention)
        // The scheduled send is the sooner one.
        assertEquals(
            now + hour,
            PendingSummary.of(listOf(row("ahead", scheduledAt = now + hour)), now, listOf(task("later", nextRunAt = now + 3 * hour))).nextAt(now),
        )
    }

    @Test
    fun `a paused task or one that is due has no next time to show`() {
        val summary = PendingSummary.of(
            emptyList(), now,
            listOf(task("paused", state = SessionTask.STATE_PAUSED, nextRunAt = null), task("due", nextRunAt = now - 1000), task("soon", nextRunAt = now + minute)),
        )
        assertEquals(3, summary.count)
        assertEquals(now + minute, summary.nextAt(now))
        // A paused task keeps a next time on the hub only by oversight; it is not shown as one.
        assertNull(PendingSummary.of(emptyList(), now, listOf(task("paused", state = SessionTask.STATE_PAUSED, nextRunAt = now + hour))).nextAt(now))
    }

    @Test
    fun `a held-up task or a list that could not be read asks for a look`() {
        assertFalse(PendingSummary.of(emptyList(), now, listOf(task("a"))).needsAttention)
        val heldUp = PendingSummary.of(emptyList(), now, listOf(task("a"), task("b", lastError = SessionTaskError.MACHINE_OFFLINE)))
        assertTrue(heldUp.needsAttention)
        assertEquals(2, heldUp.count)
        // Paused or not, a task the hub holds a reason for is one to look at (web: `lastError !== null`).
        assertTrue(PendingSummary.of(emptyList(), now, listOf(task("a", state = SessionTask.STATE_PAUSED, lastError = SessionTaskError.SEND_FAILED))).needsAttention)
    }

    @Test
    fun `a failed read of the tasks is something to show and to look at`() {
        val summary = PendingSummary.of(emptyList(), now, tasksFailed = true)
        assertEquals(0, summary.count)
        assertNull(summary.nextAt(now))
        assertTrue(summary.visible)
        assertTrue(summary.needsAttention)
    }
}
