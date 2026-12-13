package app.hapi.companion.feature.chat

/** Case-insensitive occurrences of [query] in [text], in source order — minus any inside [excluded] runs. */
internal fun searchMatchRanges(text: String, query: String, excluded: List<IntRange> = emptyList()): List<IntRange> {
    val needle = query.trim()
    if (needle.isEmpty() || text.isEmpty()) return emptyList()
    var ranges: MutableList<IntRange>? = null
    var exclusions: SearchExclusions? = null
    var from = 0
    while (from <= text.length - needle.length) {
        val at = text.indexOf(needle, from, ignoreCase = true)
        if (at < 0) break
        val end = at + needle.length
        // A run rendered as code (a fence or an inline span) cannot carry the
        // highlight: its glyphs are drawn by the code renderer, not this text.
        val hidden = if (excluded.isEmpty()) false else {
            val cursor = exclusions ?: SearchExclusions(excluded).also { exclusions = it }
            cursor.overlaps(at, end)
        }
        if (!hidden) {
            val visible = ranges ?: ArrayList<IntRange>().also { ranges = it }
            visible.add(at until end)
        }
        from = at + 1
    }
    return ranges.orEmpty()
}

/** Consecutive match starts are increasing, even when their ranges overlap. */
private class SearchExclusions(ranges: List<IntRange>) {
    private val ordered = if (ranges.isOrderedByStart()) ranges.iterator() else ranges.sortedBy { it.first }.iterator()
    private var next = if (ordered.hasNext()) ordered.next() else null

    fun overlaps(start: Int, end: Int): Boolean {
        while (true) {
            val range = next ?: return false
            if (start >= range.last + 1) {
                next = if (ordered.hasNext()) ordered.next() else null
            } else {
                // Every later range starts at or after this one. If this one
                // hasn't started by the match's end, none of them overlap.
                return range.first < end
            }
        }
    }
}

private fun List<IntRange>.isOrderedByStart(): Boolean {
    var last = Int.MIN_VALUE
    for (range in this) {
        if (range.first < last) return false
        last = range.first
    }
    return true
}

/** Where [query] first matches [text] (`-1` when it does not, or the text is not there). */
internal fun firstSearchMatchOffset(text: String?, query: String?): Int {
    if (text == null || query == null) return -1
    val needle = query.trim()
    return if (needle.isEmpty()) -1 else text.indexOf(needle, ignoreCase = true)
}
