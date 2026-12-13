package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * `POST /api/sessions/:id/force-stop` on the wire (`ForceStopResponseSchema`
 * in `shared/src/schemas.ts`): what is sent, and each way the hub can say a
 * forced stop went.
 */
class ForceStopDecodingTest {

    @Test
    fun `the request carries only the word about ending the process`() {
        assertEquals("""{"kill":true}""", HapiJson.encodeToString(ForceStopRequest.serializer(), ForceStopRequest(kill = true)))
        assertEquals("""{"kill":false}""", HapiJson.encodeToString(ForceStopRequest.serializer(), ForceStopRequest(kill = false)))
        assertEquals(ForceStopRequest(kill = false), HapiJson.decodeFromString(ForceStopRequest.serializer(), """{"kill":false}"""))
    }

    @Test
    fun `each of the hub's four words for how it went decodes`() {
        val answers = mapOf(
            "already-idle" to ForceStopOutcome.ALREADY_IDLE,
            "aborted" to ForceStopOutcome.ABORTED,
            "killed" to ForceStopOutcome.KILLED,
            "detached" to ForceStopOutcome.DETACHED,
        )
        for ((word, outcome) in answers) {
            val response = HapiJson.decodeFromString(
                ForceStopResponse.serializer(),
                """{"ok":true,"outcome":"$word","pausedTasks":3}""",
            )
            assertEquals(ForceStopResponse(ok = true, outcome = outcome, pausedTasks = 3), response, word)
        }
        assertEquals(ForceStopOutcome.entries.size, answers.size)
    }

    @Test
    fun `a hub that counts no paused task decodes with none`() {
        val response = HapiJson.decodeFromString(ForceStopResponse.serializer(), """{"ok":true,"outcome":"killed"}""")
        assertTrue(response.ok)
        assertEquals(0, response.pausedTasks)
        assertEquals(ForceStopOutcome.KILLED, response.outcome)
    }
}
