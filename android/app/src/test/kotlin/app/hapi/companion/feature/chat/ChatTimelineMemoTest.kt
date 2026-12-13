package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.NormalizedAgentContent
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.AgentStateCompletedRequest
import app.hapi.protocol.wire.AgentStateRequest
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive

class ChatTimelineMemoTest {
    @Test
    fun `reduction keys on normalized snapshot epoch and permission values rather than versions`() {
        val memo = ChatTimelineMemo()
        val use = agent("message", tool("tool"))
        val input = window(use)
        val request = AgentStateRequest("Read", createdAt = 1_000, toolCallId = "tool")
        val pending = AgentState(requests = mapOf("request" to request))
        val first = memo.reduce(input, pending, epoch = 1)
        val equivalent = pending.copy(requests = mapOf("request" to request.copy()))
        assertSame(first, memo.reduce(input, equivalent, epoch = 1))
        assertEquals("pending", assertIs<ToolCallBlock>(first.blocks.single()).tool.permission?.status)

        val completed = AgentState(completedRequests = mapOf(
            "request" to AgentStateCompletedRequest("Read", toolCallId = "tool", status = "approved"),
        ))
        val approved = memo.reduce(input, completed, epoch = 1)
        assertNotSame(first, approved)
        assertEquals("approved", assertIs<ToolCallBlock>(approved.blocks.single()).tool.permission?.status)
        assertEquals("pending", assertIs<ToolCallBlock>(first.blocks.single()).tool.permission?.status)
        val afterReset = memo.reduce(input, completed, epoch = 2)
        assertNotSame(approved, afterReset)

        val replacement = use.copy(content = listOf(tool("tool", input = JsonPrimitive("new input"))))
        val updated = memo.reduce(window(replacement), completed, epoch = 2)
        assertNotSame(afterReset, updated)
        assertEquals(JsonPrimitive("new input"), assertIs<ToolCallBlock>(updated.blocks.single()).tool.input)
    }

    @Test
    fun `equal maps in a different order may choose a different permission for the same tool`() {
        val memo = ChatTimelineMemo()
        val request = AgentStateRequest("Read", createdAt = 1_000, toolCallId = "alias")
        val forward = AgentState(requests = linkedMapOf("a" to request, "b" to request))
        val reverse = AgentState(requests = linkedMapOf("b" to request, "a" to request))
        assertEquals(forward, reverse)
        val input = window()
        val first = memo.reduce(input, forward, epoch = 1)
        val second = memo.reduce(input, reverse, epoch = 1)
        assertEquals("b", assertIs<ToolCallBlock>(first.blocks.single()).tool.permission?.id)
        assertEquals("a", assertIs<ToolCallBlock>(second.blocks.single()).tool.permission?.id)
    }

    @Test
    fun `fallback clock can change permission synthesis without a new message or agent state`() {
        var clock = 999L
        val memo = ChatTimelineMemo(now = { clock })
        val input = window(NormalizedMessage.User("user", null, 1_000, "prompt"))
        val pending = AgentState(requests = mapOf("request" to AgentStateRequest("Read")))
        assertTrue(memo.reduce(input, pending, epoch = 1).blocks.none { it is ToolCallBlock })
        clock = 1_001L
        val synthesized = memo.reduce(input, pending, epoch = 1).blocks.filterIsInstance<ToolCallBlock>().single()
        assertEquals(clock, synthesized.createdAt)
        clock = 1_002L
        assertEquals(clock, memo.reduce(input, pending, epoch = 1).blocks.filterIsInstance<ToolCallBlock>().single().createdAt)
    }

    @Test
    fun `grouping invalidates by page edge tool update mode and effective concise setting`() {
        val memo = ChatTimelineMemo()
        val tools = agent("tools", tool("a"), tool("b"))
        val reduced = memo.reduce(window(tools), null, epoch = 1)
        val initial = memo.group(reduced, concise = false, groupingMode = "grouped", hasMore = true, explorationCollapsed = true)
        val initialGroup = assertIs<ToolGroupBlock>(initial.single())
        assertTrue(initialGroup.needsOlderHistory)
        assertEquals(2, initialGroup.summary.runningCount)
        assertSame(initial, memo.group(reduced, false, "grouped", true, explorationCollapsed = false))

        val past = agent("past", tool("earlier"), createdAt = 900)
        val result = agent("result", NormalizedAgentContent.ToolResult("b", JsonPrimitive("done"), false, "result"), createdAt = 1_100)
        val paged = memo.reduce(window(past, tools, result), null, epoch = 1)
        val extended = assertIs<ToolGroupBlock>(memo.group(paged, false, "grouped", true, true).single())
        assertNotSame(initialGroup, extended)
        assertEquals(initialGroup.id, extended.id)
        assertEquals(listOf("earlier", "a", "b"), extended.tools.map { it.id })
        assertEquals(JsonPrimitive("done"), extended.tools.last().tool.result)
        assertEquals(2, extended.summary.runningCount)
        assertEquals(2, initialGroup.tools.size)

        val noOlder = assertIs<ToolGroupBlock>(memo.group(paged, false, "grouped", false, true).single())
        assertEquals(initialGroup.id, noOlder.id)
        assertFalse(noOlder.needsOlderHistory)
        assertTrue(memo.group(paged, true, "grouped", false, true).isEmpty())
        val classified = memo.group(paged, false, "classified", false, true)
        assertEquals(listOf("earlier", "a", "b"), classified.filterIsInstance<ToolCallBlock>().map { it.id })
    }

    @Test
    fun `classified grouping folds exploration and terminal rendering has its own key`() {
        val memo = ChatTimelineMemo()
        val exploration = HapiJson.parseToJsonElement(
            """{"command":"cat config.txt","command_actions":[{"type":"read","command":"cat config.txt","name":"config.txt","path":"/repo/config.txt"}]}""",
        )
        val input = window(
            agent("tools", tool("read", "CodexBash", exploration), tool("terminal", "Bash")),
            agent("result", NormalizedAgentContent.ToolResult("terminal", JsonPrimitive("output"), false, "result"), createdAt = 1_100),
        )
        val reduced = memo.reduce(input, null, epoch = 1)
        val folded = memo.group(reduced, false, "classified", false, true)
        val open = memo.group(reduced, false, "classified", false, false)
        assertFalse(assertIs<ToolGroupBlock>(folded.first()).defaultOpen)
        assertTrue(assertIs<ToolGroupBlock>(open.first()).defaultOpen)
        val compact = memo.transcript(open, detailedTerminal = false)
        assertNull(assertIs<ToolCallBlock>(compact.last()).tool.result)
        assertSame(compact, memo.transcript(open, detailedTerminal = false))
        val detailed = memo.transcript(open, detailedTerminal = true)
        assertEquals(JsonPrimitive("output"), assertIs<ToolCallBlock>(detailed.last()).tool.result)
        assertNull(assertIs<ToolCallBlock>(compact.last()).tool.result)
    }

    @Test
    fun `grouping strips nested empty reasoning without editing the retained reduction`() {
        val memo = ChatTimelineMemo()
        val task = agent("parent", tool("task", "Task"))
        val children = NormalizedMessage.Agent(
            id = "sidechain", localId = null, createdAt = 1_100, isSidechain = true, parentToolUseId = "task",
            content = listOf(NormalizedAgentContent.Reasoning(" ", "reasoning"), tool("read")),
        )
        val reduced = memo.reduce(window(task, children), null, epoch = 1)
        val canonicalTask = assertIs<ToolCallBlock>(reduced.blocks.single())
        val canonicalChildren = canonicalTask.children
        assertIs<AgentReasoningBlock>(canonicalChildren.first())

        val visibleTask = assertIs<ToolCallBlock>(memo.group(reduced, false, "grouped", false, true).single())
        assertNotSame(canonicalTask, visibleTask)
        assertSame(canonicalChildren, canonicalTask.children)
        assertEquals(2, canonicalTask.children.size)
        assertSame(canonicalChildren.last(), visibleTask.children.single())
    }

    private fun window(vararg messages: NormalizedMessage) =
        ChatWindowNormalization.Result(messages.toList(), emptyMap(), messages.size)

    private fun agent(id: String, vararg content: NormalizedAgentContent, createdAt: Long = 1_000) =
        NormalizedMessage.Agent(id, null, createdAt, content.toList())

    private fun tool(id: String, name: String = "Read", input: JsonElement? = null) =
        NormalizedAgentContent.ToolUse(id, name, input, description = null, uuid = "uuid-$id")
}
