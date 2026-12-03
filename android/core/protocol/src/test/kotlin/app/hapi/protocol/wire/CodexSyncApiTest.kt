package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Regression for the codex import listing (`GET /api/codex/sessions`):
 * the runner reports `statSync(rollout).mtimeMs` verbatim and the hub
 * forwards it unchanged, so `modifiedAt` carries fractional milliseconds on
 * real data. A plain `Long` decode threw on the first such session and took
 * the whole listing down, so nothing could be selected or imported.
 */
class CodexSyncApiTest {
    @Test
    fun `listing decodes fractional modifiedAt`() {
        val response = HapiJson.decodeFromString(
            CodexLocalSessionsResponse.serializer(),
            """
            {"success":true,"sessions":[
                {"id":"frac","title":"Fractional","file":"/f.json","modifiedAt":1786932205158.1177},
                {"id":"half","title":"Half","file":"/h.json","modifiedAt":1700000000000.5},
                {"id":"int","title":"Integral","file":"/i.json","modifiedAt":1700000000000}
            ]}
            """.trimIndent(),
        )
        assertEquals(3, response.sessions.size)
        assertEquals(1786932205158L, response.sessions[0].modifiedAt)
        assertEquals(1700000000000L, response.sessions[1].modifiedAt)
        assertEquals(1700000000000L, response.sessions[2].modifiedAt)
    }

    @Test
    fun `one fractional session no longer fails the whole listing`() {
        // Before the fix the fractional row threw and the caller saw an error
        // instead of the three importable sessions around it.
        val response = HapiJson.decodeFromString(
            CodexLocalSessionsResponse.serializer(),
            """
            {"success":true,"sessions":[
                {"id":"a","title":"A","file":"/a.json","modifiedAt":1},
                {"id":"b","title":"B","file":"/b.json","modifiedAt":2.0001},
                {"id":"c","title":"C","file":"/c.json","modifiedAt":3}
            ]}
            """.trimIndent(),
        )
        assertEquals(listOf("a", "b", "c"), response.sessions.map { it.id })
    }

    @Test
    fun `sync request encodes present null as an explicit json null`() {
        // Web import-at-create sends `model: resolvedModel ?? null`. The hub's
        // parseSyncSessionRequest uses hasOwnProperty and only resets an
        // existing override when the key is present with a null value.
        val json = CodexDesktopSyncRequest(
            sessionIds = listOf("t"),
            model = OptionalField.Present(null),
            modelReasoningEffort = OptionalField.Present(null),
        ).toJson()
        assertTrue("model" in json)
        assertTrue(json["model"] is kotlinx.serialization.json.JsonNull)
        assertTrue("modelReasoningEffort" in json)
        assertTrue(json["modelReasoningEffort"] is kotlinx.serialization.json.JsonNull)
    }

    @Test
    fun `sync request omits absent optional fields`() {
        val json = CodexDesktopSyncRequest(
            sessionIds = listOf("t"),
            model = OptionalField.Absent,
            modelReasoningEffort = OptionalField.Absent,
        ).toJson()
        assertTrue("model" !in json)
        assertTrue("modelReasoningEffort" !in json)
        assertEquals(setOf("sessionIds"), json.keys)
    }

    @Test
    fun `sync request encodes present values and plain nullables`() {
        val json = CodexDesktopSyncRequest(
            sessionIds = listOf("t"),
            cwd = "/repo",
            machineId = null,
            model = OptionalField.Present("gpt-5.2-codex"),
            modelReasoningEffort = OptionalField.Present("high"),
            serviceTier = "fast",
            collaborationMode = "default",
            yolo = true,
        ).toJson()
        assertEquals(setOf("sessionIds", "cwd", "model", "modelReasoningEffort", "serviceTier", "collaborationMode", "yolo"), json.keys)
        assertEquals("gpt-5.2-codex", json["model"]!!.toString().trim('"'))
        assertEquals("high", json["modelReasoningEffort"]!!.toString().trim('"'))
        assertEquals("fast", json["serviceTier"]!!.toString().trim('"'))
        assertEquals("default", json["collaborationMode"]!!.toString().trim('"'))
        assertEquals("true", json["yolo"]!!.toString())
    }
}
