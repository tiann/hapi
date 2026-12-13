package app.hapi.protocol.chat

import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Test

/**
 * The web's `groupingMode` (from its tool-card display setting) decides which
 * tools group and under which family (`getGroupingFamily` in `toolGroups.ts`).
 */
class ToolGroupingModeTest {
    private fun tool(id: String, name: String, input: JsonObject? = null) = ToolCallBlock(
        id = id,
        localId = null,
        createdAt = 0,
        invokedAt = null,
        durationMs = null,
        usage = null,
        model = null,
        roundSummary = null,
        tool = ChatToolCall(id = id, name = name, state = "completed", input = input, createdAt = 0, description = null),
        children = emptyList(),
        meta = null,
    )

    /** Codex's `CodexBash` with the actions of a read: an exploration command. */
    private fun exploration(id: String) = tool(
        id, "CodexBash",
        JsonObject(
            mapOf(
                "command" to JsonPrimitive("cat package.json"),
                "command_actions" to JsonArray(
                    listOf(
                        JsonObject(
                            mapOf(
                                "type" to JsonPrimitive("read"),
                                "command" to JsonPrimitive("cat package.json"),
                                "name" to JsonPrimitive("package.json"),
                                "path" to JsonPrimitive("/repo/package.json"),
                            ),
                        ),
                    ),
                ),
            ),
        ),
    )

    private fun read(id: String) = tool(id, "Read", JsonObject(mapOf("file_path" to JsonPrimitive("/repo/$id.ts"))))

    private fun visible(blocks: List<ToolCallBlock>, mode: String, collapsed: Boolean? = null) = buildVisibleChatBlocks(
        blocks, ToolGroupingOptions(hasMoreMessages = false, codexExplorationCollapsed = collapsed, groupingMode = mode),
    )

    @Test fun `grouped, the web's default, puts exploration commands in ordinary groups`() {
        val group = visible(listOf(exploration("a"), exploration("b")), "grouped").single() as ToolGroupBlock
        assertEquals("default", group.presentationMode)
        assertEquals(listOf("a", "b"), group.tools.map { it.id })
        assertFalse(group.defaultOpen, "an ordinary group starts folded, whatever the exploration setting says")
        // One exploration command on its own is no group.
        assertEquals(1, visible(listOf(exploration("a")), "grouped").size)
        assertTrue(visible(listOf(exploration("a")), "grouped").single() is ToolCallBlock)
    }

    @Test fun `classified groups the exploration commands only`() {
        val group = visible(listOf(exploration("a"), exploration("b")), "classified").single() as ToolGroupBlock
        assertEquals("codex-exploration", group.presentationMode)
        assertFalse(group.defaultOpen)
        assertTrue((visible(listOf(exploration("a"), exploration("b")), "classified", collapsed = false).single() as ToolGroupBlock).defaultOpen)
        // Every other tool stands on its own.
        val reads = visible(listOf(read("r1"), read("r2")), "classified")
        assertEquals(2, reads.size)
        assertTrue(reads.all { it is ToolCallBlock })
        // …and a Codex command that does not say what it did.
        val plain = tool("c", "CodexBash", JsonObject(mapOf("command" to JsonPrimitive("bun test"))))
        assertTrue(visible(listOf(plain, read("r1")), "classified").all { it is ToolCallBlock })
    }

    @Test fun `legacy keeps the exploration family beside ordinary groups`() {
        val explorationGroup = visible(listOf(exploration("a"), exploration("b")), "legacy").single() as ToolGroupBlock
        assertEquals("codex-exploration", explorationGroup.presentationMode)
        val group = visible(listOf(read("r1"), read("r2")), "legacy").single() as ToolGroupBlock
        assertEquals("default", group.presentationMode)
        // The default for callers that do not name a mode.
        val implicit = buildVisibleChatBlocks(listOf(read("r1"), read("r2")), ToolGroupingOptions(hasMoreMessages = false)).single() as ToolGroupBlock
        assertEquals("default", implicit.presentationMode)
    }

    @Test fun `a display-mode switch drops the previous groups' id cache but keeps the boundary ids addressable`() {
        val reads = listOf(read("r1"), read("r2"))
        val grouped = visible(reads, "grouped").single() as ToolGroupBlock
        val groupedId = grouped.id

        // Same mode: the cache is honored — the group keeps its id.
        val sameMode = buildVisibleChatBlocks(
            reads,
            ToolGroupingOptions(hasMoreMessages = false, previousGroups = listOf(grouped), previousGroupingMode = "grouped", groupingMode = "grouped"),
        ).single() as ToolGroupBlock
        assertEquals(groupedId, sameMode.id)

        // A switch to `classified`: the ordinary tools stand alone and no old
        // group id is reused — the split the reader must not mistake for the
        // layout they saw. The member tool ids stay exactly what they were,
        // so locate targets and unseen anchors still resolve.
        val classified = buildVisibleChatBlocks(
            reads,
            ToolGroupingOptions(hasMoreMessages = false, previousGroups = listOf(grouped), previousGroupingMode = "grouped", groupingMode = "classified"),
        )
        assertEquals(2, classified.size)
        assertTrue(classified.all { it is ToolCallBlock })
        assertEquals(listOf("r1", "r2"), classified.map { (it as ToolCallBlock).id })

        // No recorded mode (a caller predating the setting): the cache is
        // trusted, as it always was.
        val unguarded = buildVisibleChatBlocks(
            reads,
            ToolGroupingOptions(hasMoreMessages = false, previousGroups = listOf(grouped), groupingMode = "grouped"),
        ).single() as ToolGroupBlock
        assertEquals(groupedId, unguarded.id)
    }
}
