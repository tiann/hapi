package app.hapi.protocol.chat

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Test
import kotlin.test.assertEquals

class ChildHistoryTimingTest {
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
}
