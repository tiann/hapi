package app.hapi.companion.feature.chat.share

import app.hapi.companion.ui.markdown.CodeHighlights

/**
 * One coloured slice of one placed code line (P6t): the half-open
 * `[start, end)` range over that line's own characters, the ink it is drawn
 * in, and whether it is drawn bold.
 *
 * The chat [app.hapi.companion.ui.markdown.CodeBlock] is the only palette: the
 * card takes its spans from the same highlighter, so a fence reads the same in
 * the thread and on the shared picture. The layout measures a line through
 * these spans and the renderer draws it through them, which is what keeps a
 * wrapped line's colours on the characters they were measured on.
 */
data class ShareCardCodeSpan(
    val start: Int,
    val end: Int,
    val color: Int,
    val bold: Boolean = false,
)

/**
 * A code block's colours and its line-number gutter (A).
 *
 * Two pieces of card geometry live here rather than in the layout: the gutter's
 * width (a digit advance in the card's code face, one per digit, plus the air
 * before the first glyph — the thread's `Nch + 1.5rem` track) and the ink the
 * numbers are drawn in. Both the layout and the renderer read them, so the
 * numbers never land on top of the code.
 */
object ShareCardCodeStyle {

    /**
     * The card's plain code ink — the colour the renderer draws uncoloured
     * source in (its `CODE_INK`). Spans are computed against it, and it is also
     * the colour of a bold-only span.
     */
    const val INK: Int = 0xFF1F2937.toInt()

    /** The gutter's numbers: the card is a light surface, so the thread's hint ink. */
    const val GUTTER_INK: Int = 0xFF9CA3AF.toInt()

    /**
     * The card is drawn on a light surface whatever the app's theme is, so the
     * highlighter is asked for its light palette — the same one the web's light
     * share card carries.
     */
    const val DARK: Boolean = false

    /** Air between the gutter's digits and the first code glyph. */
    const val GUTTER_GAP: Float = 16f

    /** The gutter keeps room for three digits even when the block has two (as the thread does). */
    const val MIN_GUTTER_DIGITS: Int = 3

    /**
     * The spans of [lines] — the block's source, one list per line — from the
     * chat highlighter (see [CodeHighlights]). An unknown language, a block
     * too long to colour, or a highlighter that fails all come back empty,
     * which the card draws as plain code.
     */
    fun spansOf(lines: List<String>, language: String?): List<List<ShareCardCodeSpan>> {
        if (lines.isEmpty()) return emptyList()
        if (language == null) return lines.map { emptyList() }
        val code = lines.joinToString("\n")
        val spans = CodeHighlights.spans(code, language, DARK, INK)
            .map { ShareCardCodeSpan(it.start, it.end, it.argb, it.bold) }
        if (spans.isEmpty()) return lines.map { emptyList() }
        val out = ArrayList<List<ShareCardCodeSpan>>(lines.size)
        var lineStart = 0
        for (line in lines) {
            val lineEnd = lineStart + line.length
            out +=
                if (line.isEmpty()) {
                    emptyList()
                } else {
                    sliceSpans(spans, lineStart, lineEnd)
                }
            // The newline that split this line from the next one.
            lineStart = lineEnd + 1
        }
        return out
    }

    /**
     * [spans] cut to `[start, end)` and rebased on [start]: what one wrapped
     * or clipped slice of a line keeps of its colour.
     */
    fun sliceSpans(spans: List<ShareCardCodeSpan>, start: Int, end: Int): List<ShareCardCodeSpan> {
        if (spans.isEmpty() || end <= start) return emptyList()
        return spans.mapNotNull { span ->
            val from = maxOf(span.start, start)
            val to = minOf(span.end, end)
            if (to <= from) null else ShareCardCodeSpan(from - start, to - start, span.color, span.bold)
        }
    }

    /** Digits the gutter has to fit for a block of [lineCount] source lines. */
    fun gutterDigits(lineCount: Int): Int = maxOf(lineCount.coerceAtLeast(1).toString().length, MIN_GUTTER_DIGITS)

    /**
     * The gutter's width: [digits] digit advances of the card's code face plus
     * [GUTTER_GAP] — measured through the same [measurer] the code lines are,
     * so the column can never overlap them.
     */
    fun gutterWidth(digits: Int, measurer: ShareTextMeasurer): Float {
        val advance = measurer.measureText("0", ShareCardTextStyle.CODE)
        return digits.coerceAtLeast(MIN_GUTTER_DIGITS) * advance + GUTTER_GAP
    }

    /** Rendered width of one placed code line with its spans, as the renderer draws it. */
    fun lineWidth(text: String, spans: List<ShareCardCodeSpan>, measurer: ShareTextMeasurer): Float =
        measurer.measureCodeLine(text, spans, ShareCardTextStyle.CODE)
}
