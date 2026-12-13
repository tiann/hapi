package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupSummary
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.visibleBlockRole
import kotlin.test.Test
import kotlin.test.assertEquals

/**
 * The unseen-count pill's arithmetic (web `web/src/chat/unseenBlocks.ts`):
 * counted by rendered row (adjacent assistant blocks share one card), anchored
 * on the last block the watermark knows (ids and localIds, group members
 * included), and 0 when the anchor has been trimmed out of the window. The
 * watermark itself is the transcript's (the Compose port of the web hook); the
 * arithmetic it reads is these top-level functions in the same package.
 */
class UnseenBlocksTest {

    private fun user(id: String, localId: String? = null, text: String = id) =
        UserTextBlock(id = id, localId = localId, createdAt = 0, invokedAt = null, text = text, attachments = null, status = null, originalText = null, meta = null)

    private fun agent(id: String, text: String = id) =
        AgentTextBlock(id = id, localId = null, createdAt = 0, invokedAt = null, text = text, meta = null)

    private fun tool(id: String, name: String = "Read") = ToolCallBlock(
        id = id,
        localId = null,
        createdAt = 0,
        invokedAt = null,
        durationMs = null,
        usage = null,
        model = null,
        roundSummary = null,
        tool = ChatToolCall(id = id, name = name, state = "completed", input = null, createdAt = 0, description = null),
        children = emptyList(),
        meta = null,
    )

    private fun group(id: String, vararg tools: ToolCallBlock) = ToolGroupBlock(
        id = id,
        createdAt = 0,
        invokedAt = null,
        firstToolId = tools.first().id,
        lastToolId = tools.last().id,
        tools = tools.toList(),
        defaultOpen = false,
        historyState = "complete",
        needsOlderHistory = false,
        activityTitle = null,
        presentationMode = "default",
        roundSummary = null,
        summary = ToolGroupSummary(
            totalTools = tools.size,
            countsByKind = emptyMap(),
            fileTargets = emptyList(),
            commandTargets = emptyList(),
            searchTargets = emptyList(),
            urlTargets = emptyList(),
            otherTargets = emptyList(),
            errorCount = 0,
            runningCount = 0,
            pendingCount = 0,
        ),
    )

    @Test
    fun `long unseen suffix reads each row once and keeps exact accessibility count`() {
        val anchor = agent("anchor")
        val suffix = listOf(agent("continued")) + List(150) { user("new-$it") }
        val rows = listOf(anchor) + suffix
        val reads = IntArray(rows.size)
        val observed = object : AbstractList<app.hapi.protocol.chat.VisibleChatBlock>() {
            override val size = rows.size
            override fun get(index: Int) = rows[index].also { reads[index]++ }
        }
        assertEquals(150, countUnseenBlocks(observed, createUnseenWatermark(listOf(anchor))))
        assertEquals(List(rows.size) { 1 }, reads.toList())
        reads.fill(0)
        assertEquals(0, countUnseenBlocks(observed, createUnseenWatermark(listOf(user("trimmed")))))
        assertEquals(List(rows.size) { 1 }, reads.toList())
    }

    @Test
    fun `no watermark, or an empty one, counts nothing`() {
        assertEquals(0, countUnseenBlocks(listOf(user("a")), null))
        assertEquals(0, countUnseenBlocks(listOf(user("a")), createUnseenWatermark(emptyList())))
    }

    @Test
    fun `rows after the last known block are counted - the anchor and older are not`() {
        val watermark = createUnseenWatermark(listOf(user("u-1"), agent("a-1")))
        // Two new rows: one user row and one agent row after it.
        assertEquals(
            2,
            countUnseenBlocks(listOf(user("u-1"), agent("a-1"), user("u-2"), agent("a-2")), watermark),
        )
        // Prepended history lands before the anchor: free.
        assertEquals(
            2,
            countUnseenBlocks(listOf(agent("older"), user("u-1"), agent("a-1"), user("u-2"), agent("a-2")), watermark),
        )
        // Nothing after the anchor: nothing new.
        assertEquals(0, countUnseenBlocks(listOf(user("u-1"), agent("a-1")), watermark))
    }

    @Test
    fun `adjacent assistant blocks join the card above - one row, not three`() {
        val watermark = createUnseenWatermark(listOf(user("u-1")))
        // The anchor is the user row: reasoning + text + a tool call are one card.
        assertEquals(1, countUnseenBlocks(listOf(user("u-1"), agent("a-1"), agent("a-2"), tool("t-1")), watermark))
        // A card after the seen assistant card continues it (web: the runtime
        // joins consecutive assistant blocks): still no new row.
        val assistantAnchor = createUnseenWatermark(listOf(user("u-1"), agent("a-1")))
        assertEquals(0, countUnseenBlocks(listOf(user("u-1"), agent("a-1"), agent("a-2")), assistantAnchor))
        // A user row breaks the run: it and the assistant after it are new rows.
        assertEquals(2, countUnseenBlocks(listOf(user("u-1"), agent("a-1"), user("u-2"), agent("a-3")), assistantAnchor))
    }

    @Test
    fun `the user's own echo is not new content - the watermark knows the localId`() {
        // The optimistic row (id = localId) is replaced by the stored row under a new id.
        val watermark = createUnseenWatermark(listOf(agent("a-0"), user("l-1", localId = "l-1")))
        assertEquals(0, countUnseenBlocks(listOf(agent("a-0"), user("srv-9", localId = "l-1")), watermark))
        // Without the localId in the watermark, the same echo reads as new — the ids differ.
        assertEquals(1, countUnseenBlocks(listOf(agent("a-0"), user("srv-9")), watermark))
    }

    @Test
    fun `a tool group matches by its boundary members - absorption is not new content`() {
        // A lone tool-call was seen; the second eligible tool arrives and
        // absorbs it into a group whose id nobody has seen.
        val watermark = createUnseenWatermark(listOf(user("u-1"), tool("t-1")))
        val grouped = listOf(user("u-1"), group("tool-group:t-1:t-2", tool("t-1"), tool("t-2")))
        assertEquals(0, countUnseenBlocks(grouped, watermark), "the group absorbs the seen member: no new row for it")
    }

    @Test
    fun `a watermark that knows a group also knows its members`() {
        val grouped = listOf(user("u-1"), group("tool-group:t-1:t-2", tool("t-1"), tool("t-2")))
        val watermark = createUnseenWatermark(grouped)
        // A display-mode switch replaces the group with standalone calls.
        assertEquals(0, countUnseenBlocks(listOf(user("u-1"), tool("t-1"), tool("t-2")), watermark))
    }

    @Test
    fun `every seen block trimmed out of the window counts nothing`() {
        val watermark = createUnseenWatermark(listOf(user("u-1"), agent("a-1")))
        // The reader scrolled far enough back that the window no longer holds
        // anything they had seen: report nothing rather than "all new".
        assertEquals(0, countUnseenBlocks(listOf(agent("a-9"), agent("a-10")), watermark))
    }

    @Test
    fun `the roles the rows are counted by are the thread's`() {
        assertEquals("user", visibleBlockRole(user("u")))
        assertEquals("assistant", visibleBlockRole(agent("a")))
        assertEquals("assistant", visibleBlockRole(tool("t")))
        assertEquals("assistant", visibleBlockRole(group("g", tool("t"))))
    }

    @Test
    fun `the cap is a display concern - the count itself is exact`() {
        val watermark = createUnseenWatermark(listOf(user("u-1")))
        val blocks = listOf(user("u-1")) + (1..150).map { user("u-new-${it}") }
        assertEquals(150, countUnseenBlocks(blocks, watermark))
    }
}
