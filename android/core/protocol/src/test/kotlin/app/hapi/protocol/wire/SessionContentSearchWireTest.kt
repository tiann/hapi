package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.serialization.encodeToString

class SessionContentSearchWireTest {
    @Test
    fun `global results carry a slim session and its newest matching message`() {
        // Shape from hub/src/web/routes/sessions.test.ts, with forward-compatible extras.
        val response = HapiJson.decodeFromString<SessionContentSearchResponse>(
            """
            {
              "results": [{
                "session": {
                  "id": "content-session", "updatedAt": 1700000000123, "activeAt": null,
                  "activeTaskCount": 2, "futureScheduledMessageCount": 1,
                  "nextTaskRunAt": 1700000000124, "futureSessionField": "extra"
                },
                "match": {
                  "messageId": "message-1", "role": "assistant", "seq": 4294967297,
                  "createdAt": 1700000000122, "snippet": "context needle", "truncated": true,
                  "futureMatchField": true
                },
                "futureResultField": []
              }],
              "hasPotentiallyIncompleteResults": true,
              "futureResponseField": {}
            }
            """.trimIndent(),
        )

        val result = response.results.single()
        assertEquals("content-session", result.session.id)
        assertEquals(1_700_000_000_123L, result.session.updatedAt)
        assertEquals(0L, result.session.activeAt)
        assertEquals(2, result.session.activeTaskCount)
        assertEquals(1, result.session.futureScheduledMessageCount)
        assertEquals(1_700_000_000_124L, result.session.nextTaskRunAt)
        assertEquals(
            SessionContentMatch("message-1", "assistant", 4_294_967_297L, 1_700_000_000_122L, "context needle", true),
            result.match,
        )
        assertTrue(response.hasPotentiallyIncompleteResults)
    }

    @Test
    fun `single session matches preserve response order and total without a cursor`() {
        val response = HapiJson.decodeFromString<SessionContentMatchesResponse>(
            """
            {
              "matches": [
                {"messageId":"message-new","role":"assistant","seq":8,"createdAt":456,"snippet":"new needle","truncated":false},
                {"messageId":"message-old","role":"user","seq":3,"createdAt":123,"snippet":"old needle","truncated":false}
              ],
              "total": 2,
              "hasPotentiallyIncompleteResults": false
            }
            """.trimIndent(),
        )

        assertEquals(
            SessionContentMatchesResponse(
                matches = listOf(
                    SessionContentMatch("message-new", "assistant", 8L, 456L, "new needle", false),
                    SessionContentMatch("message-old", "user", 3L, 123L, "old needle", false),
                ),
                total = 2,
                hasPotentiallyIncompleteResults = false,
            ),
            response,
        )
    }

    @Test
    fun `empty searches return envelopes rather than null`() {
        assertEquals(
            SessionContentSearchResponse(emptyList(), false),
            HapiJson.decodeFromString<SessionContentSearchResponse>("""{"results":[],"hasPotentiallyIncompleteResults":false}"""),
        )
        assertEquals(
            SessionContentMatchesResponse(emptyList(), 0, false),
            HapiJson.decodeFromString<SessionContentMatchesResponse>(
                """{"matches":[],"total":0,"hasPotentiallyIncompleteResults":false}""",
            ),
        )
    }

    @Test
    fun `scoped POST request encodes query limit and ordered session ids`() {
        val request = SessionContentSearchRequest(query = "你好", limit = 7, sessionIds = listOf("s2", "会话"))
        assertEquals(
            HapiJson.parseToJsonElement("""{"query":"你好","limit":7,"sessionIds":["s2","会话"]}"""),
            HapiJson.parseToJsonElement(HapiJson.encodeToString(request)),
        )
    }
}
