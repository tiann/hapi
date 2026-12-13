package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6s A: the hub's `dryRun` answer, as the confirm reads it
 * (`hub/src/sync/restartPlan.ts` `RestartPlan`, web `previewSessionRestartAll`).
 *
 * The numbers are the hub's own — `queued` of `total`, the reasons behind
 * `skipped`, and how many queued sessions keep a stale `session_jobs` meter — and
 * the records behind that last number come off the same answer's decisions, so a
 * page can offer to clear exactly what it showed. A hub from before the field
 * says nothing rather than zero.
 */
class RestartPlanWireTest {

    private fun decode(json: String): SessionRestartDryRun =
        HapiJson.decodeFromString(SessionRestartDryRun.serializer(), json)

    @Test
    fun `a plan's counts and the records behind its stale meters are one answer`() {
        val answer = decode(
            """
            {
              "plan": {
                "candidates": [{ "sessionId": "s1", "machineId": "m1", "flavor": "dsh" }],
                "decisions": [
                  { "sessionId": "s1", "machineId": "m1", "status": "queued", "jobStale": true,
                    "staleJob": { "jobKey": "batch.001", "runId": "r7", "startedAt": 1000, "heartbeatAt": 2000 } },
                  { "sessionId": "s2", "machineId": "m1", "status": "skipped", "reason": "busy_turn" }
                ],
                "truncated": false
              },
              "counts": {
                "total": 2, "queued": 1, "skipped": 1,
                "byReason": { "busy_turn": 1 }, "staleJobs": 1
              }
            }
            """.trimIndent(),
        )

        assertEquals(1, answer.counts.queued)
        assertEquals(1, answer.counts.skipped)
        assertEquals(mapOf("busy_turn" to 1), answer.counts.byReason)
        val metres = staleJobMetersOf(answer.plan)
        assertEquals(
            listOf(SessionRestartStaleJob("s1", "batch.001", "r7", 1000, 2000)),
            metres,
        )
        assertEquals(1, answer.countsWithMeters().staleJobsOrNull)
        assertEquals(metres, answer.countsWithMeters().staleMeters)
    }

    @Test
    fun `a record without what a clear needs is not claimed`() {
        // A key with no generation, a row with no start, and one written with the older field name: only the last
        // is a record this page can hand to `clear-stale`, and the count still says what the hub said.
        val answer = decode(
            """
            {
              "plan": {
                "decisions": [
                  { "sessionId": "s1", "status": "queued", "staleJob": { "jobKey": "k1", "startedAt": 5, "heartbeatAt": 6 } },
                  { "sessionId": "s2", "status": "queued", "staleJob": { "jobKey": "k2", "heartbeatAt": 6 } },
                  { "sessionId": "s3", "status": "queued", "staleJob": { "key": "k3", "runId": "r1", "startedAt": 7, "heartbeatAt": 8 } }
                ]
              },
              "counts": { "total": 3, "queued": 3, "skipped": 0, "byReason": {}, "staleJobs": 3 }
            }
            """.trimIndent(),
        )

        // A row with no generation is still clearable: the clear then names none, and the hub refuses a record it
        // cannot match rather than removing someone else's meter.
        assertEquals(
            listOf(
                SessionRestartStaleJob("s1", "k1", null, 5, 6),
                SessionRestartStaleJob("s3", "k3", "r1", 7, 8),
            ),
            staleJobMetersOf(answer.plan),
        )
        assertEquals(3, answer.counts.staleJobs)
        assertEquals(3, answer.countsWithMeters().staleJobsOrNull)
    }

    @Test
    fun `a hub that cannot count stale meters says nothing rather than zero`() {
        val answer = decode(
            """
            { "plan": { "decisions": [] }, "counts": { "total": 0, "queued": 0, "skipped": 0, "byReason": {} } }
            """.trimIndent(),
        )

        assertNull(answer.counts.staleJobs)
        assertNull(answer.countsWithMeters().staleJobsOrNull)
        assertTrue(answer.countsWithMeters().staleMeters.isEmpty())
        assertTrue(staleJobMetersOf(null).isEmpty())
    }

    @Test
    fun `the request a dry run is asked with says so`() {
        val json = HapiJson.encodeToString(
            SessionRestartAllRequest.serializer(),
            SessionRestartAllRequest(machineIds = listOf("m1"), includeBusy = true, dryRun = true),
        )

        assertTrue(json.contains("\"dryRun\":true"), json)
        assertTrue(json.contains("\"includeBusy\":true"), json)
        assertTrue(json.contains("\"machineIds\":[\"m1\"]"), json)
    }
}
