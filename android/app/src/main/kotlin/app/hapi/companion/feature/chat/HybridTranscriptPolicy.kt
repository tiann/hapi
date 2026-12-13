package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.NotifySummaryParser
import app.hapi.protocol.chat.VisibleChatBlock

/**
 * Conservative boundary for the experimental native text path. Rich-plan support is
 * necessary, not sufficient: a prepared body must not replace a row that carries
 * transcript actions, active link search/placement, streaming decorations or a summary.
 * Anything outside this boundary continues through the stock message content.
 */
internal fun nativeTranscriptBody(
    block: VisibleChatBlock,
    plan: TranscriptRichPlan?,
    revision: Long,
    footer: ResponseFooter?,
    locating: Boolean = false,
    streaming: Boolean = false,
): TranscriptRow? {
    if (block !is AgentTextBlock || plan !is TranscriptRichPlan.Rich || footer != null || locating || streaming) return null
    val source = block.text
    if (plan.source != source || NotifySummaryParser.stripNotifySummaryFooter(source) != source) return null
    return plan.toTranscriptRow(block.transcriptKey, revision)
}
