package app.hapi.protocol.chat

import app.hapi.protocol.wire.AgentState
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Codex's `exec_command_end` tool result (web `normalizeAgent.ts`'s
 * `commandExecution` and `reducerTimeline.ts`'s use of it): the command and how
 * long it ran on the machine that ran it, which is the one duration a tool card
 * can trust — a delivery clock cannot tell it (`trackpad`/`hub` receive times).
 */
class ReducerCodexCommandTest {

    private fun toolUse(messageId: String, callId: String, name: String = "command_execution", at: Long) =
        NormalizedMessage.Agent(
            id = messageId, localId = null, createdAt = at,
            content = listOf(
                NormalizedAgentContent.ToolUse(
                    id = callId, name = name, input = buildJsonObject { put("command", "ls") },
                    description = null, uuid = "u-$messageId",
                )
            ),
        )

    private fun toolResult(messageId: String, callId: String, output: JsonElement?, at: Long, agentTimestamp: Long? = null) =
        NormalizedMessage.Agent(
            id = messageId, localId = null, createdAt = at, agentTimestamp = agentTimestamp,
            content = listOf(
                NormalizedAgentContent.ToolResult(
                    toolUseId = callId, content = output, isError = false, uuid = "u-$messageId",
                )
            ),
        )

    private fun execCommandEnd(
        durationMs: JsonElement? = JsonPrimitive(1_500),
        status: String = "completed",
        exitCode: JsonElement? = JsonPrimitive(0),
    ) = buildJsonObject {
        put("type", "exec_command_end")
        put("command", "ls -la")
        put("cwd", "/repo")
        put("command_actions", "list")
        durationMs?.let { put("duration_ms", it) }
        put("status", status)
        exitCode?.let { put("exit_code", it) }
    }

    private fun blocks(messages: List<NormalizedMessage>): List<ChatBlock> =
        reduceChatBlocks(messages, AgentState(), now = { 0L }).blocks

    @Test
    fun `a command execution record is the tool's own duration`() {
        val blocks = blocks(
            listOf(
                toolUse("m1", "call-1", at = 1_000),
                toolResult("m2", "call-1", execCommandEnd(), at = 9_000),
            ),
        )
        val tool = blocks.filterIsInstance<ToolCallBlock>().single().tool
        assertEquals(ToolState.COMPLETED, tool.state)
        assertEquals(1_500.0, tool.executionDurationMs)
        // The card's input stays the tool_use's own (`existing?.tool.input` wins,
        // as on the web); a result-only card is where the command record's input lands.
        assertEquals("ls", (tool.input as JsonObject)["command"]?.let { (it as JsonPrimitive).content })
        // The hub clocks are untouched: they are what a card shows when the record has no duration.
        assertEquals(9_000.0, tool.completedAt)
        assertFalse(tool.startUnavailable)
    }

    @Test
    fun `a result-only command has no observed start`() {
        // No tool_use in the window: the result is all there is, so the hub time
        // it arrived on is not a start — the card says nothing about the span.
        val blocks = blocks(listOf(toolResult("m2", "call-9", execCommandEnd(durationMs = null), at = 9_000)))
        val tool = blocks.filterIsInstance<ToolCallBlock>().single().tool
        assertTrue(tool.startUnavailable)
        assertNull(tool.startedAt)
        assertNull(tool.executionDurationMs)
    }

    @Test
    fun `a command that failed is an error, and an exit code that is not zero fails it`() {
        val byStatus = blocks(
            listOf(
                toolUse("m1", "call-1", at = 1_000),
                toolResult("m2", "call-1", execCommandEnd(status = "interrupted"), at = 9_000),
            ),
        )
        assertEquals(ToolState.ERROR, byStatus.filterIsInstance<ToolCallBlock>().single().tool.state)

        val byExit = blocks(
            listOf(
                toolUse("m1", "call-2", at = 1_000),
                toolResult("m2", "call-2", execCommandEnd(exitCode = JsonPrimitive(2)), at = 9_000),
            ),
        )
        assertEquals(ToolState.ERROR, byExit.filterIsInstance<ToolCallBlock>().single().tool.state)

        // Cancelled is one of the ways a command does not get to finish.
        assertTrue(toolCommandExecution(execCommandEnd(status = "cancelled"))!!.failed)
        // A command that got to finish cleanly did not fail.
        assertFalse(toolCommandExecution(execCommandEnd())!!.failed)
    }

    @Test
    fun `an ordinary result is not a command execution`() {
        assertNull(toolCommandExecution(buildJsonObject { put("content", "hi") }))
        assertNull(toolCommandExecution(JsonNull))
        assertNull(toolCommandExecution(null))
        val parsed = assertNonNull(toolCommandExecution(execCommandEnd()))
        // Only the keys the record actually carries are the card's input.
        assertEquals(setOf("command", "cwd", "command_actions"), parsed.input.keys)
    }

    @Test
    fun `a command without a name of its own is a CodexBash card`() {
        val blocks = blocks(
            listOf(
                toolResult("m1", "call-1", execCommandEnd(), at = 9_000, agentTimestamp = 9_000),
            ),
        )
        val tool = blocks.filterIsInstance<ToolCallBlock>().single().tool
        assertEquals("CodexBash", tool.name)
        // With no tool_use to carry an input, the command record's own is the card's.
        assertEquals("/repo", (tool.input as JsonObject)["cwd"]?.let { (it as JsonPrimitive).content })
    }

    private fun <T> assertNonNull(value: T?): T {
        assertTrue(value != null, "expected a value")
        return value!!
    }
}
