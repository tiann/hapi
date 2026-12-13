package app.hapi.companion.feature.chat

import app.hapi.protocol.wire.SessionTask
import app.hapi.protocol.wire.SessionTaskError
import app.hapi.protocol.wire.SessionTaskItem
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * What the app works out about a task before it says it, as the web does
 * (`lib/sessionTasks.ts`: `displayedSessionTaskPrompt`, `taskStatus`,
 * `describeIntervalMs`).
 */
class SessionTaskLogicTest {
    private val now = 1_797_000_000_000L

    private fun task(
        kind: String = SessionTask.KIND_REPEAT,
        state: String = SessionTask.STATE_ACTIVE,
        runCount: Int = 0,
        pending: Boolean = false,
        nextRunAt: Long? = now + 60_000,
        lastError: String? = null,
        items: List<String> = listOf("one"),
    ) = SessionTask(
        id = "t", sessionId = "s", kind = kind, state = state, items = items.map { SessionTaskItem(it) }, intervalMs = 600_000,
        runCount = runCount, nextRunAt = nextRunAt, pending = pending, lastError = lastError, startAt = now,
    )

    @Test
    fun `the prompt shown is the one just sent while it waits and the next one otherwise`() {
        val queue = task(kind = SessionTask.KIND_QUEUE, runCount = 1, items = listOf("one", "two", "three"))
        assertEquals("two", displayedSessionTaskPrompt(queue))
        assertEquals("one", displayedSessionTaskPrompt(queue.copy(pending = true)))
        // One that has sent its whole list shows the last of it.
        assertEquals("three", displayedSessionTaskPrompt(queue.copy(runCount = 9)))
        assertEquals("three", displayedSessionTaskPrompt(queue.copy(runCount = 9, pending = true)))
        assertEquals("", displayedSessionTaskPrompt(queue.copy(items = emptyList())))
    }

    @Test
    fun `the line under a task reads the task in the web's order`() {
        fun kind(state: String = SessionTask.STATE_ACTIVE, pending: Boolean = false, nextRunAt: Long? = now + 60_000, lastError: String? = null) =
            taskStatusKind(task(state = state, pending = pending, nextRunAt = nextRunAt, lastError = lastError), now)

        // Paused comes first, whatever else the task carries.
        assertEquals(TaskStatusKind.PAUSED, kind(state = SessionTask.STATE_PAUSED, lastError = SessionTaskError.SEND_FAILED, pending = true))
        // Then what holds it up, then a prompt still out.
        assertEquals(TaskStatusKind.HELD_UP, kind(lastError = SessionTaskError.MACHINE_OFFLINE, pending = true))
        assertEquals(TaskStatusKind.WAITING, kind(pending = true, nextRunAt = null))
        // Then when it runs: nothing yet means it is starting; a time gone by means it is due.
        assertEquals(TaskStatusKind.STARTING, kind(nextRunAt = null))
        assertEquals(TaskStatusKind.DUE_NOW, kind(nextRunAt = now))
        assertEquals(TaskStatusKind.DUE_NOW, kind(nextRunAt = now - 1))
        assertEquals(TaskStatusKind.NEXT_RUN, kind(nextRunAt = now + 1))
    }

    @Test
    fun `an interval is read in the largest unit it is whole in`() {
        assertEquals(10.0 to TaskIntervalUnit.MINUTE, describeIntervalMs(600_000))
        assertEquals(1.5 to TaskIntervalUnit.MINUTE, describeIntervalMs(90_000))
        assertEquals(90.0 to TaskIntervalUnit.MINUTE, describeIntervalMs(90 * 60_000))
        assertEquals(2.0 to TaskIntervalUnit.HOUR, describeIntervalMs(7_200_000))
        // Twenty-three hours is not a day.
        assertEquals(23.0 to TaskIntervalUnit.HOUR, describeIntervalMs(86_400_000 - 3_600_000))
        assertEquals(1.0 to TaskIntervalUnit.DAY, describeIntervalMs(86_400_000))
        assertEquals(30.0 to TaskIntervalUnit.DAY, describeIntervalMs(30L * 86_400_000))
    }

    @Test
    fun `a count is written as the web writes it`() {
        assertEquals("10", countText(10.0))
        assertEquals("1", countText(1.0))
        assertEquals("1.5", countText(1.5))
        assertEquals("0", countText(0.0))
        assertEquals("720", countText(720.0))
    }
}
