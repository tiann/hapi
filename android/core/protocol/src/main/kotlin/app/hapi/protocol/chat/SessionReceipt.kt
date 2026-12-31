package app.hapi.protocol.chat

/**
 * A `[hapi receipt]` message read back into its parts: a peer session's reply
 * the hub posted into the session that asked for it. Port of
 * `parseSessionReceiptMessage` (`shared/src/sessionReceipts.ts`), pinned by
 * `shared/fixtures/receipts/`.
 */
data class SessionReceipt(
    val childSessionId: String,
    val childName: String,
    /** How many of this session's messages the receipt answers. */
    val covers: Int,
    /** Oldest first. */
    val replies: List<Reply>,
    val unanswered: List<Unanswered>,
) {
    /** [truncated]: the rest was too long to quote. */
    data class Reply(val text: String, val truncated: Boolean)

    /** What became of a message that got no reply. */
    sealed interface Unanswered {
        data object NoReply : Unanswered
        data object Canceled : Unanswered
        data class Died(val reason: String) : Unanswered
    }
}

private const val MAX_QUOTE_LENGTH = 8000
private const val TRUNCATED_NOTE = "\n… (truncated)"

// Names in stored receipts can hold line breaks, or a link of their own.
private val OPENING = Regex(
    """\A\[hapi receipt] (?:Worker|The task sent to worker) ("\[([\s\S]*?)]\(/sessions/([^)\s]+)\)")""" +
        """(?= (?:finished its turn\.|stopped without replying\.|was canceled before it ran\.|ended before finishing))""",
)
private val OUTCOME = Regex(
    """got no reply\.|stopped without replying\.|was canceled before it ran\.|ended before finishing(?: one of them)? \((.*?)\)\.""",
)
private val COVERS = Regex("""This covers (\d+) messages""")

/** Null for anything the hub did not write as a receipt; show the text as it is then. */
fun parseSessionReceiptMessage(text: String): SessionReceipt? {
    if (!text.startsWith("[hapi receipt] ")) return null
    val opening = OPENING.find(text) ?: return null
    val (link, childName, childSessionId) = opening.destructured
    val headEnd = text.indexOf("\n\n", opening.range.last + 1)
    val head = if (headEnd == -1) text else text.substring(0, headEnd)
    val replies = if (headEnd == -1) emptyList() else parseQuotes(text, headEnd + 2) ?: return null

    // The name may say anything, these sentences included.
    val prose = head.replace(link, "")
    // A second link means an old name held one that reads like the header: no telling which is the peer.
    if ("](/sessions/" in prose) return null
    val unanswered = OUTCOME.findAll(prose).map { match ->
        val reason = match.groups[1]?.value
        when {
            reason != null -> SessionReceipt.Unanswered.Died(reason)
            match.value.startsWith("was canceled") -> SessionReceipt.Unanswered.Canceled
            else -> SessionReceipt.Unanswered.NoReply
        }
    }.toList()
    if (replies.isEmpty() && unanswered.isEmpty()) return null
    return SessionReceipt(
        childSessionId = childSessionId,
        childName = childName,
        covers = COVERS.find(prose)?.groupValues?.get(1)?.toIntOrNull() ?: 1,
        replies = replies,
        unanswered = unanswered,
    )
}

/** Fenced quotes up to the end of the message; null when anything else is in between. */
private fun parseQuotes(text: String, start: Int): List<SessionReceipt.Reply>? {
    val replies = mutableListOf<SessionReceipt.Reply>()
    var position = start
    while (position < text.length) {
        var fenceEnd = position
        while (fenceEnd < text.length && text[fenceEnd] == '>') fenceEnd++
        if (fenceEnd - position < 5 || text.getOrNull(fenceEnd) != '\n') return null
        val closing = "\n" + text.substring(position, fenceEnd)
        val bodyStart = fenceEnd + 1
        var close = text.indexOf(closing, bodyStart)
        while (close != -1) {
            val after = close + closing.length
            if (after == text.length || text.startsWith("\n\n", after)) break
            close = text.indexOf(closing, close + 1)
        }
        if (close == -1) return null
        replies += reply(text.substring(bodyStart, close))
        position = close + closing.length + 2
    }
    return replies
}

private fun reply(quote: String): SessionReceipt.Reply {
    // A short reply can end on the same words by itself.
    val truncated = quote.length == MAX_QUOTE_LENGTH + TRUNCATED_NOTE.length && quote.endsWith(TRUNCATED_NOTE)
    return SessionReceipt.Reply(if (truncated) quote.take(MAX_QUOTE_LENGTH) else quote, truncated)
}

/**
 * The peer reply this row holds. Only for messages the hub itself sent: a
 * person can type the same words.
 */
val UserTextBlock.sessionReceipt: SessionReceipt?
    get() = if (asString(asObject(meta)?.get("sentFrom")) == "hapi-system") parseSessionReceiptMessage(text) else null
