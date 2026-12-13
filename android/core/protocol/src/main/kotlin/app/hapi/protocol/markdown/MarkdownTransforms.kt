package app.hapi.protocol.markdown

import org.commonmark.ext.autolink.AutolinkExtension
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.node.Block
import org.commonmark.node.BlockQuote
import org.commonmark.node.Code
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.ListBlock
import org.commonmark.node.Node
import org.commonmark.node.Text as MdText
import org.commonmark.node.ThematicBreak
import org.commonmark.parser.IncludeSourceSpans
import org.commonmark.parser.Parser
import org.commonmark.text.Characters

/**
 * Source-level markdown transforms + parser configuration, ported from the web
 * client so both renderers agree on how agent output is interpreted:
 *
 * - [repairTables]            <- `web/src/lib/remark-repair-tables.ts`
 * - [repairCjkEmphasis]       <- `remark-cjk-friendly` (the CJK emphasis flanking
 *                                rule of commonmark/commonmark-spec#650)
 * - [disableIndentedCode]     <- `web/src/lib/remark-disable-indented-code.ts`
 *                                (micromark `disable: codeIndented` == commonmark-java
 *                                `enabledBlockTypes` without `IndentedCodeBlock`)
 * - [stripCjkAutolinkArtifacts] <- `web/src/lib/remark-strip-cjk-autolink.ts`
 * - [detectNonHttpsUris] / [stripBareUriTrailing]
 *                             <- `web/src/lib/remark-non-https-autolink.ts`
 * - [detectFilePathLinks] / [matchWholeFilePath] / [rewriteExplicitLinkTarget]
 *                             <- `web/src/lib/remark-file-path-links.ts`
 * - [hasUnclosedTrailingFence] <- `web/src/components/assistant-ui/markdown-text.tsx`
 *                                (`splitStreamingMarkdownBlocks`' `hasUnclosedFence`)
 * - [MarkdownMath]            <- `web/src/lib/remark-latex-bracket-math.ts` +
 *                                `remark-math {singleDollarTextMath: false}`
 *                                (`parse` extracts `$$`/`\[...\]`/`\(...\)` math nodes)
 *
 * Pure JVM on purpose: everything here is unit-tested in `:core:protocol`.
 */
object MarkdownTransforms {

    // ── Table repair (remark-repair-tables port) ─────────────────────────────

    /** Matches one GFM separator cell: optional colons around at least one dash. */
    private val SEPARATOR_CELL = Regex("""^\s*:?-+:?\s*$""")

    /** Code spans are blanked before counting pipes so `a|b` does not add a cell. */
    private val CODE_SPAN = Regex("`+[^`]*?`+")

    /** Fence opener/closer: up to 3 leading spaces, then ``` or ~~~ (3+), then rest. */
    private val FENCE_LINE = Regex("""^ {0,3}(`{3,}|~{3,})(.*)$""")

    private val LEADING_WHITESPACE = Regex("""^\s*""")

    /**
     * Count pipe-delimited cells in one table row line of raw source.
     * Strips backtick code spans first so pipes inside them are not counted.
     * Skips escaped pipes (`\|`) which are literal characters, not boundaries.
     */
    private fun countSourceCells(line: String): Int {
        val trimmed = line.trim().replace(CODE_SPAN, "\u0000")
        val inner = if (trimmed.startsWith("|")) trimmed.drop(1) else trimmed
        val stripped = if (inner.endsWith("|")) inner.dropLast(1) else inner
        var cells = 1
        var escaped = false
        for (ch in stripped) {
            when {
                escaped -> escaped = false
                ch == '\\' -> escaped = true
                ch == '|' -> cells++
            }
        }
        return cells
    }

    /** True if every pipe-delimited cell matches the GFM separator pattern. */
    private fun isSeparatorLine(line: String): Boolean {
        val trimmed = line.trim()
        if (!trimmed.contains('-')) return false
        val inner = if (trimmed.startsWith("|")) trimmed.drop(1) else trimmed
        val stripped = if (inner.endsWith("|")) inner.dropLast(1) else inner
        val cells = stripped.split('|')
        return cells.isNotEmpty() && cells.all { SEPARATOR_CELL.matches(it) }
    }

    /** Cell count of a separator line, or null if the line is not a separator. */
    private fun countSeparatorCells(line: String): Int? {
        if (!isSeparatorLine(line)) return null
        val trimmed = line.trim()
        val inner = if (trimmed.startsWith("|")) trimmed.drop(1) else trimmed
        val stripped = if (inner.endsWith("|")) inner.dropLast(1) else inner
        return stripped.split('|').size
    }

    /**
     * Pad [sepLine] to [targetCols] cells, preserving existing alignment hints.
     * Returns null when the line already has enough cells or is not a separator.
     */
    private fun padSeparatorLine(sepLine: String, targetCols: Int): String? {
        val trimmed = sepLine.trim()
        if (trimmed.isEmpty()) return null

        val hasLeading = trimmed.startsWith("|")
        val hasTrailing = trimmed.endsWith("|")

        val inner = if (hasLeading) trimmed.drop(1) else trimmed
        val stripped = if (inner.endsWith("|")) inner.dropLast(1) else inner
        val cells = stripped.split('|')

        if (cells.size >= targetCols) return null
        if (!cells.all { SEPARATOR_CELL.matches(it) }) return null

        val padded = cells + List(targetCols - cells.size) { " --- " }
        val paddedInner = padded.joinToString("|")
        return (if (hasLeading) "|" else "") + paddedInner + (if (hasTrailing) "|" else "")
    }

    /**
     * Scan raw markdown for broken table separator rows (streaming-truncated GFM
     * tables where the delimiter row has fewer cells than the header row) and pad
     * them in place BEFORE parsing. GFM parsers degrade a mismatched-separator
     * table block to a paragraph, so this must run at the source level.
     *
     * Fenced code blocks are tracked so table-like lines inside ``` / ~~~ fences
     * are never modified (closing fence must match the opener's marker family and
     * be at least as long, GFM 4.5). Leading whitespace of the separator line is
     * preserved so indented tables are unaffected.
     */
    fun repairTables(source: String): String {
        val lines = source.split("\n").toMutableList()
        var changed = false
        var fenceChar: Char? = null
        var fenceLength = 0

        for (i in lines.indices) {
            val fenceMatch = FENCE_LINE.find(lines[i])
            if (fenceMatch != null) {
                val marker = fenceMatch.groupValues[1]
                val ch = marker[0]
                val rest = fenceMatch.groupValues[2]
                if (fenceChar == null) {
                    fenceChar = ch
                    fenceLength = marker.length
                } else if (ch == fenceChar && marker.length >= fenceLength && rest.isBlank()) {
                    fenceChar = null
                    fenceLength = 0
                }
                continue
            }
            if (fenceChar != null) continue
            if (i == 0) continue

            val sep = lines[i]
            if (!isSeparatorLine(sep)) continue

            val hdr = lines[i - 1]
            // Only repair when the header row starts with | (the common LLM form).
            if (!hdr.trim().startsWith("|")) continue

            val headerCols = countSourceCells(hdr)
            val sepCols = countSeparatorCells(sep) ?: continue
            if (sepCols >= headerCols) continue

            val repaired = padSeparatorLine(sep, headerCols) ?: continue
            val prefix = LEADING_WHITESPACE.find(sep)?.value ?: ""
            lines[i] = prefix + repaired
            changed = true
        }

        return if (changed) lines.joinToString("\n") else source
    }

    // ── Indented-code disable + parser factory ───────────────────────────────

    /**
     * Every commonmark-java core block type EXCEPT [org.commonmark.node.IndentedCodeBlock].
     * Passing this to [Parser.Builder.enabledBlockTypes] replicates the web's
     * micromark `disable: ['codeIndented']`: 4-space-indented text stays prose
     * (LLM output frequently indents list continuations), fenced code still works.
     */
    val BLOCK_TYPES_WITHOUT_INDENTED_CODE: Set<Class<out Block>> = setOf(
        BlockQuote::class.java,
        Heading::class.java,
        FencedCodeBlock::class.java,
        HtmlBlock::class.java,
        ThematicBreak::class.java,
        ListBlock::class.java,
    )

    /** Apply the indented-code disable to a parser builder (web-parity transform). */
    fun disableIndentedCode(builder: Parser.Builder): Parser.Builder =
        builder.enabledBlockTypes(BLOCK_TYPES_WITHOUT_INDENTED_CODE)

    /**
     * The canonical HAPI markdown parser builder: GFM tables + strikethrough
     * (double tilde only, matching web `remark-gfm {singleTilde: false}` -- a
     * single tilde is common in shell prompts) + bare-URL autolink, with
     * indented code blocks disabled. Thread-safe and reusable once built.
     */
    fun newParserBuilder(): Parser.Builder = disableIndentedCode(
        Parser.builder().extensions(
            listOf(
                TablesExtension.create(),
                StrikethroughExtension.builder().requireTwoTildes(true).build(),
                AutolinkExtension.create(),
            )
        )
    )

    /** [newParserBuilder] built: the canonical parser. */
    fun newParser(): Parser = newParserBuilder().build()

    private val sharedParser: Parser by lazy { newParser() }

    /**
     * Same configuration plus source spans on blocks and inlines; used only by
     * [MarkdownMath] to learn which source ranges are protected (code, links,
     * definitions) before scanning for math delimiters.
     */
    private val spannedParser: Parser by lazy {
        newParserBuilder().includeSourceSpans(IncludeSourceSpans.BLOCKS_AND_INLINES).build()
    }

    /**
     * Full source pipeline: [repairTables] — then [repairCjkEmphasis], which
     * repairs the emphasis flanking rule commonmark-java cannot hook — then
     * parse with [newParser] config. Sources that look like they may contain
     * math (`$$`, `\[`, `\(`) go through [MarkdownMath.parseWithMath], which
     * extracts [MathBlockNode]/[MathInlineNode] nodes; everything else takes
     * the plain single-parse path. A source that needed the CJK repair has the
     * sentinel the repair inserts taken back out of the document
     * ([stripCjkEmphasisSentinels]) before it is returned.
     */
    fun parse(source: String): Node {
        val repaired = repairTables(source)
        val cjkRepaired = repairCjkEmphasis(repaired)
        val document = if (!MarkdownMath.MATH_HINT.containsMatchIn(cjkRepaired)) {
            sharedParser.parse(cjkRepaired)
        } else {
            MarkdownMath.parseWithMath(
                cjkRepaired,
                spannedParse = spannedParser::parse,
                plainParse = sharedParser::parse,
            )
        }
        return if (cjkRepaired === repaired) document else stripCjkEmphasisSentinels(document)
    }

    // ── CJK-friendly emphasis (remark-cjk-friendly port) ────────────────────

    /**
     * The web parses markdown through `remark-cjk-friendly`
     * (commonmark/commonmark-spec#650), which changes one rule: a delimiter run
     * that punctuation closes and a CJK letter follows **is** a closer. So
     * `**“示例”**的`, `**「注意」**を` and `**먼저 저장하세요.**그` render strong.
     * CommonMark — for which `”` is punctuation and `的` is neither whitespace
     * nor punctuation — refuses to close those runs and leaves the asterisks
     * literal, which is the bug this repairs.
     *
     * commonmark-java offers no hook for the rule: the flanking decision lives
     * in its internal delimiter scanner and runs before the public
     * `DelimiterProcessor` API is consulted. So the repair is a source
     * transform. An invisible HTML entity ([CJK_EMPHASIS_ENTITY], U+2063 once
     * resolved) is inserted on the weak side of each such run, which makes the
     * character the parser classifies next to the run the entity's own `&`/`;`
     * — punctuation — exactly the neighbour the run was missing. [parse] then
     * strips the sentinel out of every literal again, so what renders is the
     * source text and nothing else.
     *
     * The insertion is additive and never at the start of a line (a run at a
     * line break has whitespace on both sides and is never repaired), so fences,
     * tables, list markers and block quotes keep their shape; an entity that
     * lands inside a code span, an html block or a link destination is not
     * resolved by the parser and is stripped as its own spelling instead.
     *
     * Every rule below is `micromark-extension-cjk-friendly` 2.x's: CJK
     * punctuation stops being punctuation, and a CJK letter after a run counts
     * like a space. A run that already opens or closes under CommonMark is left
     * alone — a lone `**` of a half-streamed sentence included — which is what
     * keeps Latin markdown (`**a**b`, `foo**bar**baz`, `snake_case_name`,
     * `2*3*4`) byte-identical.
     *
     * A run of three or more asterisks — `***x***`, strong inside emphasis —
     * is the one place where a sentinel does more harm than good *inside* the
     * pair: it re-flanks the runs the pair holds, CommonMark then spends the
     * opener and the closer separately, and a literal `**` is left where `***`
     * used to stand. `***「*注*」***的` rendered as em-em-em around `「` with a
     * trailing `**` in the text; with the span left alone it is
     * `<em><strong>` around `「<em>注</em>」` — the stars stay three and three.
     * The pair's own *outer* faces are still repaired (`***「注」***を` still
     * closes, the case P7a added), so only insertions strictly between the
     * opener and the closer are dropped. Nothing else about a 3+-run changes.
     */
    fun repairCjkEmphasis(source: String): String {
        if (source.indexOf('*') < 0 && source.indexOf('_') < 0) return source
        val insertions = sortedSetOf<Int>()
        // Runs in source order, for the 3+-asterisk spans below: the pair a
        // sentinel must not be inserted inside is a property of the runs, not
        // of one insertion.
        val runs = ArrayList<CjkEmphasisRun>()
        var index = 0
        while (index < source.length) {
            val marker = source[index]
            if (marker != '*' && marker != '_') {
                index++
                continue
            }
            var end = index + 1
            while (end < source.length && source[end] == marker) end++
            val before = if (index > 0) source.codePointBefore(index) else null
            val after = if (end < source.length) source.codePointAt(end) else null
            val repair = cjkEmphasisRepair(marker, before, after)
            runs += CjkEmphasisRun(marker, index, end, canOpen = repair.canOpen, canClose = repair.canClose)
            // A closer is made right-flanking by what follows it, an opener
            // left-flanking by what precedes it.
            if (repair.close) insertions.add(end)
            if (repair.open) insertions.add(index)
            index = end
        }
        // `***…***`: no sentinel strictly inside the pair (see above).
        for (span in cjkThreeStarSpans(runs)) {
            insertions.removeAll { it > span.first && it < span.second }
        }
        if (insertions.isEmpty()) return source

        val out = StringBuilder(source.length + insertions.size * CJK_EMPHASIS_ENTITY.length)
        var cursor = 0
        for (position in insertions) {
            out.append(source, cursor, position)
            out.append(CJK_EMPHASIS_ENTITY)
            cursor = position
        }
        out.append(source, cursor, source.length)
        return out.toString()
    }

    /** Which side of one delimiter run [repairCjkEmphasis] has to repair. */
    private class CjkEmphasisRepair(
        val open: Boolean,
        val close: Boolean,
        /** The run can open after the repair (web flanking) — what the 3+-star spans pair on. */
        val canOpen: Boolean = false,
        /** The run can close after the repair. */
        val canClose: Boolean = false,
    )

    /**
     * Classify one delimiter run the way the web and the way the parser do
     * today, and report the sides where they disagree.
     *
     * @param marker the run's own character, `*` or `_`: the two markers differ
     *   in whether an intraword run may open or close at all
     * @param before the code point before the run, null at the start of the source
     * @param after the code point after the run, null at the end
     */
    private fun cjkEmphasisRepair(marker: Char, before: Int?, after: Int?): CjkEmphasisRepair {
        // commonmark-java 0.24.0 `InlineParserImpl`: the start and the end of
        // the input count as both whitespace and punctuation.
        val beforePunctuation = before == null || Characters.isPunctuationCodePoint(before)
        val beforeWhitespace = before == null || Characters.isWhitespaceCodePoint(before)
        val afterPunctuation = after == null || Characters.isPunctuationCodePoint(after)
        val afterWhitespace = after == null || Characters.isWhitespaceCodePoint(after)
        val opensToday = !afterWhitespace && (!afterPunctuation || beforeWhitespace || beforePunctuation)
        val closesToday = !beforeWhitespace && (!beforePunctuation || afterWhitespace || afterPunctuation)

        // `micromark-extension-cjk-friendly`: CJK punctuation is not
        // punctuation, and a CJK letter or ideographic variation selector after
        // a run counts like a space.
        val beforeNonCjkPunctuation =
            before != null && Characters.isPunctuationCodePoint(before) && !isCjkPunctuation(before)
        val beforeSpaceOrNonCjkPunctuation = beforeNonCjkPunctuation || before == null ||
            Characters.isWhitespaceCodePoint(before)
        val afterNonCjkPunctuation =
            after != null && Characters.isPunctuationCodePoint(after) && !isCjkPunctuation(after)
        val afterSpaceOrNonCjkPunctuation = afterNonCjkPunctuation || after == null ||
            Characters.isWhitespaceCodePoint(after)
        val opensOnWeb = !afterSpaceOrNonCjkPunctuation ||
            (afterNonCjkPunctuation && (beforeSpaceOrNonCjkPunctuation || isCjkOrVariationSelector(before)))
        val closesOnWeb = !beforeSpaceOrNonCjkPunctuation ||
            (beforeNonCjkPunctuation && (afterSpaceOrNonCjkPunctuation || (after != null && isCjk(after))))

        // `_` may not open or close inside a word, and both sides refine
        // "inside a word" with the classification they just computed: the web
        // asks whether the neighbour is a space or punctuation, the parser
        // whether the run could also do the other thing.
        val spaceOrPunctuationBefore = before == null || Characters.isWhitespaceCodePoint(before) || beforePunctuation
        val spaceOrPunctuationAfter = after == null || Characters.isWhitespaceCodePoint(after) || afterPunctuation
        val opensTodayHere = if (marker == '_') {
            opensToday && (closesToday || beforePunctuation)
        } else {
            opensToday
        }
        val closesTodayHere = if (marker == '_') {
            closesToday && (opensToday || afterPunctuation)
        } else {
            closesToday
        }
        val opensOnWebHere = if (marker == '_') {
            opensOnWeb && (spaceOrPunctuationBefore || !closesOnWeb)
        } else {
            opensOnWeb
        }
        val closesOnWebHere = if (marker == '_') {
            closesOnWeb && (spaceOrPunctuationAfter || !opensOnWeb)
        } else {
            closesOnWeb
        }

        return CjkEmphasisRepair(
            open = opensOnWebHere && !opensTodayHere,
            close = closesOnWebHere && !closesTodayHere,
            // What the run can do once the repair has run (the web's own answer,
            // which is also today's where the two already agree).
            canOpen = opensOnWebHere,
            canClose = closesOnWebHere,
        )
    }

    /** One delimiter run of the source, and what it can do after the repair. */
    private class CjkEmphasisRun(
        val marker: Char,
        val start: Int,
        val end: Int,
        val canOpen: Boolean,
        val canClose: Boolean,
    )

    /**
     * The `***…***` spans of [runs], as `[after the opener, before the closer]`
     * offsets: a run of three or more asterisks that opens, paired with the next
     * such run that closes. A sentinel inserted inside one of these spans would
     * re-flank the runs the pair holds and make CommonMark spend the pair's
     * markers apart, leaving literal asterisks where `***` stands.
     *
     * Only asterisks count (the span the emphasis renders as strong-inside-
     * emphasis); `_` has no such span, and a 3+-run with no closing partner — a
     * half-streamed message — protects nothing, which keeps a growing document
     * from flickering as the closer arrives.
     */
    private fun cjkThreeStarSpans(runs: List<CjkEmphasisRun>): List<Pair<Int, Int>> {
        val spans = ArrayList<Pair<Int, Int>>()
        var opener: CjkEmphasisRun? = null
        for (run in runs) {
            if (run.marker != '*' || run.end - run.start < CJK_THREE_STAR_RUN) continue
            val open = opener
            if (open == null) {
                if (run.canOpen) opener = run
                continue
            }
            if (run.canClose) {
                spans += open.end to run.start
                opener = null
            }
        }
        return spans
    }

    /**
     * East Asian Width fullwidth/wide/neutral-Hangul — the spec's CJK
     * characters. Emoji (wide, but on both sides of a run they behave like
     * letters to neither side) and the ambiguous-width Latin-1 punctuation are
     * deliberately left out: no chat text puts them next to a delimiter run.
     */
    private fun isCjk(codePoint: Int): Boolean = when {
        codePoint in 0x1100..0x11FF -> true // Hangul Jamo
        codePoint in 0x2E80..0x303E -> true // CJK radicals, Kangxi, CJK symbols and punctuation
        codePoint in 0x3041..0x33FF -> true // Hiragana, Katakana, Bopomofo, Hangul compatibility, CJK compatibility
        codePoint in 0x3400..0x4DBF -> true // CJK unified ideographs extension A
        codePoint in 0x4E00..0x9FFF -> true // CJK unified ideographs
        codePoint in 0xA000..0xA4CF -> true // Yi syllables
        codePoint in 0xA960..0xA97F -> true // Hangul Jamo extended-A
        codePoint in 0xAC00..0xD7FF -> true // Hangul syllables, Jamo extended-B
        codePoint in 0xF900..0xFAFF -> true // CJK compatibility ideographs
        codePoint in 0xFE10..0xFE19 -> true // vertical forms
        codePoint in 0xFE30..0xFE6F -> true // CJK compatibility forms, small form variants
        codePoint in 0xFF01..0xFF60 -> true // fullwidth forms
        codePoint in 0xFFE0..0xFFE6 -> true // fullwidth signs
        codePoint in 0x1F200..0x1F2FF -> true // enclosed ideographic supplement
        codePoint in 0x20000..0x3FFFD -> true // CJK unified ideographs extension B and beyond
        else -> false
    }

    /** Punctuation, in the spec's CJK blocks: `、。「」“”`, fullwidth forms, vertical forms. */
    private fun isCjkPunctuation(codePoint: Int): Boolean =
        isCjk(codePoint) && Characters.isPunctuationCodePoint(codePoint)

    /** A CJK character or an ideographic variation selector (U+E0100..U+E01EF). */
    private fun isCjkOrVariationSelector(codePoint: Int?): Boolean =
        codePoint != null && (isCjk(codePoint) || codePoint in 0xE0100..0xE01EF)

    /**
     * Take [CJK_EMPHASIS_SENTINEL] back out of [document] — the second half of
     * [repairCjkEmphasis]. Invisible or not, the sentinel is not the source
     * text: it would show up in a copy, a search and the accessibility label,
     * so every literal the parse produced is stripped. A code span, a fenced
     * block, an html block or a link destination never resolves the entity, so
     * those literals carry the entity's own spelling and are stripped of it.
     */
    fun stripCjkEmphasisSentinels(document: Node): Node {
        stripSentinelsFrom(document)
        return document
    }

    private fun stripSentinelsFrom(node: Node) {
        when (node) {
            is MdText -> node.literal = stripCjkEmphasisSentinel(node.literal)
            is Code -> node.literal = stripCjkEmphasisSentinel(node.literal)
            is HtmlInline -> node.literal = stripCjkEmphasisSentinel(node.literal)
            is HtmlBlock -> node.literal = stripCjkEmphasisSentinel(node.literal)
            is FencedCodeBlock -> {
                node.info = stripCjkEmphasisSentinel(node.info)
                node.literal = stripCjkEmphasisSentinel(node.literal)
            }
            is IndentedCodeBlock -> node.literal = stripCjkEmphasisSentinel(node.literal)
            is Link -> {
                node.destination = stripCjkEmphasisSentinel(node.destination)
                node.title = node.title?.let { stripCjkEmphasisSentinel(it) }
            }
            is Image -> {
                node.destination = stripCjkEmphasisSentinel(node.destination)
                node.title = node.title?.let { stripCjkEmphasisSentinel(it) }
            }
            is MathInlineNode -> replaceLiteral(node, MathInlineNode(stripCjkEmphasisSentinel(node.latex)))
            is MathBlockNode -> replaceLiteral(node, MathBlockNode(stripCjkEmphasisSentinel(node.latex)))
            else -> Unit
        }
        var child = node.firstChild
        while (child != null) {
            val next = child.next
            stripSentinelsFrom(child)
            child = next
        }
    }

    /** Swap a literal-carrying node that has no setter for a stripped copy. */
    private fun replaceLiteral(node: Node, stripped: Node) {
        node.insertAfter(stripped)
        node.unlink()
    }

    /** [value] without the repair's sentinel — as a character or as its source spelling. */
    private fun stripCjkEmphasisSentinel(value: String): String {
        if (!value.contains(CJK_EMPHASIS_SENTINEL) && !value.contains(CJK_EMPHASIS_ENTITY)) return value
        return value.replace(CJK_EMPHASIS_ENTITY, "").replace(CJK_EMPHASIS_SENTINEL.toString(), "")
    }

    /**
     * What [repairCjkEmphasis] inserts: the HTML5 entity `&InvisibleComma;`,
     * which the parser resolves to U+2063 INVISIBLE COMMA — a format
     * character, so it is neither whitespace nor punctuation of its own, and it
     * draws nothing at all.
     */
    private const val CJK_EMPHASIS_ENTITY = "&InvisibleComma;"

    /** The run of asterisks that stands for strong-inside-emphasis: `***…***`, and longer. */
    private const val CJK_THREE_STAR_RUN = 3

    /** The resolved entity: what a text node carries until [stripCjkEmphasisSentinels] runs. */
    private const val CJK_EMPHASIS_SENTINEL = '\u2063'

    // ── CJK autolink artifact strip (remark-strip-cjk-autolink port) ─────────

    /**
     * CJK / fullwidth sentence-ending punctuation that should never be part of a
     * URL, optionally followed by closing brackets (valid URL chars on their own,
     * stripped only when they trail sentence-enders).
     */
    private val TRAILING_CJK_PUNCT = Regex("(?:[\uFF0C\u3002\u3001\uFF1B\uFF1A\uFF01\uFF1F\u3000\uFF0E]+[\uFF09\u3011\u300D\u300F\u300B\u3009]*)$")

    /** Result of [stripCjkAutolinkArtifacts]: clean URL + punctuation to re-emit as text. */
    data class AutolinkSplit(val url: String, val trailing: String)

    /**
     * Auto-linkers only understand ASCII boundaries, so a URL directly followed by
     * CJK punctuation (`https://x.dev/a，`) swallows the punctuation into the link.
     * Splits the swallowed trailing punctuation off the URL. Apply to autolinked
     * Link nodes only (link text == destination); explicit `[text](url)` links are
     * left alone by the caller, mirroring the web plugin.
     */
    fun stripCjkAutolinkArtifacts(url: String): AutolinkSplit {
        val match = TRAILING_CJK_PUNCT.find(url) ?: return AutolinkSplit(url, "")
        val punct = match.value
        return AutolinkSplit(url.dropLast(punct.length), punct)
    }

    // ── Non-http(s) URI autolink (remark-non-https-autolink port) ────────────

    /**
     * One character a URI body may run through: anything but whitespace. The
     * class spells out the spaces JavaScript's `\s` covers (Java's stops at
     * ASCII), so an ideographic space ends a URI here exactly as on the web.
     */
    private const val URI_BODY_CHAR =
        "[^\\s\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]"

    /**
     * Web `NON_HTTPS_URI_RE`: `scheme://…` at a word boundary whose scheme is
     * NOT `http`/`https` (GFM's own autolink domain), running to the first
     * whitespace. No scheme allowlist on purpose — the sanitize layer
     * ([HrefPolicy.classify]) and its confirm dialog decide what a scheme may
     * do, so a new custom scheme works without touching this file.
     */
    private val NON_HTTPS_URI = Regex("""\b(?!https?://)[a-zA-Z][a-zA-Z0-9+.-]*://""" + URI_BODY_CHAR + "*")

    /** The characters web `stripTrailingPunct` may take off a URI's end. */
    private const val URI_TRAILING_PUNCT = ".,;!?:)>]'\""

    /**
     * Web `stripTrailingPunct`: strip prose punctuation from the end of a bare
     * URI, keeping a `)`/`]` that closes an opener inside the URI body
     * (`obsidian://open?file=Note(1)` stays whole, `(see obsidian://x).` loses
     * both trailing marks). Returns the URI and the text to re-emit after it.
     */
    fun stripBareUriTrailing(uri: String): AutolinkSplit {
        var stripped = uri
        var trailing = ""
        while (stripped.isNotEmpty()) {
            val last = stripped.last()
            if (last !in URI_TRAILING_PUNCT) break
            if (last == ')' || last == ']') {
                val open = if (last == ')') '(' else '['
                val inner = stripped.dropLast(1)
                val opens = inner.count { it == open }
                val closes = inner.count { it == last }
                // More openers than closers: this one balances the body, keep it.
                if (closes < opens) break
            }
            trailing = last + trailing
            stripped = stripped.dropLast(1)
        }
        return AutolinkSplit(stripped, trailing)
    }

    /**
     * A bare `scheme://…` URI found in plain prose (web
     * `remarkNonHttpsAutolink`'s output): the link target — which is also its
     * display text, autolink style — and the punctuation that followed it.
     *
     * @param range indices in the input covering the whole match (URI plus any
     *   stripped trailing punctuation)
     * @param url the link target and text, trailing punctuation removed
     * @param trailing the punctuation to re-emit as plain text after the link
     */
    data class BareUriLink(
        val range: IntRange,
        val url: String,
        val trailing: String,
    )

    /**
     * Find bare non-http(s) URIs in plain prose (`vscode://file/src/a.ts`,
     * `obsidian://open?vault=V`), the text-node pass of the web plugin. The
     * trailing punctuation trim is [stripBareUriTrailing]'s, then the CJK
     * sentence-ender trim ([stripCjkAutolinkArtifacts]) the web runs over every
     * autolinked node — `obsidian://x，` keeps the comma out of the link.
     */
    fun detectNonHttpsUris(text: String): List<BareUriLink> {
        val results = mutableListOf<BareUriLink>()
        for (match in NON_HTTPS_URI.findAll(text)) {
            val ascii = stripBareUriTrailing(match.value)
            val cjk = stripCjkAutolinkArtifacts(ascii.url)
            if (cjk.url.isEmpty()) continue
            results += BareUriLink(
                range = match.range,
                url = cjk.url,
                trailing = cjk.trailing + ascii.trailing,
            )
        }
        return results
    }

    // ── Streaming fence tail (splitStreamingMarkdownBlocks port) ─────────────

    /**
     * Web `splitStreamingMarkdownBlocks`'s `hasUnclosedFence`: whether the
     * source's LAST fence is still open at the end of the text — the live tail
     * of a message the agent is still writing.
     *
     * The fence rules are the parser's (GFM 4.5, the ones [repairTables] tracks
     * while it looks for tables): an opener is up to three leading spaces then
     * three or more backticks or tildes, its info string may not contain a
     * backtick when the marker is backticks, and a fence closes only on the
     * same marker character at least as long as its opener carrying nothing
     * else (trailing spaces aside).
     */
    fun hasUnclosedTrailingFence(source: String): Boolean {
        val fence = StreamingFence(source)
        var start = 0
        while (start < source.length) {
            val newline = source.indexOf('\n', start)
            fence.accept(start, if (newline < 0) source.length else newline)
            if (newline < 0) break
            start = newline + 1
        }
        return fence.open
    }

    /** Use the original fence grammar against line ranges, not allocated line/group strings. */
    private class StreamingFence(private val source: String) {
        private var matcher: java.util.regex.Matcher? = null
        private var marker: Char = ' '
        private var width = 0
        val open: Boolean get() = width != 0

        /** True even for a matching marker that cannot open/close the active fence. */
        fun accept(start: Int, end: Int): Boolean {
            var at = start
            while (at < end && at - start < 3 && source[at] == ' ') at++
            if (end - at < 3) return false
            val kind = source[at]
            if ((kind != '`' && kind != '~') || source[at + 1] != kind || source[at + 2] != kind) return false
            val match = matcher ?: FENCE_LINE.toPattern().matcher(source).also { matcher = it }
            if (!match.region(start, end).find()) return false
            val markerLength = match.end(1) - match.start(1)
            val infoStart = match.start(2)
            val infoEnd = match.end(2)
            if (!open) {
                if (kind == '~' || (infoStart until infoEnd).none { source[it] == '`' }) {
                    marker = kind
                    width = markerLength
                }
            } else if (kind == marker && markerLength >= width && allWhitespace(source, infoStart, infoEnd)) {
                width = 0
            }
            return true
        }
    }

    private fun allWhitespace(source: String, start: Int, end: Int): Boolean {
        for (index in start until end) if (!source[index].isWhitespace()) return false
        return true
    }

    private fun bracketMathCloses(source: String, start: Int, end: Int): Boolean {
        for (index in start until end - 1) if (source[index] == '\\' && source[index + 1] == ']') return true
        return false
    }

    // ── Streaming block split (`splitStreamingMarkdownBlocks`) ───────────────

    /**
     * One still-streaming message, cut where its finished blocks end and its
     * live tail begins (web `splitStreamingMarkdownBlocks`'s result).
     *
     * @param completedBlocks the blocks the agent has finished writing, each one
     *   a parse-stable markdown source of its own (blank lines between them were
     *   the separators, so they are not part of any block)
     * @param tailBlock the text after the last separator: the only part that
     *   changes as tokens arrive, and the only part that is rendered as live
     * @param hasUnclosedFence whether the source ends inside a fence — the same
     *   flag [hasUnclosedTrailingFence] reports, computed in the same pass
     */
    data class StreamingMarkdownBlocks(
        val completedBlocks: List<String>,
        val tailBlock: String,
        val hasUnclosedFence: Boolean,
    )

    /**
     * Web `splitStreamingMarkdownBlocks`: split a streaming message at blank
     * lines (`\n\n` / `\r\n\r\n`) that fall **outside** an open fenced code
     * block or an open `$$` / `\[` math block.
     *
     * The point is re-parse cost: a live message grows one token at a time, and
     * a single parse of the whole text would re-parse (and re-lay-out) every
     * finished paragraph for each token. Cut at the blank lines and the finished
     * blocks can be parsed once and left alone, while only [tailBlock] is live
     * (`AgentTextBlockView` on Android, `CompletedMarkdownBlock` on the web).
     *
     * The block boundaries are the reader's, not the parser's: a fence stays in
     * one piece even when it contains blank lines, and so does display math, so
     * the tail can never start in the middle of a diagram or an equation.
     */
    fun splitStreamingMarkdownBlocks(source: String): StreamingMarkdownBlocks {
        if (source.isEmpty()) return StreamingMarkdownBlocks(emptyList(), "", hasUnclosedFence = false)
        val completedBlocks = ArrayList<String>()
        val fence = StreamingFence(source)
        var inDollarMath = false
        var inBracketMath = false
        var blockStart = 0
        var pos = 0
        val length = source.length
        while (pos < length) {
            val lineStart = pos
            val newlineIndex = source.indexOf('\n', pos)
            val lineEnd = when {
                newlineIndex == -1 -> length
                // A CRLF's `\r` belongs to the line break, not to the line.
                newlineIndex > lineStart && source[newlineIndex - 1] == '\r' -> newlineIndex - 1
                else -> newlineIndex
            }
            val nextPos = if (newlineIndex == -1) length else newlineIndex + 1
            if (!fence.accept(lineStart, lineEnd) && !fence.open) {
                var start = lineStart
                while (start < lineEnd && source[start].isWhitespace()) start++
                val dollarStart = lineEnd - start >= 2 && source[start] == '$' && source[start + 1] == '$'
                val bracketStart = lineEnd - start >= 2 && source[start] == '\\' && source[start + 1] == '['
                when {
                    inDollarMath || (!inBracketMath && dollarStart) -> {
                        var end = lineEnd
                        while (end > start && source[end - 1].isWhitespace()) end--
                        val closes = end - start >= 2 && source[end - 1] == '$' && source[end - 2] == '$'
                        inDollarMath = !closes || (!inDollarMath && end - start == 2)
                    }
                    inBracketMath || bracketStart -> inBracketMath = !bracketMathCloses(source, start, lineEnd)
                }
            }

            // A blank line closes a block only when nothing multi-line is open,
            // and only when something follows it (the last one is the tail's).
            if (!fence.open && !inDollarMath && !inBracketMath && newlineIndex != -1 && nextPos < length) {
                val nextChar = source[nextPos]
                val isDoubleNewline = nextChar == '\n' ||
                    (nextChar == '\r' && nextPos + 1 < length && source[nextPos + 1] == '\n')
                if (isDoubleNewline) {
                    if (!allWhitespace(source, blockStart, lineEnd)) completedBlocks.add(source.substring(blockStart, lineEnd))
                    // Swallow the whole run of breaks: a block never starts with
                    // the blank lines the previous one ended with.
                    var afterSeparator = if (nextChar == '\r') nextPos + 2 else nextPos + 1
                    while (afterSeparator < length) {
                        val c = source[afterSeparator]
                        when {
                            c == '\n' -> afterSeparator += 1
                            c == '\r' && afterSeparator + 1 < length && source[afterSeparator + 1] == '\n' -> afterSeparator += 2
                            else -> break
                        }
                    }
                    blockStart = afterSeparator
                    pos = afterSeparator
                    continue
                }
            }
            pos = nextPos
        }
        return StreamingMarkdownBlocks(
            completedBlocks = completedBlocks,
            tailBlock = source.substring(blockStart),
            hasUnclosedFence = fence.open,
        )
    }

    /**
     * Web `REFERENCE_DEFINITION_LINE`: a link reference definition (`[label]:
     * url`). Such a definition is resolved for the WHOLE document, so a message
     * that carries one is never split into independently parsed blocks — the
     * later block's `[label]` would stop resolving.
     */
    private val REFERENCE_DEFINITION_LINE = Regex("""(?m)^ {0,3}\[[^\]]+]:""")

    /** Whether [source] carries a link reference definition (see [REFERENCE_DEFINITION_LINE]). */
    fun hasReferenceDefinitionLine(source: String): Boolean = REFERENCE_DEFINITION_LINE.containsMatchIn(source)

    // ── File path link detection (remark-file-path-links port) ───────────────

    /**
     * Extensions that autolink to the session file viewer. Intentionally
     * allowlisted (not "any dotted word") so prose like `example.org` or version
     * numbers never become dead file links; TLD lookalikes (org/com/io/dev/co)
     * are deliberately excluded. Mirrors `COMMON_FILE_EXTENSIONS` on the web.
     */
    val COMMON_FILE_EXTENSIONS: Set<String> = setOf(
        "adoc", "astro", "avif", "bat", "bmp", "c", "cfg", "cjs", "conf", "cpp", "css", "csv",
        "env", "gif", "go", "gql", "gradle", "graphql", "h", "hpp", "html", "ico", "ini", "java",
        "jpeg", "jpg", "js", "json", "jsx", "kt", "lock", "md", "mdx", "mjs", "mmd", "php", "png",
        "prisma", "properties", "proto", "ps1", "puml", "py", "rb", "rs", "rst", "scss", "sh",
        "sql", "svelte", "svg", "swift", "tex", "toml", "ts", "tsv", "tsx", "txt", "vue", "webp",
        "xml", "yaml", "yml", "zsh",
    )

    /**
     * Same alternation as the web `PATH_PATTERN`:
     * 1. prefixed paths -- `C:\`/`C:/`, `./`, or `segment/` -- lazily up to a dotted
     *    extension (1-12 alphanumerics or `lock`), optional `:line(:col)` suffix;
     * 2. bare `name.ext`, optional `:line(:col)` suffix.
     */
    private val PATH_PATTERN = Regex(
        """(?:[A-Za-z]:[\\/]|\./|[A-Za-z0-9_.-]+/)[^\s`"'<>]*?\.(?:[A-Za-z0-9]{1,12}|lock)(?::\d+(?::\d+)?)?|(?:[A-Za-z0-9_.-]+\.(?:[A-Za-z0-9]{1,12}|lock))(?::\d+(?::\d+)?)?"""
    )

    private val LINE_SUFFIX = Regex(""":(\d+)(?::(\d+))?$""")

    private val WINDOWS_ABS_PATH = Regex("""^[A-Za-z]:[\\/]""")

    private val TRAILING_PUNCTUATION = setOf('.', ',', ';', ':', '!', '?')

    /**
     * A linkable file path found in plain text.
     *
     * @param range indices in the input covering the displayed path (line suffix
     *   included, trailing punctuation excluded)
     * @param path the path with any `:line(:col)` suffix stripped
     * @param line 1-based line from a `path:line` / `path:line:col` suffix
     * @param column 1-based column from a `path:line:col` suffix
     * @param display the exact matched text (path plus any line suffix)
     */
    data class FilePathLink(
        val range: IntRange,
        val path: String,
        val line: Int?,
        val column: Int? = null,
        val display: String = path,
    )

    /** Strip trailing prose punctuation and unbalanced closing brackets. */
    private fun splitTrailingPunctuation(value: String): Pair<String, String> {
        var path = value
        var trailing = ""
        while (path.isNotEmpty()) {
            val last = path.last()
            when {
                last in TRAILING_PUNCTUATION -> {
                    trailing = last + trailing
                    path = path.dropLast(1)
                }
                last == ')' && path.count { it == '(' } <= path.count { it == ')' } -> {
                    trailing = last + trailing
                    path = path.dropLast(1)
                }
                last == ']' || last == '}' -> {
                    trailing = last + trailing
                    path = path.dropLast(1)
                }
                else -> return path to trailing
            }
        }
        return path to trailing
    }

    private fun stripLineSuffix(value: String): String = LINE_SUFFIX.replace(value, "")

    private fun parseLineSuffix(value: String): Pair<Int?, Int?> {
        val match = LINE_SUFFIX.find(value) ?: return null to null
        val line = match.groupValues[1].toIntOrNull()
        val column = match.groupValues[2].takeIf { it.isNotEmpty() }?.toIntOrNull()
        return line to column
    }

    /** True when the value (line suffix ignored) ends in an allowlisted extension. */
    fun hasKnownFileExtension(value: String): Boolean {
        val path = stripLineSuffix(value).lowercase()
        val dot = path.lastIndexOf('.')
        if (dot < 0 || dot == path.length - 1) return false
        return path.substring(dot + 1) in COMMON_FILE_EXTENSIONS
    }

    fun isWindowsAbsolutePath(value: String): Boolean = WINDOWS_ABS_PATH.containsMatchIn(value)

    /**
     * Web `shouldLinkPath`: no scheme, length >= 3, not POSIX-absolute or `~/`
     * (those need workspace containment, applied by the click handler), no parent
     * traversal, and an allowlisted extension. Windows-absolute paths pass here
     * (the web encodes them as containment-checked "candidates"); the native
     * link handler owns that decision.
     */
    fun shouldLinkPath(value: String): Boolean {
        if (value.contains("://")) return false
        val path = stripLineSuffix(value)
        if (path.length < 3) return false
        if (path.startsWith("/") || path.startsWith("~/")) return false
        if (path.startsWith("../") || path.contains("/../")) return false
        return hasKnownFileExtension(path)
    }

    /**
     * Find linkable file paths in plain prose (the text-node pass of the web
     * plugin). Skips matches directly preceded by `:`/`/`/`\`/`.` (mid-URL or
     * mid-path fragments) and everything rejected by [shouldLinkPath].
     */
    fun detectFilePathLinks(text: String): List<FilePathLink> {
        val results = mutableListOf<FilePathLink>()
        for (match in PATH_PATTERN.findAll(text)) {
            val start = match.range.first
            if (start > 0) {
                val prev = text[start - 1]
                if (prev == ':' || prev == '/' || prev == '\\' || prev == '.') continue
            }
            val (display, _) = splitTrailingPunctuation(match.value)
            if (display.isEmpty()) continue
            val path = stripLineSuffix(display)
            if (!shouldLinkPath(path)) continue
            val (line, column) = parseLineSuffix(display)
            results += FilePathLink(
                range = start until start + display.length,
                path = path,
                line = line,
                column = column,
                display = display,
            )
        }
        return results
    }

    /**
     * Inline-code pass: link a code span only when its ENTIRE value is a single
     * linkable path (whitespace-free, pattern covers the whole value). Keeps real
     * snippets (`npm run build`, `str.split()`) untouched, like the web plugin.
     */
    fun matchWholeFilePath(rawValue: String): FilePathLink? {
        val trimmed = rawValue.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.any { it.isWhitespace() }) return null

        val match = PATH_PATTERN.find(trimmed) ?: return null
        if (match.value != trimmed) return null

        val path = stripLineSuffix(trimmed)
        if (!shouldLinkPath(path)) return null
        val (line, column) = parseLineSuffix(trimmed)
        return FilePathLink(
            range = 0 until trimmed.length,
            path = path,
            line = line,
            column = column,
            display = trimmed,
        )
    }

    /**
     * Explicit `[label](target)` rewrite (web `rewriteFileLinkNode`): returns the
     * workspace file path a markdown link should open, or null when the target
     * must keep its URL semantics. `#fragment` / `?query` / `:line` suffixes are
     * stripped; POSIX-absolute and scheme-bearing (colon) targets are rejected;
     * Windows-absolute targets require an allowlisted extension.
     */
    fun rewriteExplicitLinkTarget(url: String): String? {
        if (url.isEmpty()) return null

        val hashIdx = url.indexOf('#')
        val queryIdx = url.indexOf('?')
        val cut = when {
            hashIdx >= 0 && queryIdx >= 0 -> minOf(hashIdx, queryIdx)
            hashIdx >= 0 -> hashIdx
            queryIdx >= 0 -> queryIdx
            else -> -1
        }
        val withoutMeta = if (cut >= 0) url.substring(0, cut) else url
        val target = stripLineSuffix(withoutMeta)

        if (isWindowsAbsolutePath(target)) {
            return if (hasKnownFileExtension(target)) target else null
        }
        if (target.startsWith("/") && !target.startsWith("//")) return null
        if (target.startsWith("~/")) return null
        if (target.contains(':')) return null
        if (!hasKnownFileExtension(target)) return null
        return target
    }
}
