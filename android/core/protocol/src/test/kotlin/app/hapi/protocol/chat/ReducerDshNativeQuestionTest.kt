package app.hapi.protocol.chat

import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.AgentStateCompletedRequest
import app.hapi.protocol.wire.AgentStateRequest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Native DSH question cards (web commit "Keep DSH question cards aligned
 * with the native call and answer", iOS `isDshNativeQuestion` twin): the
 * pending request's `arguments` carry `hapiDshQuestionVersion: 1`, never the
 * raw tool_use input, so the reducer must correlate the two by tool call id
 * and keep the pending card answerable even when its tool_use predates the
 * message window.
 */
class ReducerDshNativeQuestionTest {
    private fun user(id: String, createdAt: Long) =
        NormalizedMessage.User(id = id, localId = null, createdAt = createdAt, text = "hello")

    private fun agentToolUse(messageId: String, callId: String, input: JsonElement?, createdAt: Long) =
        NormalizedMessage.Agent(
            id = messageId, localId = null, createdAt = createdAt,
            content = listOf(
                NormalizedAgentContent.ToolUse(
                    id = callId, name = "mcp__hapi__ask_user_question", input = input,
                    description = null, uuid = "u-$messageId",
                )
            ),
        )

    private fun dshArguments() = buildJsonObject {
        put("hapiDshQuestionVersion", 1)
        put("questions", buildJsonArray {
            add(buildJsonObject {
                put("question", "Deploy to which environment?")
                put("multi_select", false)
                put("options", buildJsonArray {
                    add(buildJsonObject { put("label", " Blue ") })
                    add(buildJsonObject { put("label", "Production") })
                })
            })
        })
    }

    @Test
    fun `the marker is the number one only`() {
        fun marker(value: JsonElement?) =
            isDshNativeQuestion(buildJsonObject { put("hapiDshQuestionVersion", value ?: JsonNull) })

        assertTrue(marker(JsonPrimitive(1)))
        assertFalse(marker(JsonPrimitive("1")), "a JSON string is not the marker")
        assertFalse(marker(JsonPrimitive(2)))
        assertFalse(marker(JsonPrimitive(1.5)))
        assertFalse(marker(JsonNull), "explicit null is absent")
        assertFalse(isDshNativeQuestion(buildJsonObject { put("other", 1) }))
        assertFalse(isDshNativeQuestion(null))
    }

    @Test
    fun `an old pending native question stays answerable while an old plain permission does not`() {
        val state = AgentState(
            requests = mapOf(
                "dsh-old" to AgentStateRequest(
                    tool = "ask_user_question",
                    arguments = dshArguments(),
                    createdAt = 500L,
                ),
                "plain-old" to AgentStateRequest(
                    tool = "Bash",
                    arguments = buildJsonObject { put("command", "ls") },
                    createdAt = 400L,
                ),
            ),
        )

        val reduced = reduceChatBlocks(listOf(user("u1", 1_000L)), state)
        val ids = reduced.blocks.filterIsInstance<ToolCallBlock>().map { it.id }

        assertTrue("dsh-old" in ids, "the native question has no deadline and stays visible")
        val dshBlock = reduced.blocks.filterIsInstance<ToolCallBlock>().single { it.id == "dsh-old" }
        assertEquals("pending", dshBlock.tool.permission?.status)
        assertEquals(dshArguments(), dshBlock.tool.input)
        assertFalse("plain-old" in ids, "a plain permission older than the window is history")
    }

    @Test
    fun `the correlated permission arguments replace the raw tool_use input`() {
        val rawInput = buildJsonObject {
            put("questions", buildJsonArray {
                add(buildJsonObject { put("question", "Deploy to which environment?") })
            })
        }
        val state = AgentState(
            requests = mapOf(
                "req-native" to AgentStateRequest(
                    tool = "ask_user_question",
                    arguments = dshArguments(),
                    toolCallId = "call-native",
                ),
            ),
        )

        val reduced = reduceChatBlocks(
            listOf(user("u1", 1_000L), agentToolUse("m1", "call-native", rawInput, 1_100L)),
            state,
        )
        val block = reduced.blocks.filterIsInstance<ToolCallBlock>().single { it.id == "call-native" }

        // The raw tool_use input carries no marker; the permission's
        // versioned arguments are what the answer card must parse.
        assertEquals(dshArguments(), block.tool.input)
        assertEquals("req-native", block.tool.permission?.id)
        assertEquals("pending", block.tool.permission?.status)
    }

    @Test
    fun `an uncorrelated tool_use keeps its own input and a plain request keeps the tool_use input`() {
        val rawInput = buildJsonObject { put("questions", buildJsonArray {}) }
        val state = AgentState(
            requests = mapOf(
                "req-plain" to AgentStateRequest(
                    tool = "ask_user_question",
                    arguments = buildJsonObject { put("questions", buildJsonArray {}) },
                    toolCallId = "call-plain",
                ),
            ),
        )

        val uncorrelated = reduceChatBlocks(
            listOf(user("u1", 1_000L), agentToolUse("m1", "call-lone", rawInput, 1_100L)),
            state,
        )
        assertEquals(rawInput, uncorrelated.blocks.filterIsInstance<ToolCallBlock>().single { it.id == "call-lone" }.tool.input)

        val plain = reduceChatBlocks(
            listOf(user("u1", 1_000L), agentToolUse("m1", "call-plain", rawInput, 1_100L)),
            state,
        )
        val block = plain.blocks.filterIsInstance<ToolCallBlock>().single { it.id == "call-plain" }
        assertEquals(rawInput, block.tool.input, "without the marker the tool call's own input stays")
        assertEquals("req-plain", block.tool.permission?.id)
    }

    @Test
    fun `a native question rendered under a sidechain is not synthesized twice`() {
        val task = NormalizedMessage.Agent(
            id = "m-task", localId = null, createdAt = 1_000L,
            content = listOf(
                NormalizedAgentContent.ToolUse(
                    id = "task-1", name = "Task", input = buildJsonObject { put("prompt", "research") },
                    description = null, uuid = "u-task",
                )
            ),
        )
        val nested = NormalizedMessage.Agent(
            id = "m-side", localId = null, createdAt = 1_100L, isSidechain = true, parentToolUseId = "task-1",
            content = listOf(
                NormalizedAgentContent.ToolUse(
                    id = "call-native", name = "mcp__hapi__ask_user_question", input = buildJsonObject {},
                    description = null, uuid = "u-side",
                )
            ),
        )
        val state = AgentState(
            requests = mapOf(
                "req-native" to AgentStateRequest(
                    tool = "ask_user_question",
                    arguments = dshArguments(),
                    toolCallId = "call-native",
                    createdAt = 900L,
                ),
            ),
        )

        val reduced = reduceChatBlocks(listOf(user("u1", 999L), task, nested), state)
        // The nested card renders as the Task's child; the rendered-tree walk
        // (not the root tool map alone — the child is registered in the
        // recursion's own map) must keep the pending synthesis quiet.
        val taskBlock = reduced.blocks.filterIsInstance<ToolCallBlock>().single { it.id == "task-1" }
        val nestedQuestion = taskBlock.children.filterIsInstance<ToolCallBlock>().single { it.id == "call-native" }
        assertEquals(dshArguments(), nestedQuestion.tool.input)
        assertEquals(
            0,
            reduced.blocks.count { it is ToolCallBlock && it.id == "call-native" },
            "no second, out-of-place card at the timeline root",
        )
    }

    @Test
    fun `a resolved native question is history and synthesizes nothing`() {
        val state = AgentState(
            completedRequests = mapOf(
                "dsh-done" to AgentStateCompletedRequest(
                    tool = "ask_user_question",
                    arguments = dshArguments(),
                    status = "approved",
                    createdAt = 500L,
                ),
            ),
        )

        val reduced = reduceChatBlocks(listOf(user("u1", 1_000L)), state)
        assertNull(reduced.blocks.filterIsInstance<ToolCallBlock>().firstOrNull { it.id == "dsh-done" })
    }
}
