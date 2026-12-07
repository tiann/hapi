package app.hapi.protocol.chat

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Test
import kotlin.test.assertEquals

class ChildHistoryTimingTest {
    @Test
    fun preservesUnknownFinish() {
        for (finishFirst in listOf(false, true)) {
            fun event(id: String, history: Boolean) = NormalizedMessage.Event(
                id = id, localId = null, createdAt = 86_400_000,
                event = AgentEvent.of(buildJsonObject {
                    put("type", "agent-run-update"); put("agentId", "child"); put("cardId", "codex-agent:child")
                    put("agentTurnId", "a"); put("status", "completed"); put("startedAt", 1_000)
                    if (history) put("completedAt", JsonNull)
                })
            )
            val messages = mutableListOf(event("snapshot", true), event("queued-finish", false))
            if (finishFirst) messages.reverse()
            val card = reduceChatBlocks(messages, null).blocks.filterIsInstance<ToolCallBlock>().single()
            assertEquals(ToolState.COMPLETED, card.tool.state)
            assertEquals(1_000.0, card.tool.startedAt)
            assertEquals(null, card.tool.completedAt)
        }
    }

    @Test
    fun preservesUnknownActiveStart() {
        for (startFirst in listOf(false, true)) for (nativeStart in listOf(false, true)) {
            fun event(id: String) = NormalizedMessage.Event(
                id = id, localId = null, createdAt = 86_400_000,
                event = AgentEvent.of(buildJsonObject {
                    put("type", "agent-run-update"); put("agentId", "child"); put("cardId", "codex-agent:child")
                    put("agentTurnId", "a"); put("status", if (id == "native-finish") "completed" else "running")
                    if (id == "snapshot") put("startedAt", JsonNull)
                    if (id == "queued-start" && nativeStart) put("startedAt", 1_000)
                    if (id == "native-finish") { put("startedAt", 1_000); put("completedAt", 2_000) }
                })
            )
            val messages = mutableListOf(event("snapshot"), event("queued-start"))
            if (startFirst) messages.reverse()
            var card = reduceChatBlocks(messages, null).blocks.filterIsInstance<ToolCallBlock>().single()
            assertEquals(ToolState.RUNNING, card.tool.state)
            assertEquals(if (nativeStart) 1_000.0 else null, card.tool.startedAt)
            messages += event("native-finish")
            card = reduceChatBlocks(messages, null).blocks.filterIsInstance<ToolCallBlock>().single()
            assertEquals(ToolState.COMPLETED, card.tool.state)
            assertEquals(1_000.0, card.tool.startedAt)
            assertEquals(2_000.0, card.tool.completedAt)
        }
    }

    @Test
    fun ignoresQueuedParentStatus() {
        for (status in listOf("running", "completed", "failed")) for (type in listOf("agent-run-start", "agent-run-update")) {
            fun event(id: String) = NormalizedMessage.Event(
                id = id, localId = null, createdAt = 86_400_000,
                event = AgentEvent.of(buildJsonObject {
                    put("type", if (id == "child-history") "agent-run-update" else type); put("agentId", "grandchild")
                    put("cardId", if (id == "child-history") "codex-agent:grandchild" else "spawn-card")
                    if (id == "child-history") {
                        put("agentTurnId", "a"); put("status", status); put("startedAt", JsonNull); put("completedAt", JsonNull)
                    } else {
                        put("status", if (status == "running") "completed" else "running")
                        put("summary", "Original task")
                    }
                })
            )
            val card = reduceChatBlocks(listOf(event("child-history"), event("parent-history")), null)
                .blocks.filterIsInstance<ToolCallBlock>().single()
            assertEquals(if (status == "failed") ToolState.ERROR else status, card.tool.state)
        }
    }

    @Test
    fun retainsRecoveryAcrossQueuedUpdates() {
        for (status in listOf("completed", "failed")) {
            fun event(id: String, value: String, snapshot: Boolean = false) = NormalizedMessage.Event(
                id = id, localId = null, createdAt = 86_400_000,
                event = AgentEvent.of(buildJsonObject {
                    put("type", "agent-run-update"); put("agentId", "child"); put("cardId", "codex-agent:child")
                    put("agentTurnId", "a"); put("status", value)
                    if (snapshot) { put("startedAt", JsonNull); put("completedAt", 2_000) }
                    if (id == "queued-start") { put("startedAt", 1_000); put("completedAt", JsonNull) }
                })
            )
            val messages = mutableListOf(event("snapshot", status, snapshot = true))
            for (next in listOf(event("queued-start", "running"), event("queued-finish", status))) {
                messages += next
                val card = reduceChatBlocks(messages, null).blocks.filterIsInstance<ToolCallBlock>().single()
                assertEquals(if (status == "failed") ToolState.ERROR else ToolState.COMPLETED, card.tool.state)
                assertEquals(1_000.0, card.tool.startedAt)
                assertEquals(2_000.0, card.tool.completedAt)
            }
        }
    }

    @Test
    fun preservesKnownFinish() {
        for ((knownFinish, sameTurn) in listOf(false to true, true to true, true to false)) {
            fun event(id: String, at: Long, type: String, history: Boolean = false) = NormalizedMessage.Event(
                id = id, localId = null, createdAt = at,
                event = AgentEvent.of(buildJsonObject {
                    put("type", type)
                    put("agentId", "child")
                    put("cardId", "codex-agent:child")
                    put("status", if (history && !sameTurn) "failed" else "completed")
                    put("agentTurnId", if (history && !sameTurn) "turn-b" else "turn-a")
                    if (!history) put("startedAt", 1_000)
                    if (!history && type == "agent-run-update") put("completedAt", 2_000)
                    if (history) put("completedAt", JsonNull)
                    if (type == "agent-run-trace") put("message", buildJsonObject {
                        put("type", "message")
                        put("message", "Done")
                    })
                })
            )
            val messages = mutableListOf(event("trace", 1_000, "agent-run-trace"))
            if (knownFinish) messages += event("live", 2_000, "agent-run-update")
            messages += event("history", 86_401_000, "agent-run-update", history = true)
            val card = reduceChatBlocks(messages, null).blocks.filterIsInstance<ToolCallBlock>().single()
            assertEquals(if (sameTurn) ToolState.COMPLETED else ToolState.ERROR, card.tool.state)
            assertEquals(if (knownFinish && sameTurn) 2_000.0 else null, card.tool.completedAt)
        }
    }

    @Test
    fun recoversLatestTurn() {
        for (status in listOf("running", "completed", "failed")) for (knownStart in listOf(false, true)) {
            fun event(id: String, fields: kotlinx.serialization.json.JsonObject) = NormalizedMessage.Event(
                id = id, localId = null, createdAt = 86_400_000,
                event = AgentEvent.of(kotlinx.serialization.json.JsonObject(buildJsonObject {
                    put("agentId", "child")
                    put("cardId", "codex-agent:child")
                } + fields))
            )
            val trace = buildJsonObject {
                put("type", "agent-run-trace")
                put("message", buildJsonObject { put("type", "message"); put("message", "New output") })
            }
            val messages = listOf(
                event("old", buildJsonObject {
                    put("type", "agent-run-update"); put("agentTurnId", "a"); put("status", "completed")
                    put("startedAt", 1_000); put("completedAt", 2_000)
                }),
                event("trace", trace),
                event("recovery", buildJsonObject {
                    put("type", "agent-run-update"); put("agentTurnId", "b"); put("status", status)
                    if (knownStart) put("startedAt", 10_000) else put("startedAt", JsonNull)
                    if (status == "running") put("completedAt", JsonNull) else put("completedAt", 11_000)
                }),
                event("parent", buildJsonObject {
                    put("type", "agent-run-update"); put("cardId", "spawn-card"); put("status", status)
                    put("turn_id", "parent"); put("startedAt", 1); put("completedAt", 86_500_000)
                }),
                event("late-trace", trace)
            )
            val card = reduceChatBlocks(messages, null).blocks.filterIsInstance<ToolCallBlock>().single()
            assertEquals(if (status == "failed") ToolState.ERROR else status, card.tool.state)
            assertEquals(if (knownStart) 10_000.0 else null, card.tool.startedAt)
            assertEquals(if (status == "running") null else 11_000.0, card.tool.completedAt)
        }
    }
}
