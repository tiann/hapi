package app.hapi.protocol.wire

import app.hapi.protocol.chat.getPermissions
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlin.test.assertFalse
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * Full-payload decoding for [Session], [SessionSummary] and [MessagesResponse]
 * — the "full session" branch of `session-updated` and the REST list/detail/
 * messages responses. Exercises the [HapiJson] leniency rules the models rely
 * on (unknown keys ignored, `nullish` coercion, absent nullables).
 */
class SessionDecodingTest {

    @Test
    fun `permission options keep their order and drop unknown kinds`() {
        val state = HapiJson.decodeFromString(
            AgentState.serializer(),
            """
            {"requests": {"r": {"tool": "Bash", "arguments": {}, "options": [
              {"id": "rule", "kind": "allow", "label": "English", "action": "newer", "scope": "permanent"},
              {"id": "future", "kind": "later", "label": "Unknown kind"},
              {"id": "no", "kind": "deny", "label": "No"}
            ]}}}
            """.trimIndent(),
        )
        assertEquals(listOf("rule", "no"), getPermissions(state)["r"]?.permission?.options?.map { it.id })
    }

    @Test
    fun `decodes a realistic full session with lenient metadata`() {
        val session = HapiJson.decodeFromString(
            Session.serializer(),
            """
            {
              "id": "sess-1",
              "namespace": "default",
              "seq": 12,
              "createdAt": 1755000000000,
              "updatedAt": 1755000005000,
              "active": true,
              "activeAt": null,
              "metadata": {
                "path": "/data/github/hapi",
                "host": "devbox",
                "name": "protocol port",
                "flavor": "claude",
                "startingMode": "remote",
                "summary": {"text": "Porting wire models", "updatedAt": 1755000004000},
                "worktree": {"basePath": "/data/github/hapi", "branch": "native-apps", "name": "na"},
                "capabilities": {"terminal": true, "conversationHistory": {"forkCurrent": true}},
                "slashCommands": ["compact", "clear"],
                "claudeSessionId": "unmodeled-field-must-be-ignored",
                "homeDir": "/home/dev",
                "hostPid": 4242
              },
              "metadataVersion": 3,
              "agentState": {
                "controlledByUser": null,
                "requests": {
                  "req-1": {"tool": "Bash", "arguments": {"command": "ls"}, "createdAt": 1755000004500}
                },
                "completedRequests": {
                  "req-0": {"tool": "Edit", "arguments": {}, "status": "approved",
                            "decision": "approved_for_session", "allowTools": ["Edit"],
                            "completedAt": 1755000003000}
                }
              },
              "agentStateVersion": 7,
              "thinking": true,
              "thinkingAt": 1755000004900,
              "activeTurnStartedAt": null,
              "todos": [{"content": "wire models", "status": "completed"},
                        {"content": "patch port", "status": "in_progress", "priority": "high", "id": "t2"}],
              "todosUpdatedAt": 1755000002000,
              "teamState": {"teamName": "crew", "members": []},
              "teamStateUpdatedAt": 5,
              "model": "claude-opus-4-1",
              "permissionMode": "acceptEdits",
              "pinned": true,
              "unknownFutureField": {"nested": true}
            }
            """
        )
        assertEquals("sess-1", session.id)
        assertEquals(12L, session.seq)
        // zod: activeAt nullish → ?? 0 (coerceInputValues handles the null).
        assertEquals(0L, session.activeAt)
        assertEquals(true, session.pinned)
        assertNull(session.globalPinned)

        val metadata = assertNotNull(session.metadata)
        assertEquals("/data/github/hapi", metadata.path)
        assertEquals("claude", metadata.flavor)
        assertEquals("remote", metadata.startingMode)
        assertEquals("Porting wire models", metadata.summary?.text)
        assertEquals("native-apps", metadata.worktree?.branch)
        assertEquals(true, metadata.capabilities?.terminal)
        assertEquals(true, metadata.capabilities?.conversationHistory?.forkCurrent)
        assertEquals(listOf("compact", "clear"), metadata.slashCommands)

        val agentState = assertNotNull(session.agentState)
        assertNull(agentState.controlledByUser)
        assertEquals("Bash", agentState.requests?.get("req-1")?.tool)
        val completed = assertNotNull(agentState.completedRequests?.get("req-0"))
        assertEquals("approved", completed.status)
        assertEquals("approved_for_session", completed.decision)
        assertEquals(listOf("Edit"), completed.allowTools)
        assertNull(completed.answers)

        assertEquals(2, session.todos?.size)
        assertEquals("medium", session.todos?.get(0)?.priority) // zod default
        assertEquals("", session.todos?.get(0)?.id)             // zod default
        assertEquals("high", session.todos?.get(1)?.priority)
        assertEquals("crew", session.teamState.objOrNull?.get("teamName").stringOrNull)
        assertEquals(1_755_000_002_000L, session.todosUpdatedAt)
        assertNull(session.activeTurnStartedAt)
        assertNull(session.serviceTier)  // zod .default(null)
        assertNull(session.effort)
        assertEquals("acceptEdits", session.permissionMode)
    }

    @Test
    fun `session decode fails without required fields - full-vs-patch discrimination`() {
        // A SessionPatch payload must NOT decode as a full Session (mirror of
        // SessionSchema.safeParse failing in the web reference).
        val patchLike = """{"active":true,"activeAt":123}"""
        val result = runCatching {
            HapiJson.decodeFromString(Session.serializer(), patchLike)
        }
        assertTrue(result.isFailure)
    }

    @Test
    fun `decodes conversation history points and divergence flags`() {
        val session = HapiJson.decodeFromString(
            Session.serializer(),
            """
            {
              "id": "sess-2",
              "namespace": "default",
              "seq": 3,
              "createdAt": 1,
              "updatedAt": 2,
              "active": false,
              "metadata": {
                "path": "/data/github/hapi",
                "host": "devbox",
                "capabilities": {"conversationHistory": {"forkCurrent": false, "forkAtMessage": true, "rewindToMessage": true}},
                "conversationHistoryPoints": {"msg-local-1": true, "msg-local-2": true},
                "conversationHistoryDiverged": true
              },
              "metadataVersion": 1,
              "agentStateVersion": 1,
              "thinking": false,
              "thinkingAt": 5
            }
            """
        )
        val metadata = assertNotNull(session.metadata)
        val history = assertNotNull(metadata.capabilities?.conversationHistory)
        // Nullable booleans — gate with `== true` (batch-16 merge lesson).
        assertEquals(false, history.forkCurrent)
        assertEquals(true, history.forkAtMessage)
        assertEquals(true, history.rewindToMessage)
        assertEquals(mapOf("msg-local-1" to true, "msg-local-2" to true), metadata.conversationHistoryPoints)
        assertEquals(true, metadata.conversationHistoryDiverged)
    }

    /**
     * `metadata.claudeRewind` — the CLI's durable re-arm record for a Claude
     * native rewind. The client branches on presence only (web
     * `isConversationHistoryBlocked`: `Boolean(metadata.claudeRewind)`), so the
     * value is kept as an opaque element; it must be absent (not an error, not
     * a stale value) once the rewind has settled and the CLI clears it.
     */
    @Test
    fun `decodes a pending Claude rewind intent and leaves it absent once settled`() {
        val pending = HapiJson.decodeFromString(
            Session.serializer(),
            """
            {
              "id": "sess-3",
              "namespace": "default",
              "seq": 7,
              "createdAt": 1,
              "updatedAt": 2,
              "active": true,
              "metadata": {
                "path": "/data/github/hapi",
                "host": "devbox",
                "claudeRewind": {
                  "targetLocalId": "msg-local-1",
                  "truncateFromLocalId": "msg-local-2",
                  "keepBoundary": "msg-local-1",
                  "droppedPrompts": ["prompt 2", "prompt 3"],
                  "hubCutApplied": true,
                  "discardedThroughSeq": 6
                }
              },
              "metadataVersion": 4,
              "agentStateVersion": 1,
              "thinking": false,
              "thinkingAt": 5
            }
            """
        )
        val intent = assertNotNull(assertNotNull(pending.metadata).claudeRewind, "a pending intent must decode")
        assertTrue(intent is JsonObject, "the intent is an object; presence is what gates")
        val fields = intent.jsonObject
        assertEquals("msg-local-2", fields["truncateFromLocalId"]?.jsonPrimitive?.content)
        assertEquals(true, fields["hubCutApplied"]?.jsonPrimitive?.booleanOrNull)

        val settled = HapiJson.decodeFromString(
            Session.serializer(),
            """
            {
              "id": "sess-3",
              "namespace": "default",
              "seq": 9,
              "createdAt": 1,
              "updatedAt": 2,
              "active": true,
              "metadata": {"path": "/data/github/hapi", "host": "devbox"},
              "metadataVersion": 6,
              "agentStateVersion": 1,
              "thinking": false,
              "thinkingAt": 5
            }
            """
        )
        assertNull(assertNotNull(settled.metadata).claudeRewind)
    }

    @Test
    fun `decodes a sessions list response`() {
        val response = HapiJson.decodeFromString(
            SessionsResponse.serializer(),
            """
            {"sessions": [{
                "id": "sess-1",
                "active": true,
                "thinking": false,
                "activeAt": 1755000000000,
                "updatedAt": 1755000005000,
                "pinned": false,
                "globalPinned": false,
                "metadata": {
                  "name": "protocol port",
                  "path": "/data/github/hapi",
                  "machineId": "mach-1",
                  "summary": {"text": "Porting wire models"},
                  "flavor": "claude",
                  "agentSessionId": "abc-123",
                  "lifecycleState": "running"
                },
                "metadataVersion": 3,
                "agentStateVersion": 7,
                "todosUpdatedAt": 1755000002000,
                "todoProgress": {"completed": 1, "total": 2},
                "pendingRequestsCount": 6,
                "pendingRequestKinds": ["permission", "input"],
                "pendingRequests": [{"id": "req-1", "kind": "permission", "tool": "Bash", "since": 1755000004500}],
                "backgroundTaskCount": 0,
                "futureScheduledMessageCount": 1,
                "nextScheduledAt": 1755000009000,
                "model": "claude-opus-4-1",
                "modelReasoningEffort": null,
                "effort": null
            }]}
            """
        )
        val summary = response.sessions.single()
        assertEquals("sess-1", summary.id)
        assertEquals(6, summary.pendingRequestsCount)
        assertEquals(listOf("permission", "input"), summary.pendingRequestKinds)
        assertEquals(
            PendingRequest(id = "req-1", kind = "permission", tool = "Bash", since = 1_755_000_004_500L),
            summary.pendingRequests.single()
        )
        assertEquals(TodoProgress(completed = 1, total = 2), summary.todoProgress)
        assertEquals("Porting wire models", summary.metadata?.summary?.text)
        assertEquals("abc-123", summary.metadata?.agentSessionId)
        assertEquals(1_755_000_009_000L, summary.nextScheduledAt)
        assertNull(summary.modelReasoningEffort)
    }

    @Test
    fun `hasConversationContent decodes present flags and defaults to false when absent or null`() {
        // The mention eligibility gate reads the flag as `== true` — an old
        // hub omitting the field (or sending JSON null, coerced by
        // [HapiJson]) decodes to the `false` default (not mentionable),
        // while a present flag rides through verbatim.
        val present = HapiJson.decodeFromString(
            SessionSummary.serializer(),
            """{"id":"s-1","active":false,"hasConversationContent":true}""",
        )
        assertTrue(present.hasConversationContent == true)

        val absent = HapiJson.decodeFromString(
            SessionSummary.serializer(),
            """{"id":"s-1","active":false}""",
        )
        assertFalse(absent.hasConversationContent)

        val nullFlag = HapiJson.decodeFromString(
            SessionSummary.serializer(),
            """{"id":"s-1","active":false,"hasConversationContent":null}""",
        )
        assertFalse(nullFlag.hasConversationContent)

        val falseFlag = HapiJson.decodeFromString(
            SessionSummary.serializer(),
            """{"id":"s-1","active":false,"hasConversationContent":false}""",
        )
        assertTrue(falseFlag.hasConversationContent == false)
    }

    @Test
    fun `decodes a messages page envelope`() {
        val response = HapiJson.decodeFromString(
            MessagesResponse.serializer(),
            """
            {
              "messages": [
                {"id": "m-1", "seq": 1, "localId": null, "createdAt": 1000, "invokedAt": 1200,
                 "content": {"role": "user", "content": {"type": "text", "text": "hello"}}},
                {"id": "local-9", "seq": null, "localId": "local-9", "createdAt": 2000, "invokedAt": null,
                 "content": {"role": "user", "content": {"type": "text", "text": "queued"}}}
              ],
              "page": {
                "direction": "latest",
                "limit": 200,
                "epoch": 3,
                "reset": false,
                "nextBeforeSeq": 1,
                "nextBeforeAt": 1200,
                "nextAfterSeq": null,
                "nextAfterAt": null,
                "snapshotHeadSeq": 2,
                "snapshotHeadAt": 2000,
                "hasMore": true
              }
            }
            """
        )
        assertEquals(2, response.messages.size)
        assertEquals(1_200L, response.messages[0].positionAt)
        // Queued row: explicit null invokedAt, position falls back to createdAt.
        assertEquals(OptionalField.Present<Long?>(null), response.messages[1].invokedAt)
        assertEquals(2_000L, response.messages[1].positionAt)
        assertNull(response.messages[1].seq)

        assertEquals("latest", response.page.direction)
        assertEquals(3L, response.page.epoch)
        assertEquals(1L, response.page.nextBeforeSeq)
        assertNull(response.page.nextAfterSeq)
        assertTrue(response.page.hasMore)
    }

    @Test
    fun `decodes hub-owned translateInput, absent means off`() {
        val on = HapiJson.decodeFromString(
            SessionMetadata.serializer(),
            """{"path":"/repo","host":"devbox","translateInput":true}""",
        )
        assertEquals(true, on.translateInput)
        val absent = HapiJson.decodeFromString(SessionMetadata.serializer(), """{"path":"/repo","host":"devbox"}""")
        assertNull(absent.translateInput)
    }

    @Test
    fun `features inputTranslation is optional and defaults to unavailable`() {
        val available = HapiJson.decodeFromString(
            FeaturesResponse.serializer(),
            """
            {
              "githubPrAwareness": {"enabled": true, "source": "default"},
              "prChipDisplay": {"mode": "compact"},
              "inputTranslation": {"available": true}
            }
            """,
        )
        assertTrue(available.inputTranslationAvailable)
        val older = HapiJson.decodeFromString(
            FeaturesResponse.serializer(),
            """{"githubPrAwareness": {"enabled": false, "source": "default"}}""",
        )
        assertFalse(older.inputTranslationAvailable)
    }

    @Test
    fun `translate toggle request encodes only the flag`() {
        assertEquals(
            """{"translateInput":false}""",
            HapiJson.encodeToString(SetSessionTranslateInputRequest.serializer(), SetSessionTranslateInputRequest(false)),
        )
    }

    // --------------------------- slice C: cursor migration + chat store --

    @Test
    fun `decodes cursorMigrationState from session metadata`() {
        val session = HapiJson.decodeFromString(
            Session.serializer(),
            """
            {
              "id": "sess-cu", "namespace": "default", "seq": 1,
              "createdAt": 1755000000000, "updatedAt": 1755000005000,
              "active": false,
              "metadata": {
                "path": "/w", "host": "devbox", "flavor": "cursor",
                "cursorSessionId": "cu-1",
                "cursorMigrationState": "in_progress"
              },
              "metadataVersion": 4, "agentStateVersion": 1,
              "thinking": false, "thinkingAt": 0
            }
            """
        )
        assertEquals("in_progress", session.metadata?.cursorMigrationState)
    }

    @Test
    fun `cursorMigrationState is null when absent — older hubs stay decodable`() {
        val session = HapiJson.decodeFromString(
            Session.serializer(),
            """
            {
              "id": "sess-cu", "namespace": "default", "seq": 1,
              "createdAt": 1755000000000, "updatedAt": 1755000005000,
              "active": false,
              "metadata": {"path": "/w", "host": "devbox", "flavor": "cursor"},
              "metadataVersion": 4, "agentStateVersion": 1,
              "thinking": false, "thinkingAt": 0
            }
            """
        )
        assertNull(session.metadata?.cursorMigrationState)
    }

    @Test
    fun `decodes cursor chat-store probe responses`() {
        val present = HapiJson.decodeFromString(
            CursorChatStoreStatus.serializer(),
            """{"onDisk": true, "store": "legacy"}""",
        )
        assertTrue(present.onDisk)
        assertEquals("legacy", present.store)

        val gone = HapiJson.decodeFromString(
            CursorChatStoreStatus.serializer(),
            """{"onDisk": false, "store": null}""",
        )
        assertFalse(gone.onDisk)
        assertNull(gone.store)

        // `store` is optional — a hub that only answers the boolean must decode.
        val minimal = HapiJson.decodeFromString(
            CursorChatStoreStatus.serializer(),
            """{"onDisk": true}""",
        )
        assertTrue(minimal.onDisk)
        assertNull(minimal.store)
    }
}
