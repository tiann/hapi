package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive

class LocalSessionImportApiTest {

    @Test
    fun `flavor lookup maps the four generic import agents and ignores others`() {
        assertEquals(LocalImportFlavor.Claude, LocalImportFlavor.of("claude"))
        assertEquals(LocalImportFlavor.Cursor, LocalImportFlavor.of("cursor"))
        assertEquals(LocalImportFlavor.Opencode, LocalImportFlavor.of("opencode"))
        assertEquals(LocalImportFlavor.Dsh, LocalImportFlavor.of("dsh"))
        assertNull(LocalImportFlavor.of("codex"))
        assertNull(LocalImportFlavor.of("pi"))
        assertNull(LocalImportFlavor.of(null))
    }

    @Test
    fun `decodes list response with optional fields and flavor extras ignored`() {
        val decoded = HapiJson.decodeFromString(
            LocalSessionsResponse.serializer(),
            """
            {
              "success": true,
              "machineId": "m1",
              "sessions": [
                {
                  "id": "c-1",
                  "title": "Refactor auth",
                  "lastUserMessage": "split jwt",
                  "cwd": "/repo",
                  "file": "/tmp/c-1.jsonl",
                  "modifiedAt": 1700000000000,
                  "model": "sonnet",
                  "messageCount": 14,
                  "hapiSessionId": "h-1",
                  "importState": "complete",
                  "sourceFormat": "acp",
                  "sizeBytes": 4096
                },
                {
                  "id": "c-2",
                  "title": "Minimal",
                  "file": "/tmp/c-2.jsonl",
                  "modifiedAt": 1700000001000
                }
              ]
            }
            """.trimIndent(),
        )
        assertTrue(decoded.success)
        assertEquals("m1", decoded.machineId)
        assertEquals(2, decoded.sessions.size)
        val first = decoded.sessions[0]
        assertEquals("c-1", first.id)
        assertEquals("sonnet", first.model)
        assertEquals(14L, first.messageCount)
        assertEquals("h-1", first.hapiSessionId)
        assertEquals("complete", first.importState)
        val second = decoded.sessions[1]
        assertNull(second.lastUserMessage)
        assertNull(second.cwd)
        assertNull(second.messageCount)
        assertNull(second.hapiSessionId)
    }

    @Test
    fun `decodes import result across all flavor-specific id keys`() {
        val decoded = HapiJson.decodeFromString(
            LocalImportResponse.serializer(),
            """
            {
              "success": false,
              "machineId": "m1",
              "results": [
                {"claudeSessionId": "cl-1", "hapiSessionId": "h-cl", "action": "created", "appended": 5},
                {"cursorSessionId": "cu-1", "hapiSessionId": "h-cu", "action": "created"},
                {"opencodeSessionId": "oc-1", "sessionId": "oc-1", "error": {"code": "transcript_diverged", "message": "branch"}},
                {"dshSessionId": "ds-1", "error": {"code": "transcript_too_large", "message": "25 MB"}}
              ]
            }
            """.trimIndent(),
        )
        assertFalse(decoded.success)
        assertEquals(listOf("cl-1", "cu-1", "oc-1", "ds-1"), decoded.results.map { it.nativeSessionId() })
        assertEquals("h-cu", decoded.results[1].hapiSessionId)
        assertEquals("transcript_diverged", decoded.results[2].error?.code)
        assertEquals("25 MB", decoded.results[3].error?.message)
    }

    @Test
    fun `request json preserves explicit nulls when clearing launch config and omits absent keys`() {
        val bulk = LocalImportRequest(sessionIds = listOf("a", "b"), cwd = "/repo", machineId = "m1").toJsonObject()
        assertEquals(listOf("a", "b"), bulk["sessionIds"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertFalse("model" in bulk)
        assertFalse("effort" in bulk)
        assertFalse("modelReasoningEffort" in bulk)
        assertFalse("permissionMode" in bulk)

        val claudeReset = LocalImportRequest(
            sessionIds = listOf("a"),
            cwd = "/repo",
            machineId = "m1",
            includeModel = true,
            model = null,
            includeEffort = true,
            effort = null,
            includePermissionMode = true,
            permissionMode = "bypassPermissions",
        ).toJsonObject()
        assertEquals(JsonNull, claudeReset["model"])
        assertEquals(JsonNull, claudeReset["effort"])
        assertFalse("modelReasoningEffort" in claudeReset)
        assertEquals("bypassPermissions", claudeReset["permissionMode"]!!.jsonPrimitive.content)

        val dshNoEffort = LocalImportRequest(
            sessionIds = listOf("d1"),
            cwd = "/repo",
            machineId = "m1",
            includeModel = true,
            model = "deepseek-reasoner",
            includeModelReasoningEffort = false,
            includePermissionMode = true,
            permissionMode = "yolo",
        ).toJsonObject()
        assertEquals("deepseek-reasoner", dshNoEffort["model"]!!.jsonPrimitive.content)
        assertFalse("modelReasoningEffort" in dshNoEffort)
        assertEquals("yolo", dshNoEffort["permissionMode"]!!.jsonPrimitive.content)
    }
}
