package app.hapi.companion.feature.chat

import java.util.regex.Pattern
import java.text.BreakIterator
import java.text.StringCharacterIterator
import java.util.Locale

internal data class TextBudget(val characters: Int, val lines: Int)
internal val InlineMessageBudget = TextBudget(8_000, 120)
internal val MessagePreviewBudget = TextBudget(2_000, 24)
internal val MessagePageBudget = TextBudget(4_000, 80)
internal val ToolPageBudget = TextBudget(20_000, 400)

internal data class TextPage(val text: String, val end: Int)
private val Grapheme = Pattern.compile("\\X")

/** Advances only through one page. Android's legacy regex engine splits emoji
 * sequences that its ICU-backed character iterator recognizes. On the JVM the
 * regex engine is newer than the iterator. Accept only boundaries shared by
 * both: neither runtime can split a recognized grapheme. Neither scans the
 * prefix or materializes a copy of the remaining document. */
internal fun readTextPage(source: String, start: Int = 0, budget: TextBudget = MessagePageBudget): TextPage {
    val from = start.coerceIn(0, source.length)
    val end = textPageEnd(source, from, budget)
    return TextPage(source.substring(from, end), end)
}

/** Locate a page boundary without materializing any page contents. */
internal fun textPageEnd(source: String, start: Int = 0, budget: TextBudget = MessagePageBudget): Int {
    require(budget.characters > 0 && budget.lines > 0)
    val from = start.coerceIn(0, source.length)
    return if (fitsByCodeUnits(source, from, budget)) source.length else scanPageEnd(source, from, budget)
}

/** No grapheme iterator is needed when even the stricter UTF-16 bound already fits. */
private fun fitsByCodeUnits(source: String, from: Int, budget: TextBudget): Boolean {
    if (source.length - from > budget.characters) return false
    var index = from
    var remainingBreaks = budget.lines - 1
    while (index < source.length) {
        val ch = source[index++]
        if (!ch.isPageBreak()) continue
        if (remainingBreaks-- == 0) return false
        if (ch == '\r' && index < source.length && source[index] == '\n') index++
    }
    return true
}

private fun Char.isPageBreak() = this == '\r' || this == '\n' ||
    this == '\u2028' || this == '\u2029' || this == '\u0085'

/** ASCII has one code unit per grapheme except CRLF. Fall back before any non-ASCII cluster. */
private fun asciiPageEnd(source: String, from: Int, budget: TextBudget, preview: TextBudget?): Int? {
    var end = from
    var characters = 0
    var lines = 1
    var previewEnd = -1
    while (end < source.length && characters < budget.characters) {
        val ch = source[end]
        if (ch > '\u007f') return null
        val newline = ch == '\r' || ch == '\n'
        if (preview != null && previewEnd < 0 && (characters == preview.characters ||
                (newline && lines == preview.lines && end > from))) previewEnd = end
        if (newline && lines == budget.lines && end > from) break
        end++
        if (newline) {
            lines++
            if (ch == '\r' && end < source.length && source[end] == '\n') end++
        }
        characters++
    }
    // A combining mark or other non-ASCII extender can join the last ASCII
    // character. Don't commit that cutoff without the authoritative scanners.
    if (end < source.length && source[end] > '\u007f') return null
    return if (end < source.length && preview != null && previewEnd >= 0) previewEnd else end
}

/** For a preview, remember the smaller cutoff while checking the inline budget in the same pass. */
private fun scanPageEnd(source: String, from: Int, budget: TextBudget, preview: TextBudget? = null): Int {
    asciiPageEnd(source, from, budget, preview)?.let { return it }
    val matcher = Grapheme.matcher(source).region(from, source.length)
    val boundaries = BreakIterator.getCharacterInstance(Locale.ROOT).apply {
        setText(StringCharacterIterator(source, from, source.length, from))
    }
    var boundary = boundaries.first()
    var end = from
    var characters = 0
    var lines = 1
    var previewEnd = -1
    while (characters < budget.characters && matcher.find()) {
        val newline = source[matcher.start()].isPageBreak()
        if (preview != null && previewEnd < 0 && (characters == preview.characters ||
                (newline && lines == preview.lines && end > from))) {
            previewEnd = end
        }
        if (newline && lines == budget.lines && end > from) break
        if (newline) lines++
        // Merge the two ordered boundary streams. Calling isBoundary for every
        // match may reposition the platform iterator from the start each time.
        while (true) {
            val candidate = matcher.end()
            while (boundary != BreakIterator.DONE && boundary < candidate) boundary = boundaries.next()
            if (boundary == candidate || !matcher.find()) break
        }
        end = matcher.end()
        characters++
    }
    return if (end < source.length && preview != null && previewEnd >= 0) previewEnd else end
}

internal fun messagePreview(source: String): TextPage {
    if (fitsByCodeUnits(source, 0, InlineMessageBudget)) return TextPage(source, source.length)
    val end = scanPageEnd(source, 0, InlineMessageBudget, preview = MessagePreviewBudget)
    return TextPage(source.substring(0, end), end)
}
