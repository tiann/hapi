package app.hapi.protocol.chat

import java.util.IdentityHashMap

// Plan proposals are decisions the user acts on, not intermediate work.
private val PLAN_PROPOSAL_TOOL_NAMES = setOf("exitplanmode", "cursorcreateplan")

private fun isUserRoundBoundary(block: ChatBlock): Boolean =
    block is UserTextBlock || (block is CliOutputBlock && block.source == "user")

private fun hasPendingPermission(block: ToolCallBlock): Boolean {
    if (block.tool.permission?.status == "pending") return true
    return block.children.any { it is ToolCallBlock && hasPendingPermission(it) }
}

private fun isConciseVisibleTool(block: ToolCallBlock): Boolean {
    if (isInteractiveToolBlock(block)) return true
    if (normalizeToolIdentifier(block.tool.name) in PLAN_PROPOSAL_TOOL_NAMES) return true
    // User-initiated Codex shell commands are user input, not agent activity.
    if (getInputStringAny(block.tool.input, listOf("command_source", "commandSource"))?.lowercase() == "usershell") return true
    // A subagent waiting on approval must stay reachable from the main thread.
    return hasPendingPermission(block)
}

private fun isConciseVisibleEvent(event: AgentEvent): Boolean = when (event.type) {
    "error", "message", "limit-reached", "recap", "thread-goal-updated", "thread-goal-cleared" -> true
    // Only the terminal failure matters; retries are transient noise.
    "api-error" -> {
        val retryAttempt = asNumber(event.raw["retryAttempt"])
        val maxRetries = asNumber(event.raw["maxRetries"])
        retryAttempt != null && maxRetries != null && maxRetries > 0 && retryAttempt >= maxRetries
    }
    else -> false
}

/** The same block with another round summary — a new instance: the canonical list's blocks are never written to. */
private fun ChatBlock.withRoundSummary(summary: RoundSummary?): ChatBlock = when (this) {
    is AgentTextBlock -> AgentTextBlock(id, localId, createdAt, invokedAt, durationMs, usage, model, summary, text, meta)
    is AgentReasoningBlock -> AgentReasoningBlock(id, localId, createdAt, invokedAt, durationMs, usage, model, summary, text, meta)
    is CodexReviewBlock -> CodexReviewBlock(id, localId, createdAt, invokedAt, durationMs, usage, model, summary, review, meta)
    is CliOutputBlock -> CliOutputBlock(id, localId, createdAt, invokedAt, durationMs, usage, model, summary, text, source, meta)
    is GeneratedImageBlock -> GeneratedImageBlock(id, localId, createdAt, invokedAt, imageId, fileName, mimeType, source, summary, meta)
    is ToolCallBlock -> ToolCallBlock(id, localId, createdAt, invokedAt, durationMs, usage, model, summary, tool, children, meta)
    else -> this
}

// Projection must preserve metadata within the original runtime response group,
// even when a hidden event would otherwise join two visible assistant runs.
private fun preserveRoundSummaries(round: List<ChatBlock>, output: MutableList<ChatBlock>, start: Int) {
    val kept = IdentityHashMap<ChatBlock, Int>()
    for (index in start until output.size) kept[output[index]] = index
    for (group in getAssistantResponseGroups(round)) {
        val sources = group.blocks.filter { roundSummaryOf(it) != null }
        // Never choose between carriers or invent a reply without a target.
        if (sources.size != 1 || kept.containsKey(sources[0]) || !hasUnambiguousResponseOwner(group)) continue
        val target = group.blocks.firstOrNull { kept.containsKey(it) } ?: continue
        val index = kept[target] ?: continue
        output[index] = target.withRoundSummary(roundSummaryOf(sources[0]))
    }
}

private fun filterRound(round: List<ChatBlock>, output: MutableList<ChatBlock>) {
    // Agent text after the round's last tool call or reasoning is the reply;
    // text before it is narration of the work in progress.
    var lastWorkIndex = -1
    for (index in round.indices.reversed()) {
        val kind = round[index].kind
        if (kind == "tool-call" || kind == "agent-reasoning") {
            lastWorkIndex = index
            break
        }
    }

    val outputStart = output.size
    round.forEachIndexed { index, block ->
        when (block.kind) {
            "agent-text" -> if (index > lastWorkIndex) output.add(block)
            "agent-reasoning" -> Unit
            "tool-call" -> if (isConciseVisibleTool(block as ToolCallBlock)) output.add(block)
            "agent-event" -> if (isConciseVisibleEvent((block as AgentEventBlock).event)) output.add(block)
            else -> output.add(block)
        }
    }
    preserveRoundSummaries(round, output, outputStart)
}

/**
 * Port of web `chat/conciseView.ts`'s `filterConciseChatBlocks`.
 *
 * Concise view: keep what the user said and what the agent finally answered,
 * and drop the work in between (tool calls, reasoning, progress narration,
 * status events). Blocks that need the user's attention — pending
 * permissions, questions, plan proposals, errors — always stay visible.
 *
 * A round is everything between two user inputs; while a round is still
 * running, its latest trailing text reads as live progress and is replaced
 * once the agent moves on to the next tool call.
 *
 * The blocks that stay are the very instances of [blocks] (a reply that takes
 * over a hidden block's round summary is a copy), so the caller's canonical
 * list is left as it was.
 */
fun filterConciseChatBlocks(blocks: List<ChatBlock>): List<ChatBlock> {
    val output = ArrayList<ChatBlock>()
    var round = ArrayList<ChatBlock>()
    for (block in blocks) {
        if (isUserRoundBoundary(block)) {
            filterRound(round, output)
            round = ArrayList()
            output.add(block)
            continue
        }
        round.add(block)
    }
    filterRound(round, output)
    return output
}
