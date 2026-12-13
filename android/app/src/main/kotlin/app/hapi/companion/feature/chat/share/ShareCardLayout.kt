package app.hapi.companion.feature.chat.share

import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Text roles on a shared card. User and assistant body text share metrics
 * but carry different ink; the split keeps color decisions out of the
 * layout math. [CODE] and [CODE_LABEL] are the monospace roles of a code
 * block, [TABLE] and [TABLE_HEADER] the table's cell roles.
 */
enum class ShareCardTextStyle { TITLE, META, USER, AGENT, FOOTER, CODE, CODE_LABEL, TABLE, TABLE_HEADER }

/**
 * Text metrics source for layout. The card layout runs against this
 * interface, so pure tests feed it a fake and the renderer feeds it real
 * paint measurements.
 */
interface ShareTextMeasurer {
    /** Rendered width of [text] under [style]. */
    fun measureText(text: String, style: ShareCardTextStyle): Float

    /** Vertical advance of one line under [style]. */
    fun lineHeight(style: ShareCardTextStyle): Float

    /**
     * Rendered width of one inline run: the same text under the same style,
     * with its emphasis (bold, italic, inline code, link). Defaults to
     * [measureText], so a measurer that ignores emphasis is still a measurer.
     */
    fun measureRun(text: String, style: ShareCardTextStyle, inline: ShareInlineStyle): Float =
        measureText(text, style)

    /**
     * Rendered width of one slice of a highlighted code line (P6t): what
     * [measureSpan] says for its coloured slices and [measureText] for the
     * plain runs between them.
     *
     * The layout wraps a code block through this and the renderer draws it
     * slice by slice through [measureSpan], so measurement and drawing are the
     * same span set under the same advances — a bold token can never be wrapped
     * as if it were plain.
     */
    fun measureCodeLine(
        text: String,
        spans: List<ShareCardCodeSpan>,
        style: ShareCardTextStyle = ShareCardTextStyle.CODE,
    ): Float {
        if (spans.isEmpty()) return measureText(text, style)
        var width = 0f
        var cursor = 0
        for (span in spans) {
            val start = span.start.coerceIn(cursor, text.length)
            val end = span.end.coerceIn(start, text.length)
            if (end <= start) continue
            if (start > cursor) width += measureText(text.substring(cursor, start), style)
            width += measureSpan(text.substring(start, end), style, span)
            cursor = end
        }
        if (cursor < text.length) width += measureText(text.substring(cursor), style)
        return width
    }

    /**
     * Width of one highlighted slice of a code line. Defaults to [measureText]:
     * a monospace face gives a bold token the same advance as a plain one, so a
     * measurer that knows no weights is still right about the wrap.
     */
    fun measureSpan(text: String, style: ShareCardTextStyle, span: ShareCardCodeSpan): Float =
        measureText(text, style)
}

/** Card geometry in pixels. */
data class ShareCardMetrics(
    val width: Float,
    val padding: Float = 48f,
    val titleCaptionGap: Float = 12f,
    val captionBodyGap: Float = 40f,
    val segmentGap: Float = 28f,
    val bubblePaddingX: Float = 28f,
    val bubblePaddingY: Float = 22f,
    val bubbleRadius: Float = 22f,
    val bubbleMaxWidthFraction: Float = 0.85f,
    val footerGap: Float = 44f,
    val footerTextGap: Float = 22f,
    /** Gap between two blocks of the same segment (paragraph after a fence…). */
    val blockGap: Float = 24f,
    /** Inner padding of a code block's box. */
    val codePadding: Float = 24f,
    val codeRadius: Float = 16f,
    /** Band the code block's language label sits in. */
    val codeLabelGap: Float = 10f,
    /** Horizontal room an inline code chip adds around its glyphs. */
    val inlineCodePadding: Float = 6f,
    val tableRadius: Float = 12f,
    val tableCellPaddingX: Float = 14f,
    val tableCellPaddingY: Float = 10f,
    val imageRadius: Float = 20f,
    /** A picture never takes more than this fraction of the content width in height. */
    val imageMaxHeightFraction: Float = 0.62f,
) {
    /** Width available to a body block. */
    val contentWidth: Float get() = width - 2 * padding

    /** Widest a picture may be drawn. */
    val imageMaxWidth: Float get() = contentWidth

    /** Tallest a picture may be drawn. */
    val imageMaxHeight: Float get() = contentWidth * imageMaxHeightFraction
}

/** One placed text run: box top-left corner plus its role. */
data class ShareCardLine(
    val text: String,
    val style: ShareCardTextStyle,
    val left: Float,
    val top: Float,
    /** Inline slices drawn left to right; empty means "draw [text] plainly". */
    val runs: List<ShareInlineRun> = emptyList(),
)

/** Rounded rectangle behind a user message. */
data class ShareCardBubble(
    val left: Float,
    val top: Float,
    val right: Float,
    val bottom: Float,
    val radius: Float,
)

/**
 * A placed code block (B/P6t): the background box, the language label band, a
 * gutter of line numbers, and the monospace lines inside it — each with its
 * slice of the chat highlighter's colours ([ShareCardCodeSpan]).
 *
 * [labelBottom] is where the first code line's box starts, so the renderer
 * needs no geometry of its own. [lineNumbers] runs parallel to [lines] (blank for a
 * wrapped continuation, which continues the line above rather than starting
 * one); [lineSpans] does too, with offsets into that line's own text.
 * [gutterWidth] is reserved out of [padding]'s inner width, so the code starts
 * at `left + padding + gutterWidth` and the numbers' right edge sits
 * [ShareCardCodeStyle.GUTTER_GAP] before it.
 */
data class ShareCardCodeBlock(
    val left: Float,
    val top: Float,
    val right: Float,
    val bottom: Float,
    val radius: Float,
    val language: String?,
    val labelBottom: Float,
    val padding: Float,
    val lineHeight: Float,
    val lines: List<String>,
    /** Whole body, for the preview's copy action (E). */
    val text: String,
    /** The gutter's width inside the box; 0 for a block drawn without one. */
    val gutterWidth: Float = 0f,
    /** One gutter entry per placed line: the source line's number, or blank for a continuation. */
    val lineNumbers: List<String> = emptyList(),
    /** One span list per placed line, parallel to [lines]. */
    val lineSpans: List<List<ShareCardCodeSpan>> = emptyList(),
) {
    /** Where the first code glyph of every line starts. */
    val codeLeft: Float get() = left + padding + gutterWidth

    /** The spans of placed line [index]; empty when it has none. */
    fun spansOf(index: Int): List<ShareCardCodeSpan> = lineSpans.getOrNull(index).orEmpty()

    /** The gutter text of placed line [index]; empty when it continues the line above. */
    fun numberOf(index: Int): String = lineNumbers.getOrNull(index).orEmpty()
}

/**
 * One placed code line before it reaches the card (P6t): the text as drawn,
 * the source line it was taken from, and the `[start, end)` slice of that line
 * — which is what its colour spans are cut to.
 */
data class ShareCardCodePlacement(
    val text: String,
    val sourceLine: Int,
    val start: Int,
    val end: Int,
) {
    /** True when this placement starts its source line (and so carries its number). */
    val startsSourceLine: Boolean get() = start == 0
}

/**
 * A placed table (C): the grid box, a header row, and one row height for
 * every body row. Cell text is already clipped to its column.
 */
data class ShareCardTable(
    val left: Float,
    val top: Float,
    val right: Float,
    val bottom: Float,
    val radius: Float,
    val headerHeight: Float,
    val rowHeight: Float,
    val columnWidths: List<Float>,
    val header: List<String>,
    val rows: List<List<String>>,
    val cellPaddingX: Float,
    val cellPaddingY: Float,
)

/**
 * A placed picture (D): the exact rectangle the bitmap fills, already
 * scaled to the source aspect ratio inside the card's width and height
 * budgets.
 *
 * A display formula (A) travels the same way — same rect, same bitmap map —
 * and only marks itself with [math] so the preview knows not to offer it in
 * the picture gallery and the renderer draws it square-cornered. A rendered
 * `mermaid` fence (B/P6t) does the same with [diagram]: it is the card's text
 * drawn as a picture, so it keeps its rounded corners but stays out of the
 * gallery too.
 */
data class ShareCardImage(
    val key: String,
    val left: Float,
    val top: Float,
    val right: Float,
    val bottom: Float,
    val radius: Float,
    val math: Boolean = false,
    val diagram: Boolean = false,
) {
    /** True when [x], [y] (card coordinates) land inside this picture. */
    fun contains(x: Float, y: Float): Boolean = x >= left && x <= right && y >= top && y <= bottom
}

/** Fully positioned card: draw bubbles' rounded rects, then blocks, then text, then the footer rule. */
data class ShareCard(
    val width: Float,
    val height: Float,
    val lines: List<ShareCardLine>,
    val bubbles: List<ShareCardBubble>,
    /** Y of the footer divider rule. */
    val dividerTop: Float,
    val truncated: Boolean,
    val codeBlocks: List<ShareCardCodeBlock> = emptyList(),
    val tables: List<ShareCardTable> = emptyList(),
    val images: List<ShareCardImage> = emptyList(),
) {
    /** Every code block's source, for the preview's copy action (E). */
    val codeText: String get() = codeBlocks.joinToString("\n\n") { it.text }

    /** True when the card carries a code block to copy or re-wrap (E). */
    val hasCode: Boolean get() = codeBlocks.isNotEmpty()

    /**
     * Which placed picture a tap at ([x], [y]) of the preview box lands on,
     * given the box the card bitmap was drawn into (E). The card is fitted
     * into the box (Compose `ContentScale.Fit`), so a tap is mapped through
     * the same scale and offset before the hit test.
     */
    fun imageAt(boxWidth: Float, boxHeight: Float, x: Float, y: Float): ShareCardImage? {
        if (boxWidth <= 0f || boxHeight <= 0f || images.isEmpty()) return null
        val scale = min(boxWidth / width, boxHeight / height)
        if (scale <= 0f) return null
        val dx = (boxWidth - width * scale) / 2f
        val dy = (boxHeight - height * scale) / 2f
        val cardX = (x - dx) / scale
        val cardY = (y - dy) / scale
        return imageAt(cardX, cardY)
    }

    /**
     * Which placed picture a tap at ([x], [y]) in the card's own coordinates
     * lands on — the preview scrolls the card 1:1 by screen width (B), so it
     * maps its scroll offsets itself and asks this directly.
     */
    fun imageAt(x: Float, y: Float): ShareCardImage? = images.firstOrNull { it.contains(x, y) }

    /** The drawn pictures, formulas and diagrams excluded: what the preview's gallery may open. */
    val pictures: List<ShareCardImage> get() = images.filterNot { it.math || it.diagram }
}

/**
 * Layout engine for the shared card: parses each segment into content blocks,
 * wraps and positions every one of them (rich prose, monospace code, tables,
 * pictures), and keeps the whole card inside a height budget.
 *
 * Body segments are placed while the budget allows; a block too tall to fit
 * whole is clipped to the rows that fit when it is the first thing on the
 * card, and the card stops early (marking itself truncated) once the budget
 * runs out, so huge turns cannot produce an unbounded bitmap.
 */
object ShareCardLayout {

    /** Sanity ceiling for very long turns; body content beyond it is cut. */
    const val DEFAULT_MAX_HEIGHT_PX = 9_000f

    /** Ellipsis run appended when body content was cut off. */
    private const val ELLIPSIS = "…"

    /** Characters kept before the clipped cell's own ellipsis. */
    private const val CELL_ELLIPSIS = "…"

    /**
     * Wrap [text] to [maxWidth] under [style]: paragraphs split on
     * newlines, lines fill greedily by words, and tokens wider than the
     * line break by character.
     */
    fun wrapText(
        text: String,
        maxWidth: Float,
        style: ShareCardTextStyle,
        measurer: ShareTextMeasurer,
    ): List<String> {
        if (maxWidth <= 0f) return listOf(text)
        val out = mutableListOf<String>()
        for (paragraph in text.split('\n')) {
            if (paragraph.isBlank()) {
                out.add("")
                continue
            }
            var line = ""
            for (word in paragraph.split(' ').filter { it.isNotEmpty() }) {
                val candidate = if (line.isEmpty()) word else "$line $word"
                if (measurer.measureText(candidate, style) <= maxWidth) {
                    line = candidate
                    continue
                }
                if (line.isNotEmpty()) {
                    out.add(line)
                    line = ""
                }
                var remainder = word
                while (remainder.length > 1 && measurer.measureText(remainder, style) > maxWidth) {
                    var cut = remainder.length - 1
                    while (cut > 1 && measurer.measureText(remainder.substring(0, cut), style) > maxWidth) {
                        cut--
                    }
                    out.add(remainder.substring(0, cut))
                    remainder = remainder.substring(cut)
                }
                line = remainder
            }
            out.add(line)
        }
        return out
    }

    /**
     * Rendered width of one run, inline-code chips and inline formulas
     * included. A run whose [ShareInlineRun.mathKey] resolved to a bitmap is as
     * wide as the drawn formula ([inlineMathSize]); without one it measures as
     * the code-styled LaTeX source it falls back to (A).
     */
    fun runWidth(
        run: ShareInlineRun,
        style: ShareCardTextStyle,
        measurer: ShareTextMeasurer,
        metrics: ShareCardMetrics = ShareCardMetrics(width = 1080f),
        mathSizes: Map<String, ShareImageSize> = emptyMap(),
    ): Float {
        inlineMathBox(run, style, measurer, mathSizes)?.let { return it.width.toFloat() }
        val text = measurer.measureRun(run.text, style, run.inline)
        return if (run.inline.code) text + 2 * metrics.inlineCodePadding else text
    }

    /** Rendered width of a whole line of runs. */
    fun runsWidth(
        runs: List<ShareInlineRun>,
        style: ShareCardTextStyle,
        measurer: ShareTextMeasurer,
        metrics: ShareCardMetrics = ShareCardMetrics(width = 1080f),
        mathSizes: Map<String, ShareImageSize> = emptyMap(),
    ): Float = runs.fold(0f) { sum, run -> sum + runWidth(run, style, measurer, metrics, mathSizes) }

    /**
     * The box an inline formula is drawn in: its own aspect ratio, exactly one
     * line tall, so an inline formula never changes a line's height (A).
     */
    fun inlineMathSize(size: ShareImageSize, lineHeight: Float): ShareImageSize {
        if (size.width <= 0 || size.height <= 0 || lineHeight <= 0f) return ShareImageSize(0, 0)
        val height = lineHeight.coerceAtLeast(1f)
        val width = height * size.width / size.height
        return ShareImageSize(width.roundToInt().coerceAtLeast(1), height.roundToInt().coerceAtLeast(1))
    }

    /** The inline formula box of [run], or null when it is plain text or unresolved. */
    private fun inlineMathBox(
        run: ShareInlineRun,
        style: ShareCardTextStyle,
        measurer: ShareTextMeasurer,
        mathSizes: Map<String, ShareImageSize>,
    ): ShareImageSize? {
        val key = run.mathKey ?: return null
        val size = mathSizes[key] ?: return null
        val box = inlineMathSize(size, measurer.lineHeight(style))
        return box.takeIf { it.width > 0 && it.height > 0 }
    }

    /**
     * Wrap rich [runs] to [maxWidth]: words fill greedily, a token wider than
     * the line breaks by character, and a source newline starts a new line.
     * Trailing blanks never end a line.
     */
    fun wrapRuns(
        runs: List<ShareInlineRun>,
        maxWidth: Float,
        style: ShareCardTextStyle,
        measurer: ShareTextMeasurer,
        metrics: ShareCardMetrics = ShareCardMetrics(width = 1080f),
        mathSizes: Map<String, ShareImageSize> = emptyMap(),
    ): List<List<ShareInlineRun>> {
        if (maxWidth <= 0f) return listOf(runs)
        val lines = mutableListOf<MutableList<ShareInlineRun>>()
        var line = mutableListOf<ShareInlineRun>()
        var width = 0f

        fun flush() {
            trimLineEnd(line)
            lines += line
            line = mutableListOf()
            width = 0f
        }

        fun append(run: ShareInlineRun) {
            if (run.text.isEmpty()) return
            // Adjacent slices of the same style stay one run, so a word's own
            // leading blank does not become a run of its own.
            val last = line.lastOrNull()
            // Only plain text slices join: a formula is looked up whole by key.
            if (last != null && last.mathKey == null && run.mathKey == null && last.inline == run.inline) {
                line[line.lastIndex] = last.copy(text = last.text + run.text)
            } else {
                line += run
            }
            width += runWidth(run, style, measurer, metrics, mathSizes)
        }

        fun breakByChar(part: ShareInlineRun) {
            var rest = part.text
            while (rest.isNotEmpty()) {
                var take = rest.length
                while (take > 1 && runWidth(part.copy(text = rest.substring(0, take)), style, measurer, metrics, mathSizes) > maxWidth) {
                    take--
                }
                append(part.copy(text = rest.substring(0, take)))
                rest = rest.substring(take)
                if (rest.isNotEmpty()) flush()
            }
        }

        fun placeToken(raw: ShareInlineRun) {
            // A formula is atomic (A): it is never split, and its LaTeX source
            // is never broken by character. It moves to the next line whole.
            if (raw.mathKey != null) {
                if (line.isNotEmpty() && width + runWidth(raw, style, measurer, metrics, mathSizes) > maxWidth) flush()
                append(raw)
                return
            }
            // A token carries its own trailing blanks; its leading blanks belong
            // to the previous word (or are dropped at a line start).
            val token = if (line.isEmpty()) raw.copy(text = raw.text.trimStart()) else raw
            if (token.text.isEmpty()) return
            if (line.isNotEmpty() && width + runWidth(token, style, measurer, metrics, mathSizes) <= maxWidth) {
                append(token)
                return
            }
            if (line.isNotEmpty()) flush()
            val fresh = token.copy(text = token.text.trimStart())
            if (fresh.text.isEmpty()) return
            if (runWidth(fresh, style, measurer, metrics, mathSizes) <= maxWidth) {
                append(fresh)
                return
            }
            // A token wider than the whole line breaks by character.
            breakByChar(fresh)
        }

        for (run in runs) {
            if (run.mathKey != null) {
                placeToken(run)
                continue
            }
            val pieces = run.text.split('\n')
            pieces.forEachIndexed { index, piece ->
                if (index > 0) flush()
                var cursor = 0
                while (cursor < piece.length) {
                    var end = cursor
                    while (end < piece.length && !piece[end].isWhitespace()) end++
                    while (end < piece.length && piece[end].isWhitespace()) end++
                    val token = run.copy(text = piece.substring(cursor, end))
                    cursor = end
                    placeToken(token)
                }
            }
        }
        if (line.isNotEmpty()) flush()
        return lines.filter { line -> line.any { it.text.isNotBlank() } }
    }

    /** Drop trailing blanks: a line never ends in air. */
    private fun trimLineEnd(line: MutableList<ShareInlineRun>) {
        while (line.isNotEmpty()) {
            val last = line.last()
            val text = last.text.trimEnd()
            if (text.isEmpty()) {
                line.removeAt(line.lastIndex)
            } else {
                line[line.lastIndex] = last.copy(text = text)
                return
            }
        }
    }

    /**
     * Wrap one code body (B): source lines keep their indentation, and a line
     * wider than [maxWidth] breaks by character; continuation lines start at
     * the left edge, as a `pre-wrap break-word` block does.
     */
    fun wrapCode(
        lines: List<String>,
        maxWidth: Float,
        measurer: ShareTextMeasurer,
        style: ShareCardTextStyle = ShareCardTextStyle.CODE,
        wrap: Boolean = true,
    ): List<String> = wrapCodePlacements(lines, maxWidth, measurer, style, wrap).map { it.text }

    /**
     * The same wrap as [wrapCode], but each placed line remembers where it came
     * from (P6t): its source line and the `[start, end)` slice of it. That slice
     * is what its colour spans are cut to, so a wrapped or clipped line keeps
     * the colours of the characters it actually shows, and a continuation line
     * can leave the gutter blank.
     *
     * Widths come from [ShareTextMeasurer.measureCodeLine] under [spans] — the
     * spans the renderer draws with — so measurement and drawing cannot
     * disagree about a line.
     */
    fun wrapCodePlacements(
        lines: List<String>,
        maxWidth: Float,
        measurer: ShareTextMeasurer,
        style: ShareCardTextStyle = ShareCardTextStyle.CODE,
        wrap: Boolean = true,
        spans: List<List<ShareCardCodeSpan>> = emptyList(),
    ): List<ShareCardCodePlacement> {
        val out = mutableListOf<ShareCardCodePlacement>()
        lines.forEachIndexed { index, line ->
            // Tabs become four spaces: the card has one monospace cell width.
            val expanded = line.replace("\t", "    ")
            val lineSpans = spans.getOrNull(index).orEmpty()
            fun width(from: Int, to: Int): Float = measurer.measureCodeLine(
                expanded.substring(from, to),
                ShareCardCodeStyle.sliceSpans(lineSpans, from, to),
                style,
            )
            if (width(0, expanded.length) <= maxWidth) {
                out += ShareCardCodePlacement(expanded, index, 0, expanded.length)
                return@forEachIndexed
            }
            if (!wrap) {
                val ellipsis = measurer.measureText(CELL_ELLIPSIS, style)
                var take = expanded.length
                while (take > 0 && width(0, take) + ellipsis > maxWidth) take--
                out += ShareCardCodePlacement(expanded.substring(0, take) + CELL_ELLIPSIS, index, 0, take)
                return@forEachIndexed
            }
            var cursor = 0
            while (cursor < expanded.length) {
                var take = expanded.length - cursor
                while (take > 1 && width(cursor, cursor + take) > maxWidth) take--
                out += ShareCardCodePlacement(expanded.substring(cursor, cursor + take), index, cursor, cursor + take)
                cursor += take
            }
        }
        return out
    }

    /**
     * [text] cut to [maxWidth] under [style], closed by an ellipsis when
     * characters had to go. Used for table cells (C) and unwrapped code.
     */
    fun clipToWidth(
        text: String,
        maxWidth: Float,
        style: ShareCardTextStyle,
        measurer: ShareTextMeasurer,
    ): String {
        if (maxWidth <= 0f) return ""
        if (measurer.measureText(text, style) <= maxWidth) return text
        var take = text.length
        while (take > 0) {
            val candidate = text.substring(0, take) + CELL_ELLIPSIS
            if (measurer.measureText(candidate, style) <= maxWidth) return candidate
            take--
        }
        return CELL_ELLIPSIS
    }

    /**
     * Position the whole card. The header (title + caption line) always
     * renders; body blocks are added while they fit whole under
     * [maxHeightPx] (footer space reserved), a lone block too tall for the
     * whole budget is clipped to the rows that fit, and an ellipsis run closes
     * a cut card. [footerText] renders right-aligned under the closing rule.
     *
     * [imageSizes] carries the intrinsic size of every picture, formula and
     * diagram the dialog managed to render; a picture missing from it degrades
     * to its file name (D), a formula to its LaTeX and a diagram to its fence
     * source. [codeWrap] is the preview's wrap toggle (E): code lines break at the
     * card's width when true, and are clipped with an ellipsis when false.
     */
    fun layoutShareCard(
        title: String,
        metadataLabels: List<String>,
        segments: List<ShareTurnSegment>,
        measurer: ShareTextMeasurer,
        metrics: ShareCardMetrics = ShareCardMetrics(width = 1080f),
        maxHeightPx: Float = DEFAULT_MAX_HEIGHT_PX,
        footerText: String = FOOTER_TEXT,
        imageSizes: Map<String, ShareImageSize> = emptyMap(),
        codeWrap: Boolean = true,
    ): ShareCard {
        val lines = mutableListOf<ShareCardLine>()
        val bubbles = mutableListOf<ShareCardBubble>()
        val contentWidth = metrics.contentWidth

        var y = metrics.padding
        for (piece in wrapText(title.trim().ifEmpty { ELLIPSIS }, contentWidth, ShareCardTextStyle.TITLE, measurer)) {
            lines += ShareCardLine(piece, ShareCardTextStyle.TITLE, metrics.padding, y)
            y += measurer.lineHeight(ShareCardTextStyle.TITLE)
        }
        if (metadataLabels.isNotEmpty()) {
            y += metrics.titleCaptionGap
            val caption = metadataLabels.joinToString(" · ")
            for (piece in wrapText(caption, contentWidth, ShareCardTextStyle.META, measurer)) {
                lines += ShareCardLine(piece, ShareCardTextStyle.META, metrics.padding, y)
                y += measurer.lineHeight(ShareCardTextStyle.META)
            }
        }

        val body = BodyLayout(
            metrics = metrics,
            measurer = measurer,
            imageSizes = imageSizes,
            codeWrap = codeWrap,
            bodyBudget = maxHeightPx - footerReserve(metrics, measurer),
        )
        if (segments.isNotEmpty()) {
            y += metrics.captionBodyGap
            body.y = y
            body.placeSegments(segments)
        }

        var truncated = body.truncated
        if (truncated) {
            body.closeWithEllipsis()
        }
        lines += body.lines
        bubbles += body.bubbles

        y = body.y
        y += metrics.footerGap
        val dividerTop = y
        y += metrics.footerTextGap
        lines += ShareCardLine(
            footerText, ShareCardTextStyle.FOOTER,
            metrics.width - metrics.padding - measurer.measureText(footerText, ShareCardTextStyle.FOOTER),
            y,
        )
        y += measurer.lineHeight(ShareCardTextStyle.FOOTER) + metrics.padding
        return ShareCard(
            width = metrics.width,
            height = y.coerceAtMost(maxHeightPx),
            lines = lines,
            bubbles = bubbles,
            dividerTop = dividerTop,
            truncated = truncated,
            codeBlocks = body.codeBlocks,
            tables = body.tables,
            images = body.images,
        )
    }

    /** Space the footer (rule + run + closing padding) needs at the bottom. */
    private fun footerReserve(metrics: ShareCardMetrics, measurer: ShareTextMeasurer): Float =
        metrics.footerGap + metrics.footerTextGap +
            measurer.lineHeight(ShareCardTextStyle.FOOTER) + metrics.padding

    /** Accumulates one card's body blocks under its height budget. */
    private class BodyLayout(
        private val metrics: ShareCardMetrics,
        private val measurer: ShareTextMeasurer,
        private val imageSizes: Map<String, ShareImageSize>,
        private val codeWrap: Boolean,
        private val bodyBudget: Float,
    ) {
        val lines = mutableListOf<ShareCardLine>()
        val bubbles = mutableListOf<ShareCardBubble>()
        val codeBlocks = mutableListOf<ShareCardCodeBlock>()
        val tables = mutableListOf<ShareCardTable>()
        val images = mutableListOf<ShareCardImage>()
        var y = 0f
        var truncated = false

        private var placedAnything = false
        private val contentWidth = metrics.contentWidth
        private val bubbleMaxWidth = contentWidth * metrics.bubbleMaxWidthFraction

        fun placeSegments(segments: List<ShareTurnSegment>) {
            loop@ for (segment in segments) {
                var firstBlock = true
                for (block in ShareCardMarkdown.blocksFor(segment)) {
                    val gap = when {
                        !placedAnything -> 0f
                        firstBlock -> metrics.segmentGap
                        else -> metrics.blockGap
                    }
                    val fits = when (block) {
                        is ShareContentBlock.Prose -> placeProse(block, segment.role, gap)
                        is ShareContentBlock.Code -> placeCode(block, gap)
                        is ShareContentBlock.Table -> placeTable(block, gap)
                        is ShareContentBlock.Picture -> placePicture(block, gap)
                        is ShareContentBlock.Math -> placeMath(block, gap)
                        is ShareContentBlock.Mermaid -> placeMermaid(block, gap)
                    }
                    firstBlock = false
                    if (!fits) break@loop
                }
            }
        }

        /** Room left for a block that starts [gap] below the cursor. */
        private fun remaining(gap: Float): Float = bodyBudget - (y + gap)

        private fun placeProse(block: ShareContentBlock.Prose, role: String, gap: Float): Boolean {
            val isUser = role == "user"
            val style = if (isUser) ShareCardTextStyle.USER else ShareCardTextStyle.AGENT
            val maxWidth = if (isUser) bubbleMaxWidth else contentWidth
            val lineHeight = measurer.lineHeight(style)
            val paddingY = if (isUser) 2 * metrics.bubblePaddingY else 0f
            val wrapped = ShareCardLayout.wrapRuns(block.runs, maxWidth, style, measurer, metrics, imageSizes)
            if (wrapped.isEmpty()) return true

            var take = wrapped.size
            var clipped = false
            if (wrapped.size * lineHeight + paddingY > remaining(gap)) {
                if (placedAnything) {
                    truncated = true
                    return false
                }
                // A single oversize leading block is clipped to the lines that
                // fit (reserving space for the ellipsis run) instead of
                // overflowing the cap, so the closing rule and footer survive.
                val clipBudget = remaining(gap) - paddingY - (metrics.segmentGap + lineHeight)
                take = (clipBudget / lineHeight).toInt().coerceAtLeast(1)
                clipped = true
            }
            val shown = wrapped.take(take)
            val height = shown.size * lineHeight + paddingY
            val top = y + gap
            if (isUser) {
                val widest = shown.maxOf { ShareCardLayout.runsWidth(it, style, measurer, metrics, imageSizes) }
                val bubbleWidth = (widest + 2 * metrics.bubblePaddingX).coerceAtMost(contentWidth)
                val left = metrics.width - metrics.padding - bubbleWidth
                bubbles += ShareCardBubble(left, top, left + bubbleWidth, top + height, metrics.bubbleRadius)
                shown.forEachIndexed { index, runs ->
                    lines += ShareCardLine(
                        text = runs.joinToString("") { it.text },
                        style = style,
                        left = left + metrics.bubblePaddingX,
                        top = top + metrics.bubblePaddingY + index * lineHeight,
                        runs = runs,
                    )
                }
            } else {
                shown.forEachIndexed { index, runs ->
                    lines += ShareCardLine(
                        text = runs.joinToString("") { it.text },
                        style = style,
                        left = metrics.padding,
                        top = top + index * lineHeight,
                        runs = runs,
                    )
                }
            }
            y = top + height
            placedAnything = true
            if (clipped) {
                truncated = true
                return false
            }
            return true
        }

        private fun placeCode(block: ShareContentBlock.Code, gap: Float): Boolean {
            val style = ShareCardTextStyle.CODE
            val lineHeight = measurer.lineHeight(style)
            // Tabs are expanded up front (the card has one monospace cell
            // width) so the colour spans and the placed lines share offsets.
            val sourceLines = block.text.split('\n').ifEmpty { listOf("") }.map { it.replace("\t", "    ") }
            // P6t: the thread's own colours, computed once for the fence.
            val spans = ShareCardCodeStyle.spansOf(sourceLines, block.language)
            val gutter = ShareCardCodeStyle.gutterWidth(ShareCardCodeStyle.gutterDigits(sourceLines.size), measurer)
            val innerWidth = contentWidth - 2 * metrics.codePadding - gutter
            val labelHeight = if (block.language == null) {
                0f
            } else {
                measurer.lineHeight(ShareCardTextStyle.CODE_LABEL) + metrics.codeLabelGap
            }
            val wrapped = ShareCardLayout.wrapCodePlacements(
                lines = sourceLines,
                maxWidth = innerWidth,
                measurer = measurer,
                style = style,
                wrap = codeWrap,
                spans = spans,
            )
            val chrome = 2 * metrics.codePadding + labelHeight
            var take = wrapped.size
            var clipped = false
            if (take * lineHeight + chrome > remaining(gap)) {
                if (placedAnything) {
                    truncated = true
                    return false
                }
                val clipBudget = remaining(gap) - chrome - (metrics.segmentGap + lineHeight)
                take = (clipBudget / lineHeight).toInt().coerceAtLeast(1)
                clipped = true
            }
            val shown = wrapped.take(take)
            val top = y + gap
            val bottom = top + chrome + shown.size * lineHeight
            val labelBottom = top + metrics.codePadding + labelHeight
            codeBlocks += ShareCardCodeBlock(
                left = metrics.padding,
                top = top,
                right = metrics.padding + contentWidth,
                bottom = bottom,
                radius = metrics.codeRadius,
                language = block.language?.uppercase(),
                labelBottom = labelBottom,
                padding = metrics.codePadding,
                lineHeight = lineHeight,
                lines = shown.map { it.text },
                text = block.text,
                gutterWidth = gutter,
                // The gutter numbers the source line's first placed piece; a
                // wrapped continuation continues the line above, as the thread's
                // gutter does, so it keeps the cell blank.
                lineNumbers = shown.map { placement ->
                    if (placement.startsSourceLine) (placement.sourceLine + 1).toString() else ""
                },
                lineSpans = shown.map { placement ->
                    ShareCardCodeStyle.sliceSpans(
                        spans.getOrNull(placement.sourceLine).orEmpty(),
                        placement.start,
                        placement.end,
                    )
                },
            )
            y = bottom
            placedAnything = true
            if (clipped) {
                truncated = true
                return false
            }
            return true
        }

        private fun placeTable(block: ShareContentBlock.Table, gap: Float): Boolean {
            val columnCount = maxOf(
                block.header.size,
                block.rows.maxOfOrNull { it.size } ?: 0,
            )
            if (columnCount == 0) return true
            val headerText = (0 until columnCount).map { index ->
                block.header.getOrNull(index)?.joinToString("") { it.text }.orEmpty()
            }
            val rowText = block.rows.map { row ->
                (0 until columnCount).map { index -> row.getOrNull(index)?.joinToString("") { it.text }.orEmpty() }
            }
            val headerLineHeight = measurer.lineHeight(ShareCardTextStyle.TABLE_HEADER)
            val rowLineHeight = measurer.lineHeight(ShareCardTextStyle.TABLE)
            val headerHeight = headerLineHeight + 2 * metrics.tableCellPaddingY
            val rowHeight = rowLineHeight + 2 * metrics.tableCellPaddingY
            val minColumn = 2 * metrics.tableCellPaddingX +
                measurer.measureText(CELL_ELLIPSIS, ShareCardTextStyle.TABLE)

            // Natural widths, then one shared scale factor so a wide table
            // still shows every column with its cells clipped (C).
            val natural = (0 until columnCount).map { index ->
                val headerWidth = measurer.measureText(headerText[index], ShareCardTextStyle.TABLE_HEADER)
                val bodyWidth = rowText.maxOfOrNull {
                    measurer.measureText(it[index], ShareCardTextStyle.TABLE)
                } ?: 0f
                maxOf(headerWidth, bodyWidth) + 2 * metrics.tableCellPaddingX
            }
            val total = natural.sum()
            val scale = if (total > contentWidth) contentWidth / total else 1f
            val columnWidths = natural.map { (it * scale).coerceAtLeast(minOf(minColumn, contentWidth / columnCount)) }

            var takeRows = rowText.size
            var clipped = false
            val tableHeight = headerHeight + takeRows * rowHeight
            if (tableHeight > remaining(gap)) {
                if (placedAnything) {
                    truncated = true
                    return false
                }
                val clipBudget = remaining(gap) - headerHeight - (metrics.segmentGap + rowLineHeight)
                takeRows = (clipBudget / rowHeight).toInt().coerceAtLeast(0)
                clipped = true
            }
            val left = metrics.padding
            val top = y + gap
            val innerWidths = columnWidths.map { it - 2 * metrics.tableCellPaddingX }
            val shownRows = rowText.take(takeRows).map { row ->
                row.mapIndexed { index, cell ->
                    ShareCardLayout.clipToWidth(
                        cell,
                        innerWidths[index].coerceAtLeast(0f),
                        ShareCardTextStyle.TABLE,
                        measurer,
                    )
                }
            }
            tables += ShareCardTable(
                left = left,
                top = top,
                right = left + columnWidths.sum().coerceAtMost(contentWidth),
                bottom = top + headerHeight + shownRows.size * rowHeight,
                radius = metrics.tableRadius,
                headerHeight = headerHeight,
                rowHeight = rowHeight,
                columnWidths = columnWidths,
                header = headerText.mapIndexed { index, cell ->
                    ShareCardLayout.clipToWidth(
                        cell,
                        innerWidths[index].coerceAtLeast(0f),
                        ShareCardTextStyle.TABLE_HEADER,
                        measurer,
                    )
                },
                rows = shownRows,
                cellPaddingX = metrics.tableCellPaddingX,
                cellPaddingY = metrics.tableCellPaddingY,
            )
            y = top + headerHeight + shownRows.size * rowHeight
            placedAnything = true
            if (clipped) {
                truncated = true
                return false
            }
            return true
        }

        private fun placePicture(block: ShareContentBlock.Picture, gap: Float): Boolean {
            val size = imageSizes[block.key]
            if (size == null || size.width <= 0 || size.height <= 0) {
                // No bytes to draw: the file name stands in for the picture (D).
                return placeProse(
                    ShareContentBlock.Prose(listOf(ShareInlineRun("\uD83D\uDDBC ${block.fallbackLabel}"))),
                    role = "assistant",
                    gap = gap,
                )
            }
            return placeBox(block.key, size, gap, radius = metrics.imageRadius, math = false)
        }

        /**
         * A display formula (A): its rendered bitmap in a picture's box, or —
         * when the renderer gave nothing back — the LaTeX source as the code
         * block the card always drew, so the formula is never simply missing.
         */
        private fun placeMath(block: ShareContentBlock.Math, gap: Float): Boolean {
            val size = imageSizes[block.key]
            if (size == null || size.width <= 0 || size.height <= 0) {
                return placeCode(ShareContentBlock.Code(language = "math", text = block.latex), gap)
            }
            // Square corners: a formula is not a photo, and it keeps its own
            // rendered ratio inside the picture budgets.
            return placeBox(block.key, size, gap, radius = 0f, math = true)
        }

        /**
         * A `mermaid` fence (B/P6t): the diagram the dialog rendered off-screen
         * in place of the fence, or — when that renderer gave nothing back — the
         * fence's own source as the code block the card always drew. The
         * diagram is a picture of the card's text, not a photo: it keeps the
         * code box's rounded corners, stays out of the picture gallery, and
         * lives inside the same height budget as every other block.
         */
        private fun placeMermaid(block: ShareContentBlock.Mermaid, gap: Float): Boolean {
            val size = imageSizes[block.key]
            if (size == null || size.width <= 0 || size.height <= 0) {
                return placeCode(ShareContentBlock.Code(language = "mermaid", text = block.source), gap)
            }
            return placeBox(block.key, size, gap, radius = metrics.codeRadius, diagram = true)
        }

        /** Place one bitmap box (picture, formula or diagram) inside the card's budgets. */
        private fun placeBox(
            key: String,
            size: ShareImageSize,
            gap: Float,
            radius: Float,
            math: Boolean = false,
            diagram: Boolean = false,
        ): Boolean {
            val box = fittedImageSize(size, metrics.imageMaxWidth, metrics.imageMaxHeight)
            val height = box.height.toFloat()
            if (height > remaining(gap)) {
                if (placedAnything) {
                    truncated = true
                    return false
                }
                // Nothing to clip: a picture that cannot fit is dropped.
                truncated = true
                return false
            }
            val width = box.width.toFloat()
            val left = metrics.padding + (contentWidth - width) / 2f
            val top = y + gap
            images += ShareCardImage(
                key = key,
                left = left,
                top = top,
                right = left + width,
                bottom = top + height,
                radius = radius,
                math = math,
                diagram = diagram,
            )
            y = top + height
            placedAnything = true
            return true
        }

        /** Web: a body cut short is closed by one ellipsis run. */
        fun closeWithEllipsis() {
            val lineHeight = measurer.lineHeight(ShareCardTextStyle.AGENT)
            y += metrics.segmentGap
            lines += ShareCardLine(ELLIPSIS, ShareCardTextStyle.AGENT, metrics.padding, y)
            y += lineHeight
        }
    }

    /** Footer line: the card's own attribution. */
    private const val FOOTER_TEXT = "Generated by HAPI"
}

/**
 * Aspect-preserving fit of a picture inside ([maxWidth], [maxHeight]) (D):
 * the source ratio survives, the card's height budget wins when both cannot.
 */
fun fittedImageSize(size: ShareImageSize, maxWidth: Float, maxHeight: Float): ShareImageSize {
    if (size.width <= 0 || size.height <= 0) return ShareImageSize(0, 0)
    if (maxWidth <= 0f || maxHeight <= 0f) return ShareImageSize(0, 0)
    // A picture already inside the budgets is drawn at its own size: the card
    // scales pictures down, never up.
    if (size.width <= maxWidth && size.height <= maxHeight) return size
    var width = maxWidth
    var height = width * size.height / size.width
    if (height > maxHeight) {
        height = maxHeight
        width = height * size.width / size.height
    }
    return ShareImageSize(width.roundToInt().coerceAtLeast(1), height.roundToInt().coerceAtLeast(1))
}
