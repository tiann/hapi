package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The session tasks on the wire (`shared/src/sessionTasks.ts`): a task as the
 * hub writes it, the change the app sends, the answers, and the SSE event that
 * says the tasks changed.
 */
class SessionTasksDecodingTest {

    @Test
    fun `a task as the hub writes it decodes with every key`() {
        val task = HapiJson.decodeFromString<SessionTask>(
            """{"id":"t-queue","sessionId":"s1","kind":"queue","state":"active","items":[{"text":"first"},{"text":"second"}],
                "intervalMs":600000,"maxRuns":null,"runCount":1,"totalRuns":2,"nextRunAt":null,"pending":true,
                "startAt":1796000000000,"lastRunAt":1796000000001,"lastError":null,"createdAt":1795999000000,"updatedAt":1796000000002}""",
        )
        assertEquals("t-queue", task.id)
        assertTrue(task.isQueue)
        assertFalse(task.isRepeat)
        assertFalse(task.isPaused)
        assertEquals(listOf("first", "second"), task.items.map { it.text })
        assertEquals(600_000L, task.intervalMs)
        assertNull(task.maxRuns)
        assertEquals(1, task.runCount)
        assertEquals(2, task.totalRuns)
        assertNull(task.nextRunAt)
        assertTrue(task.pending)
        assertEquals(1_796_000_000_002L, task.updatedAt)
        assertNull(task.lastError)
    }

    @Test
    fun `a paused repeat task held up by a machine that is offline`() {
        val task = HapiJson.decodeFromString<SessionTask>(
            """{"id":"t-repeat","sessionId":"s1","kind":"repeat","state":"paused","items":[{"text":"look"}],"intervalMs":86400000,
                "maxRuns":5,"runCount":2,"totalRuns":null,"nextRunAt":null,"pending":false,"startAt":1,"lastRunAt":2,
                "lastError":"machine_offline","createdAt":3,"updatedAt":4}""",
        )
        assertTrue(task.isRepeat)
        assertTrue(task.isPaused)
        assertEquals(5, task.maxRuns)
        assertEquals(SessionTaskError.MACHINE_OFFLINE, task.lastError)
    }

    @Test
    fun `the list the hub answers`() {
        val answer = HapiJson.decodeFromString<SessionTaskListResponse>("""{"tasks":[{"id":"t1","sessionId":"s1","kind":"repeat","state":"active","items":[{"text":"a"}],"intervalMs":60000,"maxRuns":null,"runCount":0,"totalRuns":null,"nextRunAt":9,"pending":false,"startAt":1,"lastRunAt":null,"lastError":null,"createdAt":1,"updatedAt":1}]}""")
        assertEquals(1, answer.tasks.size)
        assertEquals("a", answer.tasks.single().items.single().text)
        assertEquals(0, HapiJson.decodeFromString<SessionTaskListResponse>("""{"tasks":[]}""").tasks.size)
    }

    @Test
    fun `a change carries only what changes`() {
        assertEquals("""{"paused":true}""", UpdateSessionTaskRequest(paused = true).toJson().toString())
        assertEquals("""{"paused":false}""", UpdateSessionTaskRequest(paused = false).toJson().toString())
        // Nothing to change is not sent as a null: the key is left out (the hub wants at least one field).
        assertEquals("""{}""", UpdateSessionTaskRequest().toJson().toString())
    }

    @Test
    fun `a run limit removed is a null on purpose and an untouched one is not sent`() {
        val removed = UpdateSessionTaskRequest(maxRuns = RunLimit.NONE).toJson().toString()
        assertEquals("""{"maxRuns":null}""", removed, "the app's JSON leaves nulls out; here it is the meaning")
        assertEquals("""{"maxRuns":7}""", UpdateSessionTaskRequest(maxRuns = RunLimit(7)).toJson().toString())
        assertEquals("""{}""", UpdateSessionTaskRequest(paused = null, text = null, items = null, intervalMs = null, maxRuns = null).toJson().toString())
    }

    @Test
    fun `the whole of a change`() {
        val queue = UpdateSessionTaskRequest(
            text = "look", items = listOf(SessionTaskItem("first"), SessionTaskItem("second")),
            intervalMs = 600_000L, maxRuns = RunLimit(3),
        ).toJson().toString()
        assertEquals("""{"text":"look","items":[{"text":"first"},{"text":"second"}],"intervalMs":600000,"maxRuns":3}""", queue)
    }

    @Test
    fun `a task to make`() {
        assertEquals(
            """{"kind":"repeat","intervalMs":600000,"text":"look","maxRuns":5}""",
            HapiJson.encodeToString(CreateSessionTaskRequest.serializer(), CreateSessionTaskRequest.repeat("look", 600_000L, maxRuns = 5)),
        )
        assertEquals(
            """{"kind":"queue","intervalMs":600000,"items":[{"text":"a"},{"text":"b"}],"startAt":9}""",
            HapiJson.encodeToString(CreateSessionTaskRequest.serializer(), CreateSessionTaskRequest.queue(listOf("a", "b"), 600_000L, startAt = 9)),
        )
    }

    @Test
    fun `a run of a task as the hub writes it`() {
        val run = HapiJson.decodeFromString<SessionTaskRun>(
            """{"id":"r1","sessionId":"s1","taskId":"t1","taskKind":"queue","runNumber":2,"outcome":"sent","scheduledFor":5,"recordedAt":6,"takenAt":null,"detail":null,"preview":"second"}""",
        )
        assertEquals("queue", run.taskKind)
        assertEquals(2, run.runNumber)
        assertEquals("sent", run.outcome)
        assertEquals("second", run.preview)
    }

    @Test
    fun `the answers to a change and a delete`() {
        val changed = HapiJson.decodeFromString<SessionTaskResponse>("""{"task":{"id":"t1","sessionId":"s1","kind":"repeat","state":"paused","items":[{"text":"a"}],"intervalMs":60000,"maxRuns":null,"runCount":0,"totalRuns":null,"nextRunAt":null,"pending":false,"startAt":1,"lastRunAt":null,"lastError":null,"createdAt":1,"updatedAt":1}}""")
        assertTrue(changed.task.isPaused)

        val deleted = HapiJson.decodeFromString<SessionTaskDeleteResponse>("""{"ok":true,"prompt":"cancelled"}""")
        assertTrue(deleted.ok)
        assertEquals(SessionTaskDeleteResponse.PROMPT_CANCELLED, deleted.prompt)
        assertEquals(SessionTaskDeleteResponse.PROMPT_NONE, HapiJson.decodeFromString<SessionTaskDeleteResponse>("""{"ok":true}""").prompt)
    }

    @Test
    fun `session-tasks-changed names the session only`() {
        val event = assertIs<SyncEvent.SessionTasksChanged>(SyncEvents.parse("""{"type":"session-tasks-changed","sessionId":"s1"}"""))
        assertEquals("s1", event.sessionId)
        assertNull(event.namespace)

        val named = assertIs<SyncEvent.SessionTasksChanged>(SyncEvents.parse("""{"type":"session-tasks-changed","namespace":"default","sessionId":"s2"}"""))
        assertEquals("default", named.namespace)
        assertEquals("s2", named.sessionId)
    }

    @Test
    fun `a frame of that type without its session is not an event`() {
        assertIs<SyncEvent.Unknown>(SyncEvents.parse("""{"type":"session-tasks-changed"}"""))
        assertIs<SyncEvent.Unknown>(SyncEvents.parse("""{"type":"session-tasks-changed","sessionId":42}"""))
    }
}
