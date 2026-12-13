package app.hapi.companion.feature.chat

import app.hapi.companion.feature.chat.blocks.SubagentPeekProjection
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.ReduceChatBlocksResult
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupingOptions
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.buildVisibleChatBlocks
import app.hapi.protocol.chat.filterConciseChatBlocks
import app.hapi.protocol.chat.reduceChatBlocks
import app.hapi.protocol.wire.AgentState

/** Last-value memos owned by one ChatViewModel pipeline collector; no lifecycle state is cached here. */
internal class ChatTimelineMemo(private val now: () -> Long = System::currentTimeMillis) {
    private class Reduction(
        val messages: List<NormalizedMessage>,
        val agentState: AgentState?,
        val epoch: Long?,
        val result: ReduceChatBlocksResult,
    )

    private data class Visibility(
        val concise: Boolean,
        val groupingMode: String,
        val hasMore: Boolean,
        val explorationCollapsed: Boolean?,
    )

    private class Grouping(
        val reduced: ReduceChatBlocksResult,
        val visibility: Visibility,
        val blocks: List<VisibleChatBlock>,
        val groups: List<ToolGroupBlock>,
    )

    private class Presentation(
        val source: List<VisibleChatBlock>,
        val detailedTerminal: Boolean,
        val blocks: List<VisibleChatBlock>,
    )

    private var reduction: Reduction? = null
    private var grouping: Grouping? = null
    private var presentation: Presentation? = null
    private val transcriptProjection = TranscriptProjection()
    private val subagentPeeks = SubagentPeekProjection()

    fun reduce(
        normalization: ChatWindowNormalization.Result,
        agentState: AgentState?,
        epoch: Long?,
    ): ReduceChatBlocksResult {
        val messages = normalization.messages
        reduction?.let { cached ->
            if (cached.messages === messages && cached.epoch == epoch && equivalent(cached.agentState, agentState)) {
                return cached.result
            }
        }
        // Reduction mutates only the freshly constructed block tree, not its normalized inputs.
        // A synthesized permission may read wall time (including for the oldest-row cutoff).
        // Keep its old per-pass behavior rather than freezing that timestamp on a cache hit.
        var usedClock = false
        val result = reduceChatBlocks(messages, agentState, now = {
            usedClock = true
            now()
        })
        reduction = if (usedClock) null else Reduction(messages, agentState, epoch, result)
        return result
    }

    fun group(
        reduced: ReduceChatBlocksResult,
        concise: Boolean,
        groupingMode: String,
        hasMore: Boolean,
        explorationCollapsed: Boolean,
    ): List<VisibleChatBlock> {
        val visibility = Visibility(concise, groupingMode, hasMore, explorationCollapsed.takeUnless { groupingMode == "grouped" })
        val previous = grouping
        if (previous != null && previous.reduced === reduced && previous.visibility == visibility) return previous.blocks

        val thread = if (concise) filterConciseChatBlocks(reduced.blocks) else reduced.blocks
        val blocks = buildVisibleChatBlocks(
            withoutEmptyReasoning(thread),
            ToolGroupingOptions(
                hasMoreMessages = hasMore,
                previousGroups = previous?.groups.orEmpty(),
                previousGroupingMode = previous?.visibility?.groupingMode,
                groupingMode = groupingMode,
                codexExplorationCollapsed = visibility.explorationCollapsed,
            ),
        )
        // Only group IDs are carried over on a miss; membership and summaries always use the new tree.
        grouping = Grouping(reduced, visibility, blocks, blocks.filterIsInstance<ToolGroupBlock>())
        return blocks
    }

    fun transcript(blocks: List<VisibleChatBlock>, detailedTerminal: Boolean): List<VisibleChatBlock> {
        presentation?.let { cached ->
            if (cached.source === blocks && cached.detailedTerminal == detailedTerminal) return cached.blocks
        }
        val projected = subagentPeeks.project(transcriptProjection.project(blocks, detailedTerminal))
        presentation = Presentation(blocks, detailedTerminal, projected)
        return projected
    }

    private fun equivalent(left: AgentState?, right: AgentState?): Boolean =
        left === right || (left == right && sameKeyOrder(left?.requests, right?.requests) &&
            sameKeyOrder(left?.completedRequests, right?.completedRequests))

    // getPermissions walks the maps in order. Synthesized cards follow that order, and requests
    // correlated to the same toolCallId can overwrite one another. Map.equals alone ignores it.
    private fun sameKeyOrder(left: Map<String, *>?, right: Map<String, *>?): Boolean {
        if (left === right) return true
        if (left == null || right == null || left.size != right.size) return false
        val keys = right.keys.iterator()
        return left.keys.all { it == keys.next() }
    }
}

/** Blank reasoning is presentation-only; don't write filtered children into the cached reducer tree. */
private fun withoutEmptyReasoning(blocks: List<ChatBlock>): List<ChatBlock> {
    var filtered: MutableList<ChatBlock>? = null
    for ((index, block) in blocks.withIndex()) {
        val next = when {
            block is AgentReasoningBlock && block.text.isBlank() -> null
            block is ToolCallBlock && block.children.isNotEmpty() -> {
                val children = withoutEmptyReasoning(block.children)
                if (children === block.children) block else ToolCallBlock(
                    block.id, block.localId, block.createdAt, block.invokedAt,
                    block.durationMs, block.usage, block.model, block.roundSummary,
                    block.tool, children, block.meta,
                )
            }
            else -> block
        }
        if (filtered == null && next !== block) {
            filtered = ArrayList<ChatBlock>(blocks.size).apply { addAll(blocks.subList(0, index)) }
        }
        if (next != null) filtered?.add(next)
    }
    return filtered ?: blocks
}
