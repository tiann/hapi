package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock

/**
 * Renderer-independent presentation for a text row. The source owns chronological order,
 * unique logical IDs and monotonically increasing revisions within one window epoch.
 * [text] is the visible, independently readable body. All ranges are UTF-16, half-open and
 * refer to [text], never [copyText]. The text already includes paragraph and line separators.
 */
data class TranscriptRow(
    val id: String,
    val revision: Long,
    val text: String,
    val kind: TranscriptRowKind = TranscriptRowKind.Assistant,
    val inline: List<TranscriptRun> = emptyList(),
    val paragraphs: List<TranscriptParagraph> = emptyList(),
    val links: List<TranscriptLink> = emptyList(),
    private val rawText: String? = null,
) {
    /** Full-message copy uses the original source, not the display projection or its offsets. */
    val copyText: String get() = rawText ?: text

    init {
        require(inline.all { it.start >= 0 && it.endExclusive > it.start && it.endExclusive <= text.length }) {
            "Inline presentation must reference the current row text"
        }
        require(paragraphs.hasValidOrderedRanges(text.length, { it.start }, { it.endExclusive })) {
            "Paragraphs must reference disjoint, ordered ranges of the current row text"
        }
        require(links.hasValidOrderedRanges(text.length, { it.start }, { it.endExclusive })) {
            "Links must reference disjoint, ordered ranges of the current row text"
        }
    }

    internal fun samePresentation(other: TranscriptRow): Boolean =
        kind == other.kind && text == other.text && inline == other.inline &&
            paragraphs == other.paragraphs && links == other.links && copyText == other.copyText
}

private inline fun <T> List<T>.hasValidOrderedRanges(
    textLength: Int,
    startOf: (T) -> Int,
    endOf: (T) -> Int,
): Boolean {
    var previousEnd = 0
    for (range in this) {
        val start = startOf(range)
        val end = endOf(range)
        if (start < previousEnd || end <= start || end > textLength) return false
        previousEnd = end
    }
    return true
}

enum class TranscriptRowKind { Assistant, User }
enum class TranscriptStyle { Strong, Emphasis, Code }

data class TranscriptRun(val start: Int, val endExclusive: Int, val style: TranscriptStyle)

/** The UI picks the displayed translation/preview; both hosts derive the same row key. */
internal fun UserTextBlock.toTranscriptRow(revision: Long, displayedText: String): TranscriptRow =
    TranscriptRow(transcriptKey, revision, displayedText, TranscriptRowKind.User)

internal fun AgentTextBlock.toTranscriptRow(revision: Long, displayedText: String): TranscriptRow =
    TranscriptRow(transcriptKey, revision, displayedText, TranscriptRowKind.Assistant)
