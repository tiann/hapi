package app.hapi.companion.feature.chat.tasks

import app.hapi.protocol.wire.CreateSessionTaskRequest
import app.hapi.protocol.wire.RunLimit
import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskItem
import app.hapi.protocol.wire.SessionTaskLimits
import app.hapi.protocol.wire.toJson
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * What a person types to make a task or change one, checked and turned into
 * what the hub takes, as the web's `lib/sessionTasks.ts` does it.
 */
class TaskDraftsTest {
    private val zone: ZoneId = ZoneId.of("UTC")
    /** 2026-12-06 00:00:00 UTC. */
    private val now = 1_796_515_200_000L
    private val minute = 60_000L
    private val hour = 60 * minute
    private val day = 24 * hour
    private val maxText = SessionTaskLimits.MAX_TEXT_LENGTH

    private fun repeat(text: String = "", value: String = "10", unit: TaskUnit = TaskUnit.MINUTE, first: FirstRun = FirstRun.Now, runs: String = "") =
        RepeatTaskDraft(text, TaskInterval(value, unit), first, runs)

    private fun queue(vararg items: String, value: String = "10", unit: TaskUnit = TaskUnit.MINUTE) =
        QueueTaskDraft(items.toList().ifEmpty { listOf("") }, TaskInterval(value, unit), FirstRun.Now)

    private fun task(kind: String, items: List<String>, runCount: Int = 0, intervalMs: Long = 10 * minute, maxRuns: Int? = null) = SessionTask(
        id = "t", sessionId = "s", kind = kind, state = SessionTask.STATE_ACTIVE, items = items.map { SessionTaskItem(it) },
        intervalMs = intervalMs, maxRuns = maxRuns, runCount = runCount, startAt = now, createdAt = now, updatedAt = now,
    )

    private fun <T> built(build: TaskBuild<T>): T = (build as TaskBuild.Ok).value
    private fun refused(build: TaskBuild<*>): TaskDraftError = (build as TaskBuild.Refused).error

    // ------------------------------------------------------------- a repeat task --

    @Test
    fun `an empty repeat form takes the composer's text as its message`() {
        val made = built(buildRepeatRequest(EMPTY_REPEAT_DRAFT, "check the dependencies", now, zone))
        assertTrue(made.fromComposer, "the composer's text became the task")
        assertEquals(
            CreateSessionTaskRequest(kind = "repeat", text = "check the dependencies", intervalMs = 10 * minute),
            made.request,
        )
    }

    @Test
    fun `a typed message is the message and the composer keeps its text`() {
        val made = built(buildRepeatRequest(repeat(text = "look"), "still here", now, zone))
        assertFalse(made.fromComposer)
        assertEquals("look", made.request.text)
        // The composer's text is only what the form shows while nothing is typed.
        assertEquals("check", repeatDraftMessage(EMPTY_REPEAT_DRAFT, "check"))
        assertEquals("look", repeatDraftMessage(repeat(text = "look"), "check"))
    }

    @Test
    fun `a repeat task with nothing to send is refused`() {
        assertEquals(TaskDraftError.Message, refused(buildRepeatRequest(EMPTY_REPEAT_DRAFT, "   ", now, zone)))
        assertEquals(TaskDraftError.Message, refused(buildRepeatRequest(repeat(text = " "), "words", now, zone)))
        assertEquals(TaskDraftError.MessageTooLong, refused(buildRepeatRequest(repeat(text = "x".repeat(maxText + 1)), "", now, zone)))
    }

    @Test
    fun `the interval must be a minute to thirty days`() {
        for (value in listOf("", "0", "abc", "-5")) assertEquals(TaskDraftError.Interval, refused(buildRepeatRequest(repeat(text = "a", value = value), "", now, zone)), value)
        assertEquals(TaskDraftError.Interval, refused(buildRepeatRequest(repeat(text = "a", value = "0.5"), "", now, zone)), "half a minute is too short")
        assertEquals(TaskDraftError.IntervalTooLong, refused(buildRepeatRequest(repeat(text = "a", value = "31", unit = TaskUnit.DAY), "", now, zone)))
        // A minute and a day short of the limit are taken; a count may have a fraction.
        assertEquals(60_000L, built(buildRepeatRequest(repeat(text = "a", value = "1"), "", now, zone)).request.intervalMs)
        assertEquals(30 * day, built(buildRepeatRequest(repeat(text = "a", value = "30", unit = TaskUnit.DAY), "", now, zone)).request.intervalMs)
        assertEquals(90_000L, built(buildRepeatRequest(repeat(text = "a", value = "1.5"), "", now, zone)).request.intervalMs)
        assertEquals(3_600_000L, built(buildRepeatRequest(repeat(text = "a", value = "1", unit = TaskUnit.HOUR), "", now, zone)).request.intervalMs)
        assertEquals(90 * minute, intervalMs(TaskInterval("90")))
        assertNull(intervalMs(TaskInterval("  ")))
        assertNull(intervalMs(TaskInterval("Infinity")))
    }

    @Test
    fun `the first run is now or a time that is at most a minute back and at most a year ahead`() {
        val ahead = FirstRun.At("2026-12-06", "00:05")
        assertEquals(now + 5 * minute, built(buildRepeatRequest(repeat(text = "a", first = ahead), "", now, zone)).request.startAt)
        assertNull(built(buildRepeatRequest(repeat(text = "a"), "", now, zone)).request.startAt, "now: nothing is sent")
        // The hub tolerates a minute back (a slow request); more than that is not a first run any more.
        assertEquals(now - minute, built(buildRepeatRequest(repeat(text = "a", first = FirstRun.At("2026-12-05", "23:59")), "", now, zone)).request.startAt)
        assertEquals(TaskDraftError.FirstRun, refused(buildRepeatRequest(repeat(text = "a", first = FirstRun.At("2026-12-05", "23:58")), "", now, zone)))
        assertEquals(TaskDraftError.FirstRun, refused(buildRepeatRequest(repeat(text = "a", first = FirstRun.At("2026-12-05", "")), "", now, zone)), "half typed")
        assertEquals(TaskDraftError.FirstRun, refused(buildRepeatRequest(repeat(text = "a", first = FirstRun.At("2027-02-30", "10:00")), "", now, zone)), "a day that does not exist")
        // A year ahead to the minute is still within reach (the web compares with `>`).
        assertEquals(now + 366 * day, built(buildRepeatRequest(repeat(text = "a", first = FirstRun.At("2027-12-07", "00:00")), "", now, zone)).request.startAt)
        assertEquals(TaskDraftError.FirstRunTooFar, refused(buildRepeatRequest(repeat(text = "a", first = FirstRun.At("2027-12-08", "00:00")), "", now, zone)))
        assertNull(firstRunIssue(FirstRun.At("2026-12-06", "00:05"), now, zone))
        assertEquals(TaskDraftError.FirstRunTooFar, firstRunIssue(FirstRun.At("2027-12-08", "00:00"), now, zone))
    }

    @Test
    fun `a whole number of runs or nothing`() {
        assertNull(built(buildRepeatRequest(repeat(text = "a", runs = " "), "", now, zone)).request.maxRuns)
        assertEquals(5, built(buildRepeatRequest(repeat(text = "a", runs = "5"), "", now, zone)).request.maxRuns)
        for (runs in listOf("0", "-1", "abc", "2.5", "10001")) {
            assertEquals(TaskDraftError.Runs, refused(buildRepeatRequest(repeat(text = "a", runs = runs), "", now, zone)), runs)
        }
        assertEquals(10_000, built(buildRepeatRequest(repeat(text = "a", runs = "10000"), "", now, zone)).request.maxRuns)
    }

    // --------------------------------------------------------------- a queue --

    @Test
    fun `a queue sends its typed rows without the blank ones`() {
        val made = built(buildQueueRequest(queue("first", "  ", "third", ""), "", now, zone))
        assertEquals(CreateSessionTaskRequest(kind = "queue", items = listOf(SessionTaskItem("first"), SessionTaskItem("third")), intervalMs = 10 * minute), made.request)
        assertFalse(made.fromComposer)
    }

    @Test
    fun `the composer's text is a queue's first prompt while its first row is blank`() {
        val made = built(buildQueueRequest(queue("", "second"), "from the composer", now, zone))
        assertEquals(listOf("from the composer", "second"), made.request.items?.map { it.text })
        assertTrue(made.fromComposer)
        // Once the first row has its own words the composer keeps them.
        val own = built(buildQueueRequest(queue("mine", "second"), "from the composer", now, zone))
        assertEquals(listOf("mine", "second"), own.request.items?.map { it.text })
        assertFalse(own.fromComposer)
        assertTrue(queueUsesComposer(EMPTY_QUEUE_DRAFT, "words"))
        assertFalse(queueUsesComposer(EMPTY_QUEUE_DRAFT, " "))
        assertFalse(queueUsesComposer(queue("typed"), "words"))
    }

    @Test
    fun `a queue with nothing to send is refused and so is one too long`() {
        assertEquals(TaskDraftError.Queue, refused(buildQueueRequest(EMPTY_QUEUE_DRAFT, "", now, zone)))
        assertEquals(TaskDraftError.TooMany, refused(buildQueueRequest(queue(*Array(51) { "p$it" }), "", now, zone)))
        assertEquals(TaskDraftError.TooMany, refused(buildQueueRequest(queue("", *Array(50) { "p$it" }), "the composer's", now, zone)), "the composer's counts too")
        assertEquals(50, built(buildQueueRequest(queue(*Array(50) { "p$it" }), "", now, zone)).request.items?.size)
        assertEquals(TaskDraftError.MessageTooLong, refused(buildQueueRequest(queue("x".repeat(maxText + 1)), "", now, zone)))
        assertEquals(TaskDraftError.Interval, refused(buildQueueRequest(queue("a", value = ""), "", now, zone)))
    }

    // ---------------------------------------------------------- what exists already --

    @Test
    fun `an interval is shown in the largest unit it is whole in`() {
        assertEquals(TaskInterval("10", TaskUnit.MINUTE), intervalOf(10 * minute))
        assertEquals(TaskInterval("1.5", TaskUnit.MINUTE), intervalOf(90_000))
        assertEquals(TaskInterval("2", TaskUnit.HOUR), intervalOf(2 * hour))
        assertEquals(TaskInterval("23", TaskUnit.HOUR), intervalOf(23 * hour))
        assertEquals(TaskInterval("1", TaskUnit.DAY), intervalOf(day))
        assertEquals(TaskInterval("30", TaskUnit.DAY), intervalOf(30 * day))
    }

    @Test
    fun `the first time offered is the first whole minute a minute ahead`() {
        // 2026-12-06 00:00:00.000 → 00:01; half a second later → 00:02 (as the web's `minDateTimeLocal`).
        assertEquals(FirstRun.At("2026-12-06", "00:01"), earliestFirstRun(now, zone))
        assertEquals(FirstRun.At("2026-12-06", "00:02"), earliestFirstRun(now + 500, zone))
        // Across midnight, in the zone it is read in.
        assertEquals(FirstRun.At("2026-12-06", "00:00"), earliestFirstRun(now - 90_000, zone))
        assertEquals(FirstRun.At("2026-12-05", "23:59"), earliestFirstRun(now - 2 * minute, zone))
        assertEquals(FirstRun.At("2026-12-06", "08:01"), earliestFirstRun(now, ZoneId.of("Asia/Shanghai")))
    }

    // --------------------------------------------------------------- changing --

    @Test
    fun `a repeat task's change carries only what differs and nothing when nothing does`() {
        val task = task("repeat", listOf("look"), runCount = 2, intervalMs = 10 * minute, maxRuns = 5)
        val same = built(buildRepeatEditRequest(task, repeatDraftOf(task)))
        assertTrue(same.isEmptyChange)
        assertTrue(built(buildRepeatEditRequest(task, repeat(text = "look", value = "10", runs = "5"))).isEmptyChange)

        val changed = built(buildRepeatEditRequest(task, repeat(text = "new words", value = "30", unit = TaskUnit.HOUR, runs = "5")))
        assertEquals("new words", changed.text)
        assertEquals(30 * hour, changed.intervalMs)
        assertNull(changed.maxRuns, "an untouched limit is not sent")
        assertEquals("""{"text":"new words","intervalMs":108000000}""", changed.toJson().toString())

        // An emptied limit is removed with a null on purpose — also when the form never showed it.
        assertEquals(RunLimit.NONE, built(buildRepeatEditRequest(task, repeat(text = "look", runs = ""))).maxRuns)
        assertEquals(RunLimit.NONE, built(buildRepeatEditRequest(task, repeat(text = "new words", value = "30", unit = TaskUnit.HOUR))).maxRuns)
        assertEquals(RunLimit(9), built(buildRepeatEditRequest(task, repeat(text = "look", runs = "9"))).maxRuns)
        // A limit below what already went out is not a change.
        assertEquals(TaskDraftError.RunsBelowSent, refused(buildRepeatEditRequest(task, repeat(text = "look", runs = "1"))))
        assertEquals(TaskDraftError.Message, refused(buildRepeatEditRequest(task, repeat(text = "", runs = "5"))))
        assertEquals(TaskDraftError.Interval, refused(buildRepeatEditRequest(task, repeat(text = "look", value = "0"))))
        assertEquals(TaskDraftError.Runs, refused(buildRepeatEditRequest(task, repeat(text = "look", runs = "x"))))
    }

    @Test
    fun `a queue's change replaces what it has not sent and keeps what it has`() {
        val task = task("queue", listOf("sent", "left one", "left two"), runCount = 1, intervalMs = 15 * minute)
        assertEquals(listOf("left one", "left two"), unsentQueueItems(task))
        assertEquals(listOf("left one", "left two"), queueDraftOf(task).items)
        assertTrue(built(buildQueueEditRequest(task, queueDraftOf(task))).isEmptyChange)

        val changed = built(buildQueueEditRequest(task, queue("moved up", value = "20")))
        assertEquals(listOf("moved up"), changed.items?.map { it.text })
        assertEquals(20 * minute, changed.intervalMs)

        // Only the gap of a queue may change; its rows may not be emptied while it still has prompts.
        val gapOnly = built(buildQueueEditRequest(task, queueDraftOf(task).copy(interval = TaskInterval("20"))))
        assertNull(gapOnly.items)
        assertEquals(TaskDraftError.Queue, refused(buildQueueEditRequest(task, queue(""))))
        assertEquals(TaskDraftError.Interval, refused(buildQueueEditRequest(task, queue("a", value = ""))))
    }

    @Test
    fun `a queue that sent everything has one blank row to edit and only its gap to change`() {
        val task = task("queue", listOf("only"), runCount = 1)
        assertEquals(listOf(""), queueEditorRows(task))
        assertTrue(built(buildQueueEditRequest(task, queue(""))).isEmptyChange)
        assertEquals(30 * minute, built(buildQueueEditRequest(task, queue("", value = "30"))).intervalMs)
    }

    @Test
    fun `a row of the queue moves and nowhere is no move`() {
        val items = listOf("a", "b", "c")
        assertEquals(listOf("b", "a", "c"), moveQueueItem(items, 1, 0))
        assertEquals(listOf("a", "c", "b"), moveQueueItem(items, 2, 1))
        assertEquals(items, moveQueueItem(items, 1, 1))
        assertEquals(items, moveQueueItem(items, 0, 3))
        assertEquals(items, moveQueueItem(items, 0, -1))
        assertEquals(listOf("a", "b"), items.filterIndexed { at, _ -> at != 2 })
        assertEquals(listOf(""), listOf("a").filterIndexed { at, _ -> at != 0 }.ifEmpty { listOf("") })
    }
}
