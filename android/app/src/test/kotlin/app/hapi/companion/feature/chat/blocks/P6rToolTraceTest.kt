package app.hapi.companion.feature.chat.blocks

import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolState
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * P6r D and E — what a tool's own page says about a subagent's calls (web
 * `trace.tsx`: the children, and one line of "3 calls · 12.3k tok · 1.2s"), and
 * the CLI's `<tool_use_error>` markup a refused call's result arrives in, which
 * the card never shows (web `_results.tsx` `parseToolUseError`).
 */
class P6rToolTraceTest {

    private fun block(
        name: String,
        children: List<ToolCallBlock> = emptyList(),
        result: kotlinx.serialization.json.JsonElement? = null,
        id: String = "b1",
    ): ToolCallBlock = ToolCallBlock(
        id = id,
        localId = null,
        createdAt = 0,
        invokedAt = null,
        tool = ChatToolCall(
            id = id,
            name = name,
            state = ToolState.COMPLETED,
            input = buildJsonObject { put("description", JsonPrimitive("look around")) },
            createdAt = 0,
            description = null,
            result = result,
        ),
        children = children,
        meta = null,
    )

    private fun child(id: String, state: String = ToolState.COMPLETED): ToolCallBlock = block(
        name = "Read",
        id = id,
    ).let { row ->
        ToolCallBlock(
            row.id, row.localId, row.createdAt, row.invokedAt,
            tool = row.tool.copy(state = state), children = emptyList(), meta = null,
        )
    }

    @Test
    fun `a subagent's page lists the calls its card holds and no other kind of card does`() {
        val children = listOf(child("t1"), child("t2"))
        assertEquals(listOf("t1", "t2"), toolTraceChildren(block("Task", children))!!.map { it.id })
        assertEquals(2, toolTraceChildren(block("Agent", children))!!.size)
        assertEquals(2, toolTraceChildren(block("CodexAgent", children))!!.size)
        // An ordinary tool has no trace, and one whose children carry none has nothing to list.
        assertNull(toolTraceChildren(block("Bash", children)))
        assertNull(toolTraceChildren(block("Task")))
    }

    @Test
    fun `the summary counts the result's own calls, tokens and time`() {
        val result = buildJsonObject {
            put("totalToolUseCount", JsonPrimitive(7))
            put("totalTokens", JsonPrimitive(12_340))
            put("totalDurationMs", JsonPrimitive(1_200))
        }
        val summary = toolTraceSummary(block("Task", listOf(child("t1")), result), childCalls = 3)
        assertEquals(7, summary.calls)
        assertEquals("7 calls · 12.3k tok · 1.2s", traceSummaryText(summary, "calls"))
    }

    @Test
    fun `a result that says nothing of its run is counted by its children alone`() {
        val summary = toolTraceSummary(block("Task", listOf(child("t1"), child("t2"))), childCalls = 2)
        assertEquals(2, summary.calls)
        assertNull(summary.totalTokens)
        assertNull(summary.totalDurationMs)
        assertEquals("2 calls", traceSummaryText(summary, "calls"))
    }

    @Test
    fun `a refused call's result loses the CLI's markup and keeps its sentence`() {
        assertEquals(
            "Permission denied",
            stripToolUseError("<tool_use_error>Permission denied</tool_use_error>"),
        )
        // The tags wrap more than one line, and the words are what the card shows.
        assertEquals(
            "Line one\nline two",
            stripToolUseError("<tool_use_error>\nLine one\nline two\n</tool_use_error>"),
        )
        // Anything else is left exactly as it came.
        assertEquals("plain output", stripToolUseError("plain output"))

        assertEquals("Permission denied", extractResultText(JsonPrimitive("<tool_use_error>Permission denied</tool_use_error>")))
        // Through an envelope too: the tag arrives as the result's text.
        assertEquals(
            "refused",
            extractResultText(buildJsonObject { put("error", JsonPrimitive("<tool_use_error>refused</tool_use_error>")) }),
        )
    }
}
