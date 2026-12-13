package app.hapi.protocol.chat

/**
 * Port of web `chat/responseGroups.ts`'s `AssistantResponseGroup`: what one
 * runtime response by the assistant holds — every block between the block
 * before it and the block after it. The concise view uses it to carry a
 * round's summary over to the reply it keeps (`ConciseView.kt`).
 */
class AssistantResponseGroup(
    /** The response's blocks, in order. */
    val blocks: List<ChatBlock>,
    /** The block right before the response (a user message, an event…), or null at the start of the list. */
    val before: ChatBlock?,
    /** The block that ended the response, or null when the response runs to the end of the list. */
    val after: ChatBlock?,
)

/**
 * Web `getAssistantResponseGroups`: the runs of assistant blocks in [blocks],
 * as the runtime laid them out — user text, user CLI output and agent events
 * end a run; nothing that projection hides later is consulted.
 */
fun getAssistantResponseGroups(blocks: List<ChatBlock>): List<AssistantResponseGroup> {
    val groups = ArrayList<AssistantResponseGroup>()
    var current: MutableList<ChatBlock>? = null
    var before: ChatBlock? = null
    for (block in blocks) {
        val inRun = block !is UserTextBlock && block !is AgentEventBlock && visibleBlockRole(block) == "assistant"
        if (inRun) {
            (current ?: ArrayList<ChatBlock>().also { current = it }).add(block)
        } else {
            current?.let { groups.add(AssistantResponseGroup(it, before, block)) }
            current = null
            before = block
        }
    }
    current?.let { groups.add(AssistantResponseGroup(it, before, null)) }
    return groups
}

/**
 * Web `hasUnambiguousResponseOwner`: every block of the response belongs to
 * one native turn (`meta.codexTurnId`) and at most one summary rides in it,
 * and that summary names no other turn. A response that could belong to two
 * turns is never given a summary that is not its own.
 */
fun hasUnambiguousResponseOwner(group: AssistantResponseGroup): Boolean {
    val owners = group.blocks.mapNotNull { asString(asObject(it.meta)?.get("codexTurnId")) }.toSet()
    val summaries = group.blocks.mapNotNull(::roundSummaryOf)
    return owners.size == 1 && summaries.size <= 1 && summaries.all { it.turnId == null || it.turnId in owners }
}
