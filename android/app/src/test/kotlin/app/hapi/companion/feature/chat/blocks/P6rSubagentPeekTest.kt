package app.hapi.companion.feature.chat.blocks

import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolState
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame

/**
 * P6r A — a subagent's card says what it did: the last three child calls with
 * their states and one-line labels (web `ToolCard.tsx` `getTaskSummaryChildren`
 * / `renderTaskSummary`), the model the subagent ran under (`getSubagentModel`),
 * and the "+N more" the card leaves out. The transcript projection drops every
 * payload, so [SubagentPeekProjection] is what puts those children back on the
 * card — by how many there are, without carrying a result.
 */
class P6rSubagentPeekTest {

    private fun child(id: String, state: String = ToolState.COMPLETED, name: String = "Read"): ToolCallBlock =
        ToolCallBlock(
            id = id,
            localId = null,
            createdAt = 0,
            invokedAt = null,
            model = null,
            tool = ChatToolCall(
                id = id,
                name = name,
                state = state,
                input = buildJsonObject { put("file_path", JsonPrimitive("/repo/$id.kt")) },
                createdAt = 0,
                description = null,
            ),
            children = emptyList(),
            meta = null,
        )

    private fun task(children: List<ChatBlock>, id: String = "task-1", name: String = "Task"): ToolCallBlock =
        ToolCallBlock(
            id = id,
            localId = null,
            createdAt = 0,
            invokedAt = null,
            tool = ChatToolCall(
                id = id,
                name = name,
                state = ToolState.RUNNING,
                input = buildJsonObject { put("description", JsonPrimitive("look around")) },
                createdAt = 0,
                description = null,
            ),
            children = children,
            meta = null,
        )

    @Test
    fun `a card shows the last three calls it made and counts the ones it left out`() {
        val children = (1..5).map { child("t$it") }
        val peek = subagentPeek(children)!!
        assertEquals(listOf("t3", "t4", "t5"), peek.visible.map { it.id })
        assertEquals(2, peek.remaining)
    }

    @Test
    fun `a card with no child to draw draws no peek`() {
        assertNull(subagentPeek(emptyList()))
        // A run that has said nothing a row can show yet: only its own words.
        val words = AgentTextBlock(
            id = "a1", localId = null, createdAt = 0, invokedAt = null, text = "thinking", meta = null,
        )
        assertNull(subagentPeek(listOf(words)))
        assertEquals(0, subagentPeek(listOf(child("t1"), child("t2")))!!.remaining)
    }

    @Test
    fun `only the four states a row draws count towards the peek`() {
        val unknown = child("skip", state = "queued")
        val peek = subagentPeek(listOf(unknown, child("a"), child("b")))!!
        assertEquals(listOf("a", "b"), peek.visible.map { it.id })
    }

    @Test
    fun `a label is the title and its detail line, cut at 140 characters`() {
        assertEquals("Read: /repo/a.kt", taskChildLabel("Read", "/repo/a.kt"))
        assertEquals("Bash", taskChildLabel("Bash", null))
        val long = taskChildLabel("Bash", "x".repeat(400))
        assertEquals(140, long.length)
    }

    @Test
    fun `a model id is named as the badge names it`() {
        assertEquals("Opus", formatSubagentModelLabel("opus"))
        assertEquals("Sonnet 4.5", formatSubagentModelLabel("claude-sonnet-4-5-20250929"))
        assertEquals("Opus 4.8", formatSubagentModelLabel("claude-opus-4-8"))
        // Anything the badge does not know it says as it came (Gemini, Codex, OpenCode).
        assertEquals("gemini-3-flash-preview", formatSubagentModelLabel("gemini-3-flash-preview"))
    }

    @Test
    fun `the badge names every model the children ran under, in the order they first appear`() {
        val first = child("a")
        first.model = "claude-sonnet-4-5-20250929"
        val second = child("b")
        second.model = "claude-haiku-4-5-20251001"
        val third = child("c")
        third.model = "claude-sonnet-4-5-20250929"
        assertEquals("Sonnet 4.5, Haiku 4.5", subagentModel(listOf(first, second, third), null))
        // The children win over an explicit id, and no child saying one leaves the id to answer.
        assertEquals("Sonnet 4.5", subagentModel(listOf(first), "haiku"))
        assertEquals("Haiku 4.5", subagentModel(listOf(child("d")), "claude-haiku-4-5-20251001"))
        // Neither knows: the calling session's model is never a fallback.
        assertNull(subagentModel(listOf(child("e")), null))
    }

    @Test
    fun `the projection puts a card's children back without their results`() {
        val leaked = child("t1")
        val withResult = ToolCallBlock(
            leaked.id, leaked.localId, leaked.createdAt, leaked.invokedAt,
            tool = leaked.tool.copy(
                result = JsonObject(mapOf("content" to JsonPrimitive("the whole file"))),
                permission = null,
            ),
            children = emptyList(), meta = null,
        )
        val card = task(listOf(withResult, child("t2")))
        val rows = SubagentPeekProjection().project(listOf(card))
        val projected = rows.single() as ToolCallBlock

        assertEquals(2, projected.children.size)
        assertEquals("t2", (projected.children.last() as ToolCallBlock).id)
        val kept = projected.children.first() as ToolCallBlock
        assertEquals(ToolState.COMPLETED, kept.tool.state)
        assertNull(kept.tool.result, "a peek row says what was done, never what came back")
        // What a one-line label is made of stays; nothing else of the input does.
        assertEquals(setOf("file_path"), (kept.tool.input as JsonObject).keys)
    }

    @Test
    fun `a pass that changed nothing hands back the very same row`() {
        val projection = SubagentPeekProjection()
        val card = task(listOf(child("t1"), child("t2")))
        val first = projection.project(listOf(card)).single()
        val second = projection.project(listOf(card)).single()
        assertSame(first, second, "the same children, the same card: Compose is not asked to redraw it")

        // One more child — the state a running trace changes in — is a new card.
        val grown = task(listOf(child("t1"), child("t2"), child("t3")))
        val third = projection.project(listOf(grown)).single()
        assertEquals(3, (third as ToolCallBlock).children.size)
    }

    @Test
    fun `a child that changed state is redrawn even though the count held`() {
        val projection = SubagentPeekProjection()
        val done = child("t1")
        projection.project(listOf(task(listOf(done))))
        // The reducer mutates the child's call in place: the same list, another state.
        done.tool = done.tool.copy(state = ToolState.ERROR)
        val rows = projection.project(listOf(task(listOf(done))))
        assertEquals(ToolState.ERROR, ((rows.single() as ToolCallBlock).children.single() as ToolCallBlock).tool.state)
    }

    @Test
    fun `a card that is not a subagent's is left exactly as the projection left it`() {
        val bash = task(listOf(child("t1")), id = "b1", name = "Bash")
        val rows = SubagentPeekProjection().project(listOf(bash))
        assertSame(bash, rows.single())
    }
}
