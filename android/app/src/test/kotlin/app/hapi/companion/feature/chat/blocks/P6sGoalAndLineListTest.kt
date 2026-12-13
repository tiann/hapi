package app.hapi.companion.feature.chat.blocks

import app.hapi.protocol.chat.AgentEvent
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.GoalResult
import app.hapi.protocol.chat.GoalTokenBudget
import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6s E and H — what a status message and a tool result are drawn as.
 *
 * E: the Codex `/goal` command's standalone `{"goal": …}` status message is a
 * target card (status, usage, the raw JSON behind its fold); a message that is
 * not that document — or one that does not parse — keeps the ordinary status
 * line (web `SystemMessage.tsx` + `goalTools.ts`'s `parseGoalStatusMessage`).
 *
 * H: a search, a glob and a directory listing are line lists, never a terminal
 * box, and Codex's own reasoning result is prose under the Markdown renderer
 * (web `_results.tsx`'s `LineListResultView` and `CodexReasoningResultView`).
 */
class P6sGoalAndLineListTest {
    private fun json(text: String): JsonElement = HapiJson.parseToJsonElement(text)

    private fun tool(
        name: String,
        result: JsonElement? = null,
        state: String = "completed",
        input: JsonElement? = null,
    ) = ChatToolCall(
        id = "tool-$name",
        name = name,
        state = state,
        input = input,
        createdAt = 0,
        description = null,
        result = result,
    )

    private fun goalEvent(message: String): AgentEventBlock = AgentEventBlock(
        id = "goal-event",
        createdAt = 1_000,
        invokedAt = null,
        event = AgentEvent.of(
            buildJsonObject {
                put("type", "message")
                put("message", message)
            },
        ),
        meta = null,
    )

    // ------------------------------------------------------------- E: /goal --

    @Test
    fun `a standalone goal document is the goal card`() {
        val result = parseGoalStatusMessage(
            """{"goal":{"objective":"Close P6s","status":"active","tokensUsed":1200,"tokenBudget":4000,"timeUsedSeconds":90}}""",
        )
        val goal = assertIs<GoalResult.Goal>(result).goal
        assertEquals("Close P6s", goal.objective)
        assertEquals("active", goal.status)
        assertEquals(1_200L, goal.tokensUsed)
        assertEquals(GoalTokenBudget.Limited(4_000), goal.tokenBudget)
        assertEquals(90L, goal.timeUsedSeconds)
    }

    @Test
    fun `a goal with no limit says so, and a cleared goal is the empty card`() {
        val unlimited = assertIs<GoalResult.Goal>(
            parseGoalStatusMessage("""{"goal":{"objective":"Close P6s","status":"paused","tokenBudget":null}}"""),
        ).goal
        assertEquals(GoalTokenBudget.Unlimited, unlimited.tokenBudget)
        assertEquals(GoalResult.Empty, parseGoalStatusMessage("""{"goal":null}"""))
    }

    @Test
    fun `DSH's phase is the status when no status is written`() {
        val goal = assertIs<GoalResult.Goal>(
            parseGoalStatusMessage("""{"goal":{"objective":"Ship it","phase":"complete"}}"""),
        ).goal
        assertEquals("complete", goal.status)
    }

    @Test
    fun `anything that is not that one document falls back to the status line`() {
        // Not JSON at all.
        assertNull(parseGoalStatusMessage("Goal paused: waiting on CI"))
        // JSON, but not the launcher's status document: another key rides along.
        assertNull(parseGoalStatusMessage("""{"goal":{"objective":"Ship it","status":"active"},"text":"x"}"""))
        assertNull(parseGoalStatusMessage("""{"message":"hello"}"""))
        // A goal-shaped document with nothing a card could say.
        assertNull(parseGoalStatusMessage("""{"goal":{"status":"active"}}"""))
        // Whitespace around it is still the same document.
        assertEquals(
            "Ship it",
            assertIs<GoalResult.Goal>(parseGoalStatusMessage("""  {"goal":{"objective":"Ship it","status":"active"}}  """))
                .goal.objective,
        )
    }

    @Test
    fun `a message event that is no goal reads as its own words`() {
        val pointer = goalStatusText(goalEvent("Goal paused: waiting on CI").event)
        assertEquals("Goal paused: waiting on CI", pointer)
        assertNull(goalStatusText(AgentEvent.of(buildJsonObject { put("type", "ready") })))
    }

    // --------------------------------------------------------- H: line lists --

    @Test
    fun `the listing tools are line lists, their aliases included`() {
        for (name in listOf("Glob", "Grep", "LS", "glob", "grep", "ls", "functions.grep")) {
            assertTrue(isLineListTool(name), "$name draws a line list")
        }
        for (name in listOf("Bash", "Read", "WebSearch", "CodexReasoning")) {
            assertFalse(isLineListTool(name), "$name keeps its own body")
        }
    }

    @Test
    fun `only a document that already reads as a list is Markdown`() {
        assertTrue(looksLikeMarkdownList("- src/a.kt\n- src/b.kt"))
        assertTrue(looksLikeMarkdownList("  * one\n* two"))
        assertTrue(looksLikeMarkdownList("1. first\n2. second"))
        assertFalse(looksLikeMarkdownList("src/a.kt\nsrc/b.kt"))
        assertFalse(looksLikeMarkdownList("2. not a list start"))
    }

    @Test
    fun `lines are trimmed, and empty ones are not rows`() {
        assertEquals(listOf("a.kt", "b.kt"), lineListLines("  a.kt \n\n b.kt\n   \n"))
        assertEquals(emptyList(), lineListLines("  \n\n "))
    }

    @Test
    fun `a glob result is a line list, not a terminal box`() {
        val rendering = resultRendering(tool("Glob", result = json("""{"stdout":"src/a.kt\nsrc/b.kt\n"}""")))
        val lines = assertIs<ResultRendering.Lines>(rendering)
        assertEquals(listOf("src/a.kt", "src/b.kt"), lines.lines)
        // The same answer under a flavor's lowercase alias.
        assertIs<ResultRendering.Lines>(resultRendering(tool("grep", result = json("""{"stdout":"a.kt:12: hit"}"""))))
    }

    @Test
    fun `a listing that already reads as a Markdown list stays Markdown`() {
        val rendering = resultRendering(tool("Grep", result = json("""{"stdout":"- a.kt:12: hit\n- b.kt:3: hit"}""")))
        assertIs<ResultRendering.Prose>(rendering)
    }

    @Test
    fun `a directory listing of nothing asks for no rows`() {
        assertNull(resultRendering(tool("LS", result = json("""{"stdout":"   \n"}"""))))
        assertNull(resultRendering(tool("LS", result = JsonPrimitive(""))))
    }

    @Test
    fun `Codex's reasoning result is Markdown prose`() {
        val rendering = resultRendering(
            tool("CodexReasoning", result = JsonPrimitive("**How** the parser fails\n\n- a bullet")),
        )
        assertIs<ResultRendering.Prose>(rendering)
    }

    @Test
    fun `a command's own output keeps its terminal body`() {
        // The line-list rule is the listing tools' alone: `ls` output coming out
        // of Bash is a command's stdout, with the frame it always had.
        val rendering = resultRendering(tool("Bash", result = json("""{"stdout":"a.kt\nb.kt"}""")))
        assertIs<ResultRendering.Streams>(rendering)
    }
}
