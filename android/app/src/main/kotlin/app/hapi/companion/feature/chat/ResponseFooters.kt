package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.AggregatedAssistantMeta
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReview
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.NotifySummaryParser
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.hasMessageMetadataLabels
import app.hapi.protocol.chat.messageMetadataForBlock
import app.hapi.protocol.chat.visibleBlockRole
import app.hapi.companion.ui.components.CLIPBOARD_TEXT_LIMIT

/**
 * The action row closing one agent response (web `MessageActions` on an
 * assistant-ui card): copy, details and time, shown once under the LAST
 * block of each run of assistant-role blocks — runs are bounded by user
 * text, agent events and user-source CLI output, exactly like the web card
 * join and [app.hapi.protocol.chat.aggregateResponseGroups].
 *
 * @property copyText the run's prose (agent text, assistant CLI output, Codex
 *   review), each part trimmed and joined by a blank line; reasoning and
 *   tools are excluded (web `getAssistantCopyText`). Null when there is none.
 *   The join happens on first read and is cached: a footer rebuilt for every
 *   streaming revision of the run pays nothing until the copy is used.
 * @property hasCopyText whether the run has any copy part at all — answered
 *   from the parts, without joining them.
 * @property requiresExport whether copying this run would export instead of
 *   clip: the exact UTF-16 length the default join would produce, against the
 *   same threshold the copy button applies — answered without joining.
 * @property detailsBlock the block whose metadata the details dialog shows:
 *   the run's first block (which carries the group aggregate), or the first
 *   block with any usage labels when the first has none.
 * @property timestamp the run's latest activity (web `getResponseGroupTimestamps`).
 */
internal class ResponseFooter(
    val detailsBlock: VisibleChatBlock?,
    val timestamp: Long,
    private val source: CopySource,
) {
    /** The run's copy text as already written (tests and specimens hand it over eagerly). */
    constructor(copyText: String?, detailsBlock: VisibleChatBlock?, timestamp: Long) : this(
        detailsBlock, timestamp, CopySource.of(copyText),
    )

    val copyText: String? get() = source.text()

    fun copyChunks(): Sequence<String> = source.chunks()

    val hasCopyText: Boolean get() = source.hasText()

    /** Same rule as the copy button's export switch, without joining the parts. */
    val requiresExport: Boolean get() = source.joinedLength() > CLIPBOARD_TEXT_LIMIT

    /**
     * Identity of the run's copy parts: the memo reuses it while the parts are
     * unchanged, so the copy button's state survives a footer rebuild that
     * only moved its details or timestamp — as it survived the eager text's
     * unchanged source before.
     */
    val copyKey: Any get() = source

    /** A data-class-style copy: a given text replaces the run's lazy source. */
    fun copy(
        copyText: String?,
        detailsBlock: VisibleChatBlock? = this.detailsBlock,
        timestamp: Long = this.timestamp,
    ): ResponseFooter = ResponseFooter(copyText, detailsBlock, timestamp)

    /** Diagnostic only: never materializes the copy text (or leaks the reply into logs). */
    override fun toString(): String =
        "ResponseFooter(hasCopyText=$hasCopyText, timestamp=$timestamp)"
}

/**
 * The copy text of one run, kept as its parts until someone reads it:
 * [text] joins them on the first read and caches the result, so every footer
 * revision of the same parts reads that one instance, while [hasText]
 * answers whether there is anything to copy without joining. [joinedLength]
 * is the exact UTF-16 length the default join would produce — parts plus the
 * blank-line separators, accumulated while the parts are collected — so the
 * copy button's export threshold can be answered without joining either. A
 * streaming revision that is never copied never pays for the join at all.
 */
internal class CopySource(
    private val present: Boolean,
    private val length: Long,
    private val export: (() -> Sequence<String>)? = null,
    private val join: () -> String?,
) {
    private var cached = false
    private var value: String? = null

    fun hasText(): Boolean = present

    fun joinedLength(): Long = length

    fun chunks(): Sequence<String> = export?.invoke() ?: text()?.let { sequenceOf(it) }.orEmpty()

    @Synchronized fun text(): String? {
        if (present && !cached) {
            value = join()
            cached = true
        }
        return value
    }

    companion object {
        private val NONE = CopySource(present = false, length = 0) { null }

        /** The text as already written (tests and specimens hand it over eagerly). */
        fun of(text: String?): CopySource =
            if (text == null) NONE else CopySource(true, text.length.toLong()) { text }
    }
}

/** The web `getAssistantCopyText` join: trimmed parts separated by a blank line, null when none is left. */
private fun joinRunCopyText(parts: List<String>): String? = parts.joinToString("\n\n").ifEmpty { null }

/**
 * Footers keyed by the stable id of each run's last block.
 *
 * @param showSessionSummaryInChat the Display setting (web
 *   `showSessionSummaryInChat`): while it is off — the default — copy strips
 *   the agent's `AGENT_NOTIFY_SUMMARY` trailer, since the chat does not show
 *   that summary either; switched on, the copy is the reply exactly as it was
 *   written (web `getAssistantCopyText`'s `stripNotifySummary:
 *   !showSessionSummaryInChat`).
 */
internal fun buildResponseFooters(
    blocks: List<VisibleChatBlock>,
    aggregates: Map<String, AggregatedAssistantMeta>,
    showSessionSummaryInChat: Boolean = false,
): Map<String, ResponseFooter> = ResponseFooterMemo().build(blocks, aggregates, showSessionSummaryInChat)

/**
 * Retains only the last composed window, including reusable members of its live response.
 *
 * @param joinCopyText how one run's filtered copy parts become its copy text
 *   (web `getAssistantCopyText`'s blank-line join) — invoked only when a
 *   footer's copy text is first read, never per revision.
 */
internal class ResponseFooterMemo(
    private val stripSummaryFooter: (String) -> String = NotifySummaryParser::stripNotifySummaryFooter,
    private val joinCopyText: (List<String>) -> String? = ::joinRunCopyText,
) {
    private class CopyPart(val source: Any, val stripSummary: Boolean, val text: String?)
    private class Run(val parts: List<CopyPart>, val copy: CopySource, val footer: ResponseFooter)

    private var previousParts = emptyMap<String, CopyPart>()
    private var previousRuns = emptyMap<String, Run>()

    fun build(
        blocks: List<VisibleChatBlock>,
        aggregates: Map<String, AggregatedAssistantMeta>,
        showSessionSummaryInChat: Boolean,
    ): Map<String, ResponseFooter> {
        val nextParts = HashMap<String, CopyPart>()
        val nextRuns = HashMap<String, Run>()
        val footers = HashMap<String, ResponseFooter>()
        var parts = ArrayList<CopyPart>()
        var partsLength = 0L
        var lastId: String? = null
        var details: VisibleChatBlock? = null
        var timestamp = Long.MIN_VALUE

        fun flush() {
            val id = lastId ?: return
            val members = parts
            val previous = previousRuns[id]?.takeIf { it.parts == members }
            // The run's parts stay unjoined: an unchanged run reuses the
            // previous source (and its already-joined instance), a changed
            // one defers the join to the first read of its copy text. The
            // exact joined length — parts plus blank-line separators — was
            // accumulated with the parts, so the export threshold stays
            // answerable without the join.
            val joinedLength = if (members.isEmpty()) 0L else partsLength + 2L * (members.size - 1)
            val copy = previous?.copy ?: CopySource(
                present = members.isNotEmpty(),
                length = joinedLength,
                export = { sequence {
                    for ((index, part) in members.withIndex()) {
                        if (index > 0) yield("\n\n")
                        yield(checkNotNull(part.text))
                    }
                } },
            ) { joinCopyText(members.mapNotNull { it.text }) }
            val footer = previous?.footer?.takeIf { it.detailsBlock === details && it.timestamp == timestamp }
                ?: ResponseFooter(details, timestamp, copy)
            footers[id] = footer
            nextRuns[id] = if (previous != null && footer === previous.footer) previous else Run(members, copy, footer)
            parts = ArrayList()
            partsLength = 0L
            lastId = null
            details = null
            timestamp = Long.MIN_VALUE
        }

        for (block in blocks) {
            if (visibleBlockRole(block) != "assistant") {
                flush()
                continue
            }
            val id = block.stableId
            lastId = id
            val part = copyPart(block, previousParts[id], showSessionSummaryInChat)
            if (part != null) {
                nextParts[id] = part
                val text = part.text
                if (text != null) {
                    parts.add(part)
                    partsLength += text.length
                }
            }
            // Protocol block instances may be replaced or mutated. Keep the selected detail
            // pointing at the current block and read the current tool completion times.
            if (details == null && hasDetails(block, aggregates)) details = block
            timestamp = maxOf(timestamp, activityTimestamp(block))
        }
        flush()
        previousParts = nextParts
        previousRuns = nextRuns
        return footers
    }

    private fun copyPart(block: VisibleChatBlock, previous: CopyPart?, showSummary: Boolean): CopyPart? {
        val source = when (block) {
            is AgentTextBlock -> block.text
            is CliOutputBlock -> block.text
            is CodexReviewBlock -> block.review
            else -> return null
        }
        val stripSummary = block is AgentTextBlock && !showSummary
        if (previous != null && previous.source == source && previous.stripSummary == stripSummary) return previous
        // Snapshot review findings as well: do not use a protocol block or its list as a mutable key.
        val key = if (source is CodexReview) source.copy(findings = source.findings.toList()) else source
        val text = when (source) {
            is CodexReview -> formatCodexReviewText(source)
            is String -> if (stripSummary) stripSummaryFooter(source) else source
            else -> error("Unexpected footer copy source")
        }.trim().ifEmpty { null }
        return CopyPart(key, stripSummary, text)
    }
}

/** Port of web `formatCodexReviewText` (assistant-runtime.ts), the review card's copy text. */
internal fun formatCodexReviewText(review: CodexReview): String {
    val lines = mutableListOf("Codex review")
    review.overallCorrectness?.takeIf { it.isNotEmpty() }?.let { lines += "Overall: $it" }
    review.overallExplanation?.takeIf { it.isNotEmpty() }?.let { lines += listOf("", it) }
    if (review.findings.isNotEmpty()) {
        lines += listOf("", "Findings:")
        for (finding in review.findings) {
            val priority = finding.priority?.let { "[P${formatNumber(it)}] " }.orEmpty()
            val location = finding.filePath?.takeIf { it.isNotEmpty() }?.let { path ->
                val start = finding.lineStart
                val end = finding.lineEnd
                val range = when {
                    start == null -> ""
                    end != null && end != start -> ":${formatNumber(start)}-${formatNumber(end)}"
                    else -> ":${formatNumber(start)}"
                }
                " ($path$range)"
            }.orEmpty()
            lines += "- $priority${finding.title}$location"
            lines += "  ${finding.body}"
        }
    }
    return lines.joinToString("\n")
}

/** JS number formatting for integral wire doubles (`1.0` → `1`). */
private fun formatNumber(value: Double): String =
    if (value % 1.0 == 0.0 && kotlin.math.abs(value) < 1e15) value.toLong().toString() else value.toString()

private fun hasDetails(block: VisibleChatBlock, aggregates: Map<String, AggregatedAssistantMeta>): Boolean =
    messageMetadataForBlock(block, aggregates)?.let(::hasMessageMetadataLabels) == true

/** Latest activity of one block (tools finish after they start). */
private fun activityTimestamp(block: VisibleChatBlock): Long = when (block) {
    is ToolGroupBlock -> block.tools.fold(block.createdAt) { latest, tool ->
        maxOf(latest, tool.tool.completedAt?.toLong() ?: tool.createdAt)
    }
    is ToolCallBlock -> maxOf(block.createdAt, block.tool.completedAt?.toLong() ?: block.createdAt)
    is ChatBlock -> block.createdAt
}
