package app.hapi.protocol.chat

import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Test

/**
 * The cases of the web's `chat/conciseView.test.ts`, and of its round-summary test where they touch the
 * projection alone (`filterConciseChatBlocks`).
 */
class ConciseViewTest {
    private fun tool(
        id: String,
        name: String,
        state: String = "completed",
        input: JsonElement? = null,
        permission: ToolPermission? = null,
        children: List<ChatBlock> = emptyList(),
        summary: RoundSummary? = null,
    ) = ToolCallBlock(
        id = id, localId = null, createdAt = 1, invokedAt = null,
        tool = ChatToolCall(
            id, name, state, input = input, createdAt = 1, startedAt = 1.0, completedAt = 2.0, description = null, permission = permission,
        ),
        children = children, meta = null, roundSummary = summary,
    )

    private fun text(id: String, summary: RoundSummary? = null, turnId: String? = null) = AgentTextBlock(
        id = id, localId = null, createdAt = 1, invokedAt = null, text = id,
        meta = turnId?.let { buildJsonObject { put("codexTurnId", it) } }, roundSummary = summary,
    )

    private fun reasoning(id: String, summary: RoundSummary? = null, turnId: String? = null) = AgentReasoningBlock(
        id = id, localId = null, createdAt = 1, invokedAt = null, text = id,
        meta = turnId?.let { buildJsonObject { put("codexTurnId", it) } }, roundSummary = summary,
    )

    private fun user(id: String) = UserTextBlock(
        id = id, localId = null, createdAt = 1, invokedAt = null, text = id, attachments = null, status = null, originalText = null, meta = null,
    )

    private fun cli(id: String, source: String) = CliOutputBlock(
        id = id, localId = null, createdAt = 1, invokedAt = null, text = id, source = source, meta = null,
    )

    private fun event(id: String, type: String, vararg fields: Pair<String, JsonElement>) = AgentEventBlock(
        id = id, createdAt = 1, invokedAt = null, model = null, meta = null,
        event = AgentEvent.of(buildJsonObject { put("type", type); fields.forEach { (key, value) -> put(key, value) } }),
    )

    private fun ids(blocks: List<ChatBlock>) = blocks.map { it.id }

    private val summary = RoundSummary(durationMs = 9000.0, numTurns = 2.0)

    @Test fun `keeps user messages and the trailing reply of each round`() {
        val blocks = listOf(
            user("u1"), reasoning("r1"), text("narration-1"), tool("t1", "Bash"), text("narration-2"), tool("t2", "Edit"),
            text("final-1a"), text("final-1b"), user("u2"), text("final-2"),
        )
        assertEquals(listOf("u1", "final-1a", "final-1b", "u2", "final-2"), ids(filterConciseChatBlocks(blocks)))
    }

    @Test fun `treats trailing reasoning as work, so earlier text is not the reply`() {
        assertEquals(listOf("u1"), ids(filterConciseChatBlocks(listOf(user("u1"), text("narration"), reasoning("r1")))))
    }

    @Test fun `shows the latest narration of a running round until the next tool call`() {
        val streaming = listOf(user("u1"), tool("t1", "Read"), text("working"))
        assertEquals(listOf("u1", "working"), ids(filterConciseChatBlocks(streaming)))
        val movedOn = streaming + tool("t2", "Bash", state = "running")
        assertEquals(listOf("u1"), ids(filterConciseChatBlocks(movedOn)))
    }

    @Test fun `keeps blocks that need the user and drops ordinary work`() {
        val pending = ToolPermission(id = "p1", status = "pending", presence = emptySet())
        val blocks = listOf(
            user("u1"),
            tool("todo", "TodoWrite"),
            tool("task", "Task"),
            tool("pending", "Bash", state = "pending", permission = pending),
            tool("question", "AskUserQuestion"),
            tool("plan", "ExitPlanMode"),
            tool("user-shell", "CodexBash", input = buildJsonObject { put("command", "ls"); put("command_source", "userShell") }),
        )
        assertEquals(listOf("u1", "pending", "question", "plan", "user-shell"), ids(filterConciseChatBlocks(blocks)))
    }

    @Test fun `keeps a subagent whose nested tool is waiting for approval`() {
        val nested = tool("child", "Bash", state = "pending", permission = ToolPermission(id = "p1", status = "pending", presence = emptySet()))
        val blocks = listOf(
            user("u1"),
            tool("task", "Task", children = listOf(nested)),
            tool("other-task", "Task", children = listOf(tool("done", "Read"))),
        )
        assertEquals(listOf("u1", "task"), ids(filterConciseChatBlocks(blocks)))
    }

    @Test fun `keeps errors and terminal failures but drops status events`() {
        val blocks = listOf(
            user("u1"),
            event("title", "title-changed", "title" to JsonPrimitive("x")),
            event("duration", "turn-duration", "durationMs" to JsonPrimitive(1.0)),
            event("retry", "api-error", "retryAttempt" to JsonPrimitive(1.0), "maxRetries" to JsonPrimitive(3.0)),
            event("gave-up", "api-error", "retryAttempt" to JsonPrimitive(3.0), "maxRetries" to JsonPrimitive(3.0)),
            event("error", "error", "message" to JsonPrimitive("boom")),
            event("limit", "limit-reached", "endsAt" to JsonPrimitive(1.0), "limitType" to JsonPrimitive("five_hour")),
            event("aborted", "message", "message" to JsonPrimitive("Aborted by user")),
        )
        assertEquals(listOf("u1", "gave-up", "error", "limit", "aborted"), ids(filterConciseChatBlocks(blocks)))
    }

    @Test fun `keeps agent output that is not intermediate work`() {
        val image = GeneratedImageBlock(
            id = "image", localId = null, createdAt = 1, invokedAt = null, imageId = "img", fileName = "a.png", mimeType = "image/png",
            source = null, meta = null,
        )
        val blocks = listOf(user("u1"), tool("t1", "Bash"), image, cli("cli-user", "user"), cli("cli-agent", "assistant"))
        assertEquals(listOf("u1", "image", "cli-user", "cli-agent"), ids(filterConciseChatBlocks(blocks)))
    }

    @Test fun `filters a window that starts mid-round before any user message`() {
        val blocks = listOf(text("older-narration"), tool("t1", "Bash"), text("final"), user("u2"))
        assertEquals(listOf("final", "u2"), ids(filterConciseChatBlocks(blocks)))
    }

    // ------------------------------------------------------------------ the round's summary --

    private fun carriers(blocks: List<ChatBlock>) = blocks.filter { roundSummaryOf(it) != null }

    @Test fun `a hidden block's round summary moves to the reply that stays, which is a copy`() {
        // As on the web: the summary moves only within a response that belongs to exactly one native turn.
        val moved = RoundSummary(durationMs = 9000.0, numTurns = 2.0, turnId = "turn-a")
        val hidden = tool("t1", "Read", summary = moved)
        val reply = text("final", turnId = "turn-a")
        val canonical = listOf(user("u1"), hidden, reply)
        val result = filterConciseChatBlocks(canonical)

        assertEquals(listOf("u1", "final"), ids(result))
        val kept = result[1] as AgentTextBlock
        assertSame(moved, kept.roundSummary)
        assertSame(moved, hidden.roundSummary)
        // The canonical blocks are the caller's: the reply there is still without a summary, and is another instance.
        assertNotSame(reply, kept)
        assertNull(reply.roundSummary)
        assertEquals("final", kept.text)
        assertSame(canonical[0], result[0])
    }

    @Test fun `a summary that names no native turn is left where the runtime put it`() {
        // No block of the response says which turn it belongs to: nothing is moved onto the reply.
        val result = filterConciseChatBlocks(listOf(user("u1"), tool("t1", "Read", summary = summary), text("final")))
        assertEquals(listOf("u1", "final"), ids(result))
        assertNull((result[1] as AgentTextBlock).roundSummary)
    }

    @Test fun `nothing is transferred when no reply of that response survives`() {
        val result = filterConciseChatBlocks(listOf(user("u1"), tool("t1", "Read", summary = summary), tool("t2", "Edit", summary = null)))
        assertEquals(listOf("u1"), ids(result))
        assertTrue(carriers(result).isEmpty())
    }

    @Test fun `never chooses between two carriers`() {
        val reply = text("final")
        val result = filterConciseChatBlocks(
            listOf(user("u1"), tool("t1", "Read", summary = summary), tool("t2", "Edit", summary = RoundSummary(durationMs = 3000.0)), reply),
        )
        // Left as it was: the very instance, without a summary.
        assertSame(reply, result[1])
        assertNull((result[1] as AgentTextBlock).roundSummary)
    }

    @Test fun `does not borrow a summary from another turn`() {
        val own = RoundSummary(durationMs = 9000.0, turnId = "turn-a")
        // Two owners in one response: no reply is given a summary.
        val twoOwners = filterConciseChatBlocks(listOf(user("u1"), reasoning("r1", summary = own, turnId = "turn-a"), text("final", turnId = "turn-b")))
        assertNull((twoOwners[1] as AgentTextBlock).roundSummary)
        // One owner, but the summary names another turn.
        val foreign = RoundSummary(durationMs = 9000.0, turnId = "turn-z")
        val otherTurn = filterConciseChatBlocks(listOf(user("u1"), tool("t1", "Read", summary = foreign), text("final", turnId = "turn-a")))
        assertNull((otherTurn[1] as AgentTextBlock).roundSummary)
        // One owner and the summary is its own: transferred.
        val sameTurn = filterConciseChatBlocks(listOf(user("u1"), tool("t1", "Read", summary = own), text("final", turnId = "turn-a")))
        assertSame(own, (sameTurn[1] as AgentTextBlock).roundSummary)
    }

    @Test fun `summaries stay in their own user rounds`() {
        val first = RoundSummary(durationMs = 9000.0, turnId = "turn-a")
        val second = RoundSummary(durationMs = 3000.0, turnId = "turn-b")
        val result = filterConciseChatBlocks(
            listOf(
                user("u1"), tool("t1", "Read", summary = first), text("final-1", turnId = "turn-a"),
                user("u2"), reasoning("r2", summary = second), text("final-2", turnId = "turn-b"),
            ),
        )
        assertEquals(listOf("u1", "final-1", "u2", "final-2"), ids(result))
        assertSame(first, (result[1] as AgentTextBlock).roundSummary)
        assertSame(second, (result[3] as AgentTextBlock).roundSummary)
    }

    @Test fun `a summary on a block that stays is not copied onto the reply`() {
        val question = tool("question", "AskUserQuestion", summary = summary)
        val result = filterConciseChatBlocks(listOf(user("u1"), question, text("final")))
        // (No owner named in this response, so nothing would move anyway; what matters is the carrier itself is kept.)
        assertEquals(listOf("u1", "question", "final"), ids(result))
        assertSame(question, result[1])
        assertNull((result[2] as AgentTextBlock).roundSummary)
        assertEquals(1, carriers(result).size)
    }

    @Test fun `the response groups are the runtime runs of assistant blocks`() {
        val blocks = listOf(user("u1"), tool("t1", "Read"), text("final"), event("ready", "ready"), text("after-event"), cli("cli-user", "user"), cli("cli-agent", "assistant"))
        val groups = getAssistantResponseGroups(blocks)
        assertEquals(listOf(listOf("t1", "final"), listOf("after-event"), listOf("cli-agent")), groups.map { ids(it.blocks) })
        assertEquals(listOf("u1", "ready", "cli-user"), groups.map { it.before?.id })
        assertEquals(listOf("ready", "cli-user", null), groups.map { it.after?.id })
    }
}
