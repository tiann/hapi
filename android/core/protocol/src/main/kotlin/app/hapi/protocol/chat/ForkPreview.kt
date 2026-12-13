package app.hapi.protocol.chat

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.ForkPreviewCounts
import app.hapi.protocol.wire.ForkPreviewResponse

/** Compacted preview turn (`web/src/lib/forkPreview.ts`). */
data class ForkPreviewTurn(
    /** `'user' | 'assistant'`. */
    val role: String,
    val text: String,
)

/** Shaped fork-preview state for `ForkPreviewDialog`. */
data class ForkPreviewView(
    /** `'current' | 'message' | 'latestCompleted' | 'rewind'`. */
    val kind: String,
    /** Compact text turns copied into the new session (above the fork point). */
    val keptTurns: List<ForkPreviewTurn>,
    /** Text of the first row beyond the fork cut; null when nothing is excluded. */
    val boundaryText: String?,
    /** `rewind` only: compact text turns the source would delete, starting AFTER the boundary row. */
    val excludedTurns: List<ForkPreviewTurn>,
    /** True when the preview omits copied content (hub window or non-text rows). */
    val prefixTruncated: Boolean,
    /** `rewind` only: true when more rows would be deleted than shown. */
    val excludedTruncated: Boolean,
    /** `rewind` only: deleted rows beyond the previewed window. */
    val excludedHidden: Int,
    val counts: ForkPreviewCounts,
)

private const val MAX_KEPT_TURNS = 3
private const val MAX_TURN_CHARS = 240
private val WHITESPACE = Regex("\\s+")

private fun truncateTurnText(text: String): String {
    val collapsed = text.replace(WHITESPACE, " ").trim()
    return if (collapsed.length > MAX_TURN_CHARS) "${collapsed.take(MAX_TURN_CHARS)}…" else collapsed
}

private fun blockPreviewText(block: VisibleChatBlock): ForkPreviewTurn? {
    val role = visibleBlockRole(block)
    if (role == "system") return null
    val rawText = when (block) {
        is UserTextBlock -> {
            // Attachment-only messages have empty text; surface filenames so they are not dropped.
            val attachments = block.attachments?.map { it.filename }?.filter { it.isNotBlank() }?.joinToString(", ")
            listOfNotNull(block.text.takeIf { it.isNotBlank() }, attachments?.takeIf { it.isNotBlank() })
                .joinToString(" ")
        }
        is AgentTextBlock -> block.text
        is CliOutputBlock -> block.text
        else -> null
    }
    if (rawText.isNullOrBlank()) return null
    return ForkPreviewTurn(role = role, text = rawText)
}

private fun rowsToBlocks(rows: List<DecryptedMessage>): List<VisibleChatBlock> {
    if (rows.isEmpty()) return emptyList()
    val normalized = rows.mapNotNull(::normalizeDecryptedMessage)
    val reduced = reduceChatBlocks(normalized, agentState = null)
    return buildVisibleChatBlocks(reduced.blocks, ToolGroupingOptions(hasMoreMessages = false))
}

private fun compactTurns(blocks: List<VisibleChatBlock>): Pair<List<ForkPreviewTurn>, Boolean> {
    val turns = mutableListOf<ForkPreviewTurn>()
    var incomplete = false
    for (block in blocks) {
        val entry = blockPreviewText(block)
        if (entry == null) {
            if (block !is AgentEventBlock) incomplete = true
            continue
        }
        val prev = turns.lastOrNull()
        if (prev != null && prev.role == entry.role) {
            turns[turns.lastIndex] = prev.copy(text = truncateTurnText("${prev.text} ${entry.text}"))
        } else {
            turns += ForkPreviewTurn(role = entry.role, text = truncateTurnText(entry.text))
        }
    }
    return turns to incomplete
}

/**
 * Shape a hub fork-preview answer for display (`web/src/lib/forkPreview.ts`).
 * The hub owns every boundary rule; this only compacts the returned rows into
 * previewable text and keeps the truncation flags honest.
 */
fun buildForkPreviewView(response: ForkPreviewResponse): ForkPreviewView {
    val keptBlocks = rowsToBlocks(response.keptTail)
    val (allKeptTurns, keptIncomplete) = compactTurns(keptBlocks)
    val keptTurns = allKeptTurns.takeLast(MAX_KEPT_TURNS)
    // The boundary row (always excluded[0]) is quoted once in the boundary box;
    // the rewind removed list starts after it so the boundary message, which
    // the source keeps, is never rendered as a deleted row too.
    val boundaryText = compactTurns(rowsToBlocks(response.excluded.take(1)))
        .first.firstOrNull()?.text
    val removedRows = if (response.mode == "rewind") response.excluded.drop(1) else emptyList()
    val (excludedTurns, _) = compactTurns(rowsToBlocks(removedRows))
    return ForkPreviewView(
        kind = response.mode,
        keptTurns = keptTurns,
        boundaryText = boundaryText,
        excludedTurns = excludedTurns,
        prefixTruncated = keptIncomplete ||
            allKeptTurns.size > keptTurns.size ||
            response.counts.kept > response.keptTail.size,
        excludedTruncated = response.mode == "rewind" &&
            response.counts.excluded > response.excluded.size,
        excludedHidden = maxOf(0, response.counts.excluded - response.excluded.size),
        counts = response.counts,
    )
}
