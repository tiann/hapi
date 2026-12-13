package app.hapi.companion.feature.sessions

import androidx.compose.ui.text.font.FontWeight
import app.hapi.companion.ui.theme.HapiTokensDark
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.LastModelError
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.TodoProgress
import app.hapi.protocol.wire.WorktreeMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The web's session row (`components/SessionRowSummary.tsx`): its presence
 * marks, what it shows besides the title, the name of a worktree, and its
 * job line (`formatAttachedJobProgress`, `lib/attachedJob.ts`).
 */
class SessionRowTest {
    private val minute = 60_000L
    private val job = AttachedJob(key = "k", label = "Import", heartbeatAt = 0, startedAt = 0, updatedAt = 0)

    private fun row(
        summary: SessionSummary = SessionSummary(id = "s", active = true),
        unread: Boolean = false,
    ) = SessionRowUi(
        summary = summary,
        title = summary.id,
        projectLabel = "repo/app",
        worktreeLabel = null,
        flavor = "claude",
        unread = unread,
    )

    private fun summary(
        active: Boolean = true,
        thinking: Boolean = false,
        pending: Int = 0,
        kinds: List<String> = if (pending > 0) listOf("permission") else emptyList(),
        backgroundTasks: Int = 0,
        todos: TodoProgress? = null,
        scheduled: Int = 0,
        tasks: Int = 0,
        error: LastModelError? = null,
    ) = SessionSummary(
        id = "s",
        active = active,
        thinking = thinking,
        pendingRequestsCount = pending,
        pendingRequestKinds = kinds,
        backgroundTaskCount = backgroundTasks,
        todoProgress = todos,
        futureScheduledMessageCount = scheduled,
        activeTaskCount = tasks,
        metadata = SessionSummaryMetadata(path = "/repo/app", flavor = "claude", lastModelError = error),
    )

    // ---------------------------------------------------------- presence --

    @Test
    fun `every state has its own mark and a job is not presence`() {
        val idle = SessionSummary(id = "s", active = true)
        assertEquals(SessionPresence.Waiting, SessionPresence.of(idle))
        assertEquals(SessionPresence.Background, SessionPresence.of(idle.copy(backgroundTaskCount = 2)))
        assertEquals(SessionPresence.Working, SessionPresence.of(idle.copy(backgroundTaskCount = 2, thinking = true)), "A turn outranks background tasks")
        assertEquals(SessionPresence.Working, SessionPresence.of(idle.copy(derivedToolWork = true)), "A tool call the hub sees in the tail is work")
        assertEquals(SessionPresence.Stopped, SessionPresence.of(idle.copy(active = false, thinking = true)), "Stale thinking is not work")
        assertEquals(SessionPresence.Stopped, SessionPresence.of(idle.copy(active = false, backgroundTaskCount = 1)))
        assertEquals(SessionPresence.Stopped, SessionPresence.of(idle.copy(active = false, derivedToolWork = true)))

        // A job outlives the agent that started it: it has its own line and moves no mark.
        assertEquals(SessionPresence.Stopped, SessionPresence.of(idle.copy(active = false, attachedJob = job)))
        assertEquals(SessionPresence.Waiting, SessionPresence.of(idle.copy(attachedJob = job)))
        assertEquals(SessionPresence.Background, SessionPresence.of(idle.copy(backgroundTaskCount = 1, attachedJob = job)))
        assertEquals(listOf(true, true, false, false), SessionPresence.entries.map { it.pulses }, "Both working marks breathe")
    }

    // ------------------------------------------------------ what it shows --

    @Test
    fun `at rest unread is a dot under a bold title`() {
        val marks = sessionRowMarks(row(unread = true), detailedStatus = false, inRunningSection = false)
        assertTrue(marks.emphasizeUnread)
        assertTrue(marks.unreadDot)
        assertFalse(marks.running)
        assertNull(marks.requestKind)
    }

    @Test
    fun `while work runs the spinner carries unread and nothing is bold`() {
        val marks = sessionRowMarks(row(summary(thinking = true), unread = true), detailedStatus = false, inRunningSection = false)
        assertTrue(marks.running)
        assertFalse(marks.emphasizeUnread, "The spinner's color carries unread")
        assertFalse(marks.unreadDot)
    }

    @Test
    fun `a request mark takes the dot's place`() {
        val marks = sessionRowMarks(row(summary(pending = 1), unread = true), detailedStatus = false, inRunningSection = false)
        assertEquals(RequestKind.Permission, marks.requestKind)
        assertTrue(marks.emphasizeUnread)
        assertFalse(marks.unreadDot)
    }

    @Test
    fun `standard status names a request with the pending word and a count`() {
        val marks = sessionRowMarks(row(summary(pending = 2)), detailedStatus = false, inRunningSection = false)
        assertEquals(RequestKind.Permission, marks.requestKind)
        assertTrue(marks.pendingWord)
        assertEquals(2, marks.pendingCount)
        // Inside the in-progress section the bucket already says it: the word goes, the count stays.
        val inSection = sessionRowMarks(row(summary(pending = 2)), detailedStatus = false, inRunningSection = true)
        assertFalse(inSection.pendingWord)
        assertEquals(2, inSection.pendingCount)
    }

    @Test
    fun `a question is the other request mark and permission outranks it`() {
        assertEquals(RequestKind.Input, sessionRowMarks(row(summary(pending = 1, kinds = listOf("input"))), false, false).requestKind)
        assertEquals(
            RequestKind.Permission,
            sessionRowMarks(row(summary(pending = 2, kinds = listOf("permission", "input"))), false, false).requestKind,
        )
    }

    @Test
    fun `detailed status explains the mark so no word or count repeats it`() {
        val marks = sessionRowMarks(row(summary(pending = 2)), detailedStatus = true, inRunningSection = false)
        assertEquals(RequestKind.Permission, marks.requestKind)
        assertFalse(marks.pendingWord)
        assertEquals(0, marks.pendingCount)
    }

    @Test
    fun `scheduled messages and tasks show in both status modes`() {
        // P7c: the clock and the repeat sign are state, not explanation — they
        // are the same in the standard mode as in the detailed one, so a
        // session with something waiting to fire is marked either way.
        for (detailedStatus in listOf(true, false)) {
            val marks = sessionRowMarks(
                row(summary(scheduled = 2, tasks = 1)),
                detailedStatus = detailedStatus,
                inRunningSection = false,
            )
            assertEquals(2, marks.scheduledCount, "scheduled count, detailed=$detailedStatus")
            assertEquals(1, marks.tasks, "task count, detailed=$detailedStatus")
        }
    }

    // ------------------------------------------------ P6q: mark timing --

    @Test
    fun `the scheduled and task marks carry when the next one fires`() {
        val now = 1_000_000L
        val detailed = sessionRowMarks(
            row(summary(scheduled = 3, tasks = 2).copy(
                nextScheduledAt = now + 5 * minute,
                nextTaskRunAt = now + 2 * 60 * minute,
            )),
            detailedStatus = true,
            inRunningSection = false,
        )
        assertEquals(now + 5 * minute, detailed.nextScheduledAt)
        assertEquals(now + 2 * 60 * minute, detailed.nextTaskRunAt)

        // The standard status mode draws the same marks, so it carries the same
        // times (P7c: the gating was removed; the tooltip's content did not move).
        val standard = sessionRowMarks(
            row(summary(scheduled = 3, tasks = 2).copy(nextScheduledAt = now, nextTaskRunAt = now)),
            detailedStatus = false,
            inRunningSection = false,
        )
        assertEquals(now, standard.nextScheduledAt)
        assertEquals(now, standard.nextTaskRunAt)
    }

    @Test
    fun `a future moment is a countdown under a week and an instant past it`() {
        // Epoch milliseconds, like the hub's `nextScheduledAt` (a short value
        // would be read as whole seconds, as the web reads it).
        val now = 1_600_000_000_000L
        assertEquals(FutureMoment.Soon, futureMoment(now, now))
        assertEquals(FutureMoment.Soon, futureMoment(now, now - 1))
        assertEquals(FutureMoment.UnderMinute, futureMoment(now, now + 59_999))
        // Ceilings, as the web's Math.ceil: 60s away is "in 1m", not "in 1m" only after 60s exactly.
        assertEquals(FutureMoment.InMinutes(1), futureMoment(now, now + 60_000))
        assertEquals(FutureMoment.InMinutes(2), futureMoment(now, now + 60_001))
        assertEquals(FutureMoment.InMinutes(59), futureMoment(now, now + 59 * minute))
        assertEquals(FutureMoment.InHours(1), futureMoment(now, now + 60 * minute))
        assertEquals(FutureMoment.InHours(23), futureMoment(now, now + 23 * 60 * minute))
        assertEquals(FutureMoment.InDays(1), futureMoment(now, now + 24 * 60 * minute))
        assertEquals(FutureMoment.InDays(6), futureMoment(now, now + 6 * 24 * 60 * minute))
        // A week out is a date, not "in 7d" — and the seconds form is widened first.
        assertEquals(FutureMoment.OnInstant(now + 7 * 24 * 60 * minute), futureMoment(now, now + 7 * 24 * 60 * minute))
        assertEquals(FutureMoment.OnInstant(1_700_000_000_000), futureMoment(now, 1_700_000_000), "whole seconds are widened first")
    }

    @Test
    fun `a fire label is the countdown and the clock, unless they read the same`() {
        assertEquals("in 5m · Jun 16, 1:45 PM", fireLabel("in 5m", "Jun 16, 1:45 PM"))
        assertEquals("Jun 23, 9:00 AM", fireLabel("Jun 23, 9:00 AM", "Jun 23, 9:00 AM"))
    }

    @Test
    fun `a mark's spoken label carries the mark's word and when it fires`() {
        assertEquals("3 scheduled messages pending · in 5m", markDescription("3 scheduled messages pending", "in 5m"))
        assertEquals("1 task", markDescription("1 task", null))
    }

    @Test
    fun `a task mark reads as next, due or waiting`() {
        val now = 1_000_000L
        assertEquals(TaskMarkTime.Waiting, taskMarkTime(null, now))
        // The hub never reports the past, so a time at or behind now is "due",
        // not a broken promise (its machine may be away).
        assertEquals(TaskMarkTime.DueNow, taskMarkTime(now, now))
        assertEquals(TaskMarkTime.DueNow, taskMarkTime(now - 1, now))
        assertEquals(TaskMarkTime.Next(now + minute), taskMarkTime(now + minute, now))
    }

    @Test
    fun `todos count while any is left`() {
        assertEquals(TodoProgress(2, 5), sessionRowMarks(row(summary(todos = TodoProgress(2, 5))), false, false).todos)
        assertNull(sessionRowMarks(row(summary(todos = TodoProgress(5, 5))), false, false).todos, "All done shows nothing")
        assertNull(sessionRowMarks(row(summary(todos = TodoProgress(0, 0))), false, false).todos)
    }

    @Test
    fun `a model error is urgent until it is recovered from or acknowledged`() {
        val errored = LastModelError(eventId = "e1", kind = "rate_limit", transient = true, rawSnippet = "429", atTs = 1, priorAssistantClaimsDone = false)
        fun urgent(error: LastModelError?) = sessionRowMarks(row(summary(error = error)), false, false).modelError
        assertTrue(urgent(errored), "Unrecovered")
        assertFalse(urgent(errored.copy(acknowledgedAt = 2)), "Acknowledged")
        assertFalse(urgent(errored.copy(bridgedForEventId = "e1")), "Recovered: a bridge answered this very error")
        assertTrue(urgent(errored.copy(bridgedForEventId = "e0", retriedAndFailed = true)), "A bridge that failed")
    }

    @Test
    fun `a request on an unconnected session is not shown`() {
        val marks = sessionRowMarks(row(summary(active = false, pending = 1), unread = true), detailedStatus = true, inRunningSection = false)
        assertNull(marks.requestKind)
        assertEquals(0, marks.pendingCount)
        assertTrue(marks.unreadDot, "Nothing takes the dot's place any more")
    }

    // ---------------------------------------------------------- job line --

    @Test
    fun `job line says progress and elapsed and admits staleness`() {
        fun status(job: AttachedJob, now: Long) = attachedJobStatus(
            job,
            now,
            left = { "left" },
            running = { "running" },
            noHeartbeat = { "no heartbeat" },
            stale = { "stale" },
        )
        fun statusIn(job: AttachedJob, now: Long, claimNow: Long?) = attachedJobStatus(
            job,
            now,
            claimNowMs = claimNow,
            left = { "left" },
            running = { "running" },
            noHeartbeat = { "no heartbeat" },
            stale = { "stale" },
        )
        val counted = job.copy(done = 12.0, total = 30.0, unit = "files", heartbeatAt = 184 * minute)
        // First what the web draws semibold (nothing, for a live job), then the rest.
        assertEquals("" to "· 40% · 12/30 files · 3h 5m", status(counted, 185 * minute))
        assertEquals("" to "· 18 files left · 5m", status(counted.copy(remaining = 18.0, heartbeatAt = 5 * minute), 5 * minute), "Remaining wins, as on web")
        assertEquals("" to "· running · 0s", status(job, 0), "Nothing to count: it says it runs")
        // A frozen job is not passed off as live: the stale mark, then how long it has run, the missing heartbeat and for how long.
        assertEquals("· stale" to " · 20m · no heartbeat · 20m", status(job, 20 * minute))
        // … the heartbeat's age being since the last heartbeat — 16 minutes here, not the job's whole running time.
        assertEquals("· stale" to " · 40% · 12/30 files · 3h 20m · no heartbeat · 16m", status(counted, 200 * minute))
        assertEquals(
            "· stale" to " · 18 files left · 5m · no heartbeat · 21m",
            status(job.copy(remaining = 18.0, unit = "files", startedAt = 16 * minute, heartbeatAt = 0), 21 * minute),
        )
        // No hub sample (`HubClock.hubNowMs` — a cold start): the line keeps the age it
        // can measure and makes no claim — no amber mark, no "no heartbeat …".
        assertEquals("" to "· running · 20m", statusIn(job, 20 * minute, claimNow = null))
        assertEquals(
            "" to "· 40% · 12/30 files · 3h 20m",
            statusIn(counted, 200 * minute, claimNow = null),
            "the claim is withheld, not the progress",
        )
    }

    // ---------------------------------------------------------- worktrees --

    @Test
    fun `a worktree is named by its name or the tail of its path`() {
        fun worktree(path: String, name: String) = SessionSummary(
            id = "s",
            active = true,
            metadata = SessionSummaryMetadata(path = path, worktree = WorktreeMetadata(basePath = "/repo/app", branch = "main", name = name, worktreePath = path)),
        )
        assertEquals("feat/rows", SessionListViewModel.worktreeLabel(worktree("/w/rows", "feat/rows")))
        assertEquals("nameless", SessionListViewModel.worktreeLabel(worktree("/w/nameless", " ")), "A blank name falls back to the path's tail")
        assertNull(SessionListViewModel.worktreeLabel(SessionSummary(id = "s", active = true)), "Not in a worktree")
    }

    // --------------------------------------------------------- title look --

    @Test
    fun `title strength steps sharply from unread bold to normal read to offline`() {
        val unreadOnline = sessionTitleLook(active = true, emphasizeUnread = true)
        val readOnline = sessionTitleLook(active = true, emphasizeUnread = false)
        val unreadOffline = sessionTitleLook(active = false, emphasizeUnread = true)
        val readOffline = sessionTitleLook(active = false, emphasizeUnread = false)

        assertEquals(FontWeight.Bold, unreadOnline.fontWeight)
        assertEquals(1f, unreadOnline.alpha)

        assertEquals(FontWeight.Normal, readOnline.fontWeight)
        assertEquals(RESTING_ALPHA, readOnline.alpha)

        assertEquals(FontWeight.Bold, unreadOffline.fontWeight)
        assertEquals(RESTING_ALPHA, unreadOffline.alpha)

        assertEquals(FontWeight.Normal, readOffline.fontWeight)
        assertEquals(OFFLINE_ALPHA, readOffline.alpha)

        assertTrue(unreadOnline.alpha > readOnline.alpha, "Unread must stand out sharply over read")
        assertTrue(readOnline.alpha > readOffline.alpha, "Offline must sit visibly lighter than read")
    }

    @Test
    fun `the two ends of the title are pulled apart`() {
        // P7c (2026-12-12): a running session's name comes up to nearly the ink
        // of an unread one, and a sleeping session's drops another notch — the
        // list is scanned by that gap, so it is pinned rather than left to the
        // constants' comments.
        assertTrue(RESTING_ALPHA >= 0.70f, "a running, read title is nearly the foreground: $RESTING_ALPHA")
        assertTrue(OFFLINE_ALPHA <= 0.30f, "a sleeping title is one notch lighter still: $OFFLINE_ALPHA")
        assertTrue(RESTING_ALPHA - OFFLINE_ALPHA >= 0.40f, "and the two are far apart: ${RESTING_ALPHA - OFFLINE_ALPHA}")
    }

    @Test
    fun `the unread dot wears the theme's success green`() {
        // P7c: it was the foreground colour — the same ink as the title beside
        // it, which read as decoration in the light theme and vanished in the
        // dark one. Both themes carry a green, and it is the token's own value.
        val light = HapiTokensLight
        val dark = HapiTokensDark
        assertEquals(light.badgeSuccessText, sessionUnreadDotColor(light))
        assertEquals(dark.badgeSuccessText, sessionUnreadDotColor(dark))
        assertTrue(sessionUnreadDotColor(light) != light.fg, "not the title's ink")
        assertTrue(sessionUnreadDotColor(dark) != dark.fg, "not the title's ink")
    }
}
