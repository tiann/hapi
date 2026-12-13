package app.hapi.protocol.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * DSH historical-fork anchor derivation — the port of the web's
 * `deriveDshHistoryPoints` / `resolveAssistantForkPoints`
 * (`web/src/lib/dshFork.ts` / `assistant-fork-points.ts`).
 *
 * The cut is exclusive (before the selected user), so an anchor needs at
 * least one completed round before it and an assistant run maps to the next
 * user row; the mapping never bridges across system/CLI boundaries, and a run
 * whose following user row is absent gets no guessed anchor.
 */
class ConversationHistoryDshForkTest {

    private fun user(id: String, at: Long, invoked: Boolean = true, localId: String? = "local-$id") = UserTextBlock(
        id = id,
        localId = localId,
        createdAt = at,
        invokedAt = if (invoked) at else null,
        text = "prompt $id",
        attachments = null,
        status = null,
        originalText = null,
        meta = null,
    )

    private fun agent(id: String, at: Long, text: String = "answer $id") = AgentTextBlock(
        id = id,
        localId = "local-$id",
        createdAt = at,
        invokedAt = at,
        text = text,
        meta = null,
    )

    private fun cliOutput(id: String, at: Long, source: String) = CliOutputBlock(
        id = id,
        localId = null,
        createdAt = at,
        invokedAt = at,
        text = "out $id",
        source = source,
        meta = null,
    )

    @Test
    fun `anchors every invoked user with a completed round before it, excluding the first turn`() {
        val blocks = listOf(
            user("u1", 100), agent("a1", 200),
            user("u2", 300), agent("a2", 400),
            user("u3", 500),
        )
        assertEquals(
            mapOf("local-u2" to true, "local-u3" to true),
            deriveDshHistoryPoints(blocks),
        )
    }

    @Test
    fun `never anchors the first turn`() {
        assertEquals(emptyMap(), deriveDshHistoryPoints(listOf(user("u1", 100), agent("a1", 200))))
    }

    @Test
    fun `a round without assistant text is not completed`() {
        val blocks = listOf(
            user("u1", 100), agent("a1", 200, "   "),
            user("u2", 300), agent("a2", 400),
            user("u3", 500),
        )
        assertEquals(mapOf("local-u3" to true), deriveDshHistoryPoints(blocks))
    }

    @Test
    fun `queued rows are neither anchors nor round starts`() {
        val blocks = listOf(
            user("u1", 100), agent("a1", 200),
            user("q1", 250, invoked = false),
            user("u2", 300), agent("a2", 400),
            user("u3", 500),
        )
        assertEquals(
            mapOf("local-u2" to true, "local-u3" to true),
            deriveDshHistoryPoints(blocks),
        )
    }

    @Test
    fun `rows without a localId are ignored`() {
        val blocks = listOf(
            user("u1", 100), agent("a1", 200),
            user("u2", 300, localId = null), agent("a2", 400),
            user("u3", 500),
        )
        assertEquals(mapOf("local-u3" to true), deriveDshHistoryPoints(blocks))
    }

    @Test
    fun `assistant run maps to the next user anchor, last run gets none`() {
        val blocks = listOf(
            user("u1", 100), agent("a1", 200), agent("a1b", 250),
            user("u2", 300), agent("a2", 400),
            user("u3", 500), agent("a3", 600),
        )
        val points = deriveDshHistoryPoints(blocks)
        assertEquals(mapOf("local-u2" to true, "local-u3" to true), points)
        val anchors = resolveAssistantForkAnchors(blocks, points)
        assertEquals(
            mapOf("agent-text:a1" to "local-u2", "agent-text:a2" to "local-u3"),
            anchors,
        )
    }

    @Test
    fun `mapping does not bridge an assistant run across a user CLI boundary`() {
        val blocks = listOf(
            user("u1", 100), agent("a1", 200),
            cliOutput("c1", 250, source = "user"),
            user("u2", 300), agent("a2", 400),
        )
        val points = deriveDshHistoryPoints(blocks)
        assertEquals(mapOf("local-u2" to true), points)
        assertTrue(resolveAssistantForkAnchors(blocks, points).isEmpty())
    }

    @Test
    fun `mapping does not bridge across a system event`() {
        val blocks = listOf(
            user("u1", 100), agent("a1", 200),
            AgentEventBlock(
                id = "e1", createdAt = 250, invokedAt = 250, model = null,
                event = AgentEvent.Switch(raw = buildJsonObject { put("type", "agent_switch") }),
                meta = null,
            ),
            user("u2", 300), agent("a2", 400),
        )
        val points = deriveDshHistoryPoints(blocks)
        assertEquals(mapOf("local-u2" to true), points)
        assertTrue(resolveAssistantForkAnchors(blocks, points).isEmpty())
    }

    @Test
    fun `null points yield no anchors`() {
        val blocks = listOf(user("u1", 100), agent("a1", 200), user("u2", 300))
        assertTrue(resolveAssistantForkAnchors(blocks, null).isEmpty())
    }
}
