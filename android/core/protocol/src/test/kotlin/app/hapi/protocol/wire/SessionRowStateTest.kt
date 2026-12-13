package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json

/**
 * What the web's session row reads off a summary and the hub's patches
 * (`components/SessionRowSummary.tsx`, `lib/sessionInProgress.ts`): tool work
 * the hub sees in the tail, the hub's own tasks, a Codex import, a model
 * error, and the heartbeat the "in progress" section trusts.
 */
class SessionRowStateTest {
    private fun patch(json: String): SessionPatch = SessionPatches.parse(Json.parseToJsonElement(json))!!

    @Test
    fun `decodes the row's state off a summary and defaults what an older hub omits`() {
        val summary = HapiJson.decodeFromString(
            SessionSummary.serializer(),
            """
            {
              "id": "sess-1", "active": true, "thinking": false, "activeAt": 1, "updatedAt": 2,
              "backgroundTaskCount": 0, "derivedToolWork": true,
              "futureScheduledMessageCount": 0, "activeTaskCount": 2, "nextTaskRunAt": 1755000009000,
              "attachedJob": {
                "key": "import", "label": "Import", "status": "running", "done": 12, "total": 30,
                "latestRunningHeartbeatAt": 1755000008000, "heartbeatAt": 1755000001000,
                "startedAt": 1754900000000, "updatedAt": 1755000008000
              },
              "metadata": {
                "path": "/data/github/hapi",
                "codexImportedAt": 1754000000000,
                "lastModelError": {
                  "eventId": "err-1", "kind": "rate_limit", "transient": true, "rawSnippet": "429",
                  "atTs": 1755000000000, "priorAssistantClaimsDone": false, "lastUserMessage": "the prompt"
                }
              }
            }
            """.trimIndent(),
        )
        assertEquals(true, summary.derivedToolWork)
        assertEquals(2, summary.activeTaskCount)
        assertEquals(1_755_000_009_000L, summary.nextTaskRunAt)
        assertEquals(1_755_000_008_000L, summary.attachedJob?.latestRunningHeartbeatAt)
        assertEquals(1_754_000_000_000L, summary.metadata?.codexImportedAt)
        val error = summary.metadata?.lastModelError!!
        assertEquals(LastModelError.State.UNRECOVERED, error.uiState)
        assertTrue(error.isUrgent, "Unrecovered: the row's amber mark")

        // An older hub: none of it is on the wire, and nothing fails.
        val older = HapiJson.decodeFromString(SessionSummary.serializer(), """{"id": "s", "active": true, "thinking": false}""")
        assertNull(older.derivedToolWork)
        assertEquals(0, older.activeTaskCount)
        assertNull(older.nextTaskRunAt)
        assertNull(older.metadata?.codexImportedAt)
        assertNull(older.metadata?.lastModelError)
    }

    @Test
    fun `a model error is urgent until it is recovered from or acknowledged`() {
        val error = LastModelError(
            eventId = "err-1", kind = "rate_limit", transient = true, rawSnippet = "429",
            atTs = 1, priorAssistantClaimsDone = false,
        )
        assertEquals(LastModelError.State.UNRECOVERED, error.uiState)
        assertTrue(error.isUrgent)
        assertEquals(LastModelError.State.RECOVERED, error.copy(bridgedForEventId = "err-1").uiState, "A bridge answered this very error")
        assertFalse(error.copy(bridgedForEventId = "err-1").isUrgent)
        assertTrue(error.copy(bridgedForEventId = "err-0").isUrgent, "A bridge answered an earlier error")
        assertEquals(LastModelError.State.BRIDGE_FAILED, error.copy(bridgedForEventId = "err-1", retriedAndFailed = true).uiState)
        assertTrue(error.copy(bridgedForEventId = "err-1", retriedAndFailed = true).isUrgent, "A bridge that failed is still urgent")
        assertNull(error.copy(acknowledgedAt = 2).uiState, "Acknowledged")
        assertFalse(error.copy(acknowledgedAt = 2, retriedAndFailed = true).isUrgent, "Whatever else: acknowledged")
        // A change to the error's shape on the wire cannot fail the whole list.
        assertTrue(LastModelError(eventId = "e").isUrgent)
    }

    @Test
    fun `the in-progress section trusts the newest running heartbeat`() {
        val now = 1_000_000L
        val stale = AttachedJob(
            key = "k", label = "Import", status = AttachedJob.STATUS_RUNNING,
            heartbeatAt = now - AttachedJob.STALE_AFTER_MS - 1, startedAt = 0, updatedAt = 0,
        )
        assertTrue(stale.isStale(now))
        assertTrue(stale.isStaleForSection(now))
        // The job's own heartbeat is old, but the hub names a newer one among the session's running jobs.
        val freshened = stale.copy(latestRunningHeartbeatAt = now)
        assertTrue(freshened.isStale(now), "The row still goes by the job's own heartbeat")
        assertFalse(freshened.isStaleForSection(now), "The section goes by the newest")
    }

    @Test
    fun `tool work in the tail arrives as a patch and is told apart from keep-alive churn`() {
        val current = SessionSummary(id = "s", active = true, thinking = false)
        val working = SummaryPatching.applySessionSummaryPatch(current, patch("""{"derivedToolWork": true}"""))
        assertEquals(current.copy(derivedToolWork = true), working)
        assertFalse(SummaryPatching.isRenderIrrelevantPatch(current, working), "The row's mark and spinner change: not churn")
        // The same flag again, with only the keep-alive moving, changes nothing that renders.
        val again = SummaryPatching.applySessionSummaryPatch(working, patch("""{"derivedToolWork": true, "activeAt": 5}"""))
        assertTrue(SummaryPatching.isRenderIrrelevantPatch(working, again))
        val idle = SummaryPatching.applySessionSummaryPatch(working, patch("""{"derivedToolWork": false}"""))
        assertEquals(false, idle.derivedToolWork)
        assertFalse(SummaryPatching.isRenderIrrelevantPatch(working, idle))
        // Absent, the flag stays.
        assertEquals(true, SummaryPatching.applySessionSummaryPatch(working, patch("""{"thinking": true}""")).derivedToolWork)
        // As the hub sends it, with the keep-alive's own fields.
        val live = SummaryPatching.applySessionSummaryPatch(
            current,
            patch("""{"active": true, "thinking": false, "activeAt": 9, "derivedToolWork": true, "backgroundTaskCount": 0}"""),
        )
        assertEquals(true, live.derivedToolWork)
    }

    @Test
    fun `a full session projects its tail work and starts the hub's task counts at nothing`() {
        val session = Session(
            id = "s", namespace = "default", seq = 0, createdAt = 1, updatedAt = 2,
            active = true, metadataVersion = 1, agentStateVersion = 1,
            thinking = false, thinkingAt = 0, derivedToolWork = true,
        )
        val summary = SummaryPatching.toSessionSummary(session)
        assertEquals(true, summary.derivedToolWork)
        assertEquals(0, summary.activeTaskCount, "Not in a Session: the caller carries the old row's counts over")
        assertEquals(false, SummaryPatching.toSessionSummary(session.copy(derivedToolWork = null)).derivedToolWork)
    }
}
