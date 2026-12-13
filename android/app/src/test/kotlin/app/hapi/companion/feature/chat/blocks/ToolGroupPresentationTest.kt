package app.hapi.companion.feature.chat.blocks

import android.content.res.Resources
import app.hapi.companion.R
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupingOptions
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.chat.buildVisibleChatBlocks
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.RuntimeEnvironment
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * What a group card is called and what its detail line says (the web's
 * `groupedPresentation.ts`), and how long a group took (`getToolGroupTiming`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ToolGroupPresentationTest {
    private val res: Resources = RuntimeEnvironment.getApplication().resources
    private var next = 0

    private fun s(value: String) = JsonPrimitive(value)

    private fun tool(name: String, input: JsonObject, description: String? = null): ToolCallBlock = ToolCallBlock(
        id = "t${next++}", localId = null, createdAt = 1_000, invokedAt = null,
        durationMs = null, usage = null, model = null, roundSummary = null,
        tool = ChatToolCall(id = "c${next++}", name = name, state = ToolState.COMPLETED, input = input, createdAt = 1_000L, description = description),
        children = emptyList(), meta = null,
    )

    /** The same tool again under another id: a group needs two. */
    private fun again(block: ToolCallBlock) = ToolCallBlock(
        id = block.id + "-again", localId = null, createdAt = block.createdAt, invokedAt = null,
        tool = block.tool.copy(id = block.tool.id + "-again"), children = emptyList(), meta = null,
    )

    private fun group(vararg tools: ToolCallBlock, mode: String = "grouped"): ToolGroupBlock = buildVisibleChatBlocks(
        tools.toList(), ToolGroupingOptions(hasMoreMessages = false, groupingMode = mode),
    ).filterIsInstance<ToolGroupBlock>().single()

    private fun title(vararg tools: ToolCallBlock) = groupHeaderTitle(group(*tools), res)
    private fun subtitle(vararg tools: ToolCallBlock) = groupHeaderSubtitle(group(*tools), res)

    private fun exploration(): ToolCallBlock = tool(
        "CodexBash",
        JsonObject(
            mapOf(
                "command" to s("cat package.json"),
                "command_actions" to JsonArray(
                    listOf(
                        JsonObject(
                            mapOf(
                                "type" to s("read"), "command" to s("cat package.json"),
                                "name" to s("package.json"), "path" to s("/repo/package.json"),
                            ),
                        ),
                    ),
                ),
            ),
        ),
    )

    @Test fun `a group of reads is called by the file it inspected`() {
        val first = tool("Read", JsonObject(mapOf("file_path" to s("/repo/web/src/chat/reducer.ts"))))
        val second = tool("Read", JsonObject(mapOf("file_path" to s("/repo/web/src/chat/window.ts"))))
        assertEquals(res.getString(R.string.chat_group_inspect_target, "reducer.ts"), title(first, second))
        assertEquals(res.getQuantityString(R.plurals.chat_group_reads, 2, 2), subtitle(first, second))
    }

    @Test fun `what a tool says it did names the group before any path does`() {
        val said = tool("CodexBash", JsonObject(mapOf("command" to s("cat package.json"))), description = "Inspect package.json")
        val quiet = tool("CodexBash", JsonObject(mapOf("command" to s("cat package.json"))))
        assertEquals("Inspect package.json", title(said, quiet))
    }

    @Test fun `a label that looks like a secret is no title`() {
        assertNull(safeGroupedLabelValue("token=abcdefghij1234567890"))
        assertNull(safeGroupedLabelValue("sk-abcDefGhiJklMnoPqrStUvWx"))
        assertNull(safeGroupedLabelValue("Bearer eyJhbGciOiJIUzI1NiJ9"))
        assertEquals("plain words", safeGroupedLabelValue(" plain   words "))
        // …so the group is called by its file instead.
        val secret = tool("Read", JsonObject(mapOf("file_path" to s("/repo/.env"))), description = "token=abcdefghij1234567890")
        assertEquals(res.getString(R.string.chat_group_inspect_target, ".env"), title(secret, again(secret)))
    }

    @Test fun `a label is cut to 72 characters on one line`() {
        val words = "ab ".repeat(60)
        assertEquals(words.trim().take(71) + "…", safeGroupedLabelValue(words))
        assertEquals(72, safeGroupedLabelValue(words)!!.length)
        assertEquals("ab ".repeat(24).trim(), safeGroupedLabelValue("ab ".repeat(24)))
        // A long unbroken run of characters is what a key looks like.
        assertNull(safeGroupedLabelValue("x".repeat(100)))
        assertEquals("a b", safeGroupedLabelValue("a\n\tb"))
        assertNull(safeGroupedLabelValue(null))
    }

    @Test fun `searches and safe project commands are named by what they ran`() {
        val search = tool("Grep", JsonObject(mapOf("pattern" to s("tailRevision"))))
        assertEquals(res.getString(R.string.chat_group_search_target, "tailRevision"), title(search, again(search)))
        // The command is split on its spaces, quotes or no quotes, as on the web.
        val shellSearch = tool("Bash", JsonObject(mapOf("command" to s("rg --files -g '*.kt' 'tailRevision'"))))
        assertEquals(res.getString(R.string.chat_group_search_target, "tailRevision"), title(shellSearch, again(shellSearch)))
        val quotedTwo = tool("Bash", JsonObject(mapOf("command" to s("rg \"session window\""))))
        assertEquals(res.getString(R.string.chat_group_search_target, "session"), title(quotedTwo, again(quotedTwo)))
        val inspected = tool("Bash", JsonObject(mapOf("command" to s("sed -n 1,40p README.md"))))
        assertEquals(res.getString(R.string.chat_group_inspect_target, "README.md"), title(inspected, again(inspected)))
        val run = tool("Bash", JsonObject(mapOf("command" to s("bun run test:unit"))))
        assertEquals(res.getString(R.string.chat_group_run_target, "bun run test:unit"), title(run, again(run)))
    }

    @Test fun `any other command names the group by what it was, with its count`() {
        val other = tool("Bash", JsonObject(mapOf("command" to s("rm -rf build"))))
        assertEquals(res.getString(R.string.chat_group_run_commands), title(other, again(other)))
        assertEquals(res.getQuantityString(R.plurals.chat_group_commands, 2, 2), subtitle(other, again(other)))
    }

    @Test fun `a group of anything else is tool activity`() {
        val unknown = tool("read_image", JsonObject(emptyMap()))
        assertEquals(res.getString(R.string.chat_group_title), title(unknown, again(unknown)))
        // The "other" count only comes once something else was counted.
        assertNull(subtitle(unknown, again(unknown)))
        val read = tool("Read", JsonObject(mapOf("file_path" to s("/repo/a.ts"))))
        assertEquals(
            listOf(res.getQuantityString(R.plurals.chat_group_reads, 1, 1), res.getQuantityString(R.plurals.chat_group_other_tools, 1, 1)).joinToString(" · "),
            subtitle(unknown, read),
        )
    }

    @Test fun `the detail line counts commands, searches, reads, edits and web calls in that order`() {
        val block = group(
            tool("Read", JsonObject(mapOf("file_path" to s("/repo/a.ts")))),
            tool("Grep", JsonObject(mapOf("pattern" to s("x")))),
            tool("Bash", JsonObject(mapOf("command" to s("bun test")))),
            tool("Edit", JsonObject(mapOf("file_path" to s("/repo/a.ts")))),
            tool("WebFetch", JsonObject(mapOf("url" to s("https://example.com")))),
            tool("read_image", JsonObject(emptyMap())),
        )
        assertEquals(
            listOf(
                R.plurals.chat_group_commands, R.plurals.chat_group_searches, R.plurals.chat_group_reads,
                R.plurals.chat_group_edits, R.plurals.chat_group_web_requests, R.plurals.chat_group_other_tools,
            ).mapIndexed { i, id -> res.getQuantityString(id, 1, 1) }.joinToString(" · "),
            groupHeaderSubtitle(block, res),
        )
    }

    @Test fun `the reasoning line before the group is its title`() {
        val blocks = buildVisibleChatBlocks(
            listOf(
                tool("CodexReasoning", JsonObject(mapOf("title" to s("Looking around")))),
                tool("Read", JsonObject(mapOf("file_path" to s("/repo/a.ts")))),
                tool("Read", JsonObject(mapOf("file_path" to s("/repo/b.ts")))),
            ),
            ToolGroupingOptions(hasMoreMessages = false, groupingMode = "grouped"),
        )
        assertEquals("Looking around", groupHeaderTitle(blocks.filterIsInstance<ToolGroupBlock>().single(), res))
    }

    @Test fun `an exploration group is exploring while one runs, explored once all are done`() {
        val done = group(exploration(), exploration(), mode = "classified")
        assertEquals("codex-exploration", done.presentationMode)
        assertEquals(res.getString(R.string.chat_group_explored), groupHeaderTitle(done, res))
        assertNull(groupHeaderSubtitle(done, res))
        done.tools.last().tool = done.tools.last().tool.copy(state = ToolState.RUNNING)
        assertEquals(res.getString(R.string.chat_group_exploring), groupHeaderTitle(done, res))
    }

    private fun timed(id: String, state: String, startedAt: Double?, completedAt: Double?, createdAt: Double = 10.0) = ToolCallBlock(
        id = id, localId = null, createdAt = createdAt.toLong(), invokedAt = null,
        tool = ChatToolCall(
            id = id, name = "Read", state = state, input = null, createdAt = createdAt.toLong(),
            startedAt = startedAt, completedAt = completedAt, description = null,
        ),
        children = emptyList(), meta = null,
    )

    @Test fun `a group's time runs from its earliest start to its latest end`() {
        val a = timed("a", ToolState.COMPLETED, startedAt = 1_000.0, completedAt = 2_600.0)
        val b = timed("b", ToolState.COMPLETED, startedAt = 1_200.0, completedAt = 3_000.0)
        assertEquals(2_000L, toolGroupTimingMs(listOf(a, b), nowMs = 99_999))
        val running = timed("c", ToolState.RUNNING, startedAt = 1_100.0, completedAt = null)
        assertEquals(9_000L, toolGroupTimingMs(listOf(a, running), nowMs = 10_000), "from the earliest start there is")
        // A tool still waiting on the model is no start, whatever time it was created at.
        assertEquals(8_900L, toolGroupTimingMs(listOf(running, timed("d", ToolState.PENDING, null, null, createdAt = 500.0)), nowMs = 10_000))
    }

    @Test fun `a group has no time until every tool has finished or one runs`() {
        val a = timed("a", ToolState.COMPLETED, startedAt = 1_000.0, completedAt = 2_600.0)
        val pending = timed("d", ToolState.PENDING, startedAt = null, completedAt = null)
        assertNull(toolGroupTimingMs(listOf(a, pending), nowMs = 10_000), "one still waiting on the model: no end yet")
        assertNull(toolGroupTimingMs(listOf(pending), nowMs = 10_000))
        assertNull(toolGroupTimingMs(emptyList(), nowMs = 10_000))
    }
}
