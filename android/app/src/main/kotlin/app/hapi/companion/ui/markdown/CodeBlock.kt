package app.hapi.companion.ui.markdown

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFontFamilyResolver
import androidx.compose.ui.platform.testTag
import app.hapi.companion.R
import app.hapi.companion.ui.components.FullTextAction
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.LocalLineBoxes
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import dev.snipme.highlights.model.BoldHighlight
import dev.snipme.highlights.model.CodeHighlight
import dev.snipme.highlights.model.ColorHighlight
import kotlinx.coroutines.Dispatchers

/**
 * How much of a block is coloured (P6y). Highlighting is budgeted, never
 * all-or-nothing: the head of the block that fits both budgets is coloured and
 * the remainder — as much of it as there is — is laid out plain in the same
 * [AnnotatedString], so the colour stops at the cut instead of the whole block
 * going grey.
 *
 * One segment, the head of the block: at most [MAX_HIGHLIGHT_LINES] complete
 * lines (the block the web colours) **and** at most [MAX_HIGHLIGHT_CHARS]
 * characters of source, cut on a line boundary by [highlightSliceEnd]. The
 * character cap is what bounds a block of few but enormous lines, and the line
 * cap a block of many short ones: a 50k-line output costs one slice of at most
 * 64k characters, and the rest is plain text that lays out as it already did.
 *
 * A block still renders plain when its language has no scanner here
 * ([CodeHighlighter.knows]), when it is blank and when the highlighter fails.
 * A block of one enormous line — no line boundary inside the character budget —
 * is **not** one of those cases (P6z): it is coloured on its first line, whole
 * up to [MAX_HIGHLIGHT_SINGLE_LINE_CHARS] characters (see [highlightSliceEnd]),
 * so a >64k single-line block no longer turns grey.
 */
internal const val MAX_HIGHLIGHT_LINES = 400
internal const val MAX_HIGHLIGHT_CHARS = 64_000

/**
 * The hard cap of a **single** line that is coloured anyway (P6z): a block whose
 * first line alone is longer than [MAX_HIGHLIGHT_CHARS] has no line boundary
 * inside the character budget, and cutting nothing there would leave the block
 * entirely grey — the one outcome the budget was never meant to cause. Such a
 * line is coloured whole up to this many characters (and a longer one is
 * coloured up to the cap and no further), so a 100k-character minified line
 * comes back coloured instead of as a grey wall.
 */
internal const val MAX_HIGHLIGHT_SINGLE_LINE_CHARS = 256_000

/** The span cache: at most this many entries, and this many characters of source between them. */
internal const val HIGHLIGHT_CACHE_SIZE = 200
internal const val HIGHLIGHT_CACHE_MAX_CHARS = 2_000_000

/** The web's `DEFAULT_COLLAPSE_LINE_THRESHOLD` / `DEFAULT_COLLAPSE_CHAR_THRESHOLD`. */
private const val COLLAPSE_LINE_THRESHOLD = 18
private const val COLLAPSE_CHAR_THRESHOLD = 1800

/** Upper bound on lines/chars laid out when [CodeBlock] is in its collapsed preview state. */
private const val COLLAPSE_PREVIEW_MIN_LINES = 24
private const val COLLAPSE_PREVIEW_MAX_CHARS = 2_400

/** The block's corners: rounded like the surfaces around it, a shade softer than a browser chip. */
private val CodeBlockRadius = 14.dp

/** The code's own top and bottom padding, and the gutter's — they must match or the numbers drift from their lines. */
private val CodeBodyVertical = 14.dp

/** The gutter's `px-3` (`getCodeGutterTrack`: Nch + 1.5rem). */
private val GUTTER_PADDING = 24.dp

private data class HighlightKey(
    /** Exact colored prefix, never the potentially huge uncolored suffix. */
    val source: String,
    val language: String?,
    val dark: Boolean,
    val text: Int,
)

/**
 * LRU (access-order) cache of computed highlight spans, shared app-wide and
 * bounded in memory, not only in entries: at most [HIGHLIGHT_CACHE_SIZE]
 * entries **and** at most [HIGHLIGHT_CACHE_MAX_CHARS] characters of source
 * between them, the least-recently-used evicted until both caps hold. An entry
 * of a block is stored once — re-inserting a key replaces its entry instead of
 * adding a second, so the character count never counts the same block twice —
 * and the entry just added is never the one evicted (a single block larger than
 * the whole character budget is kept alone), so the block on screen is coloured
 * even when it is the block that overflows the budget.
 */
private object HighlightCache {
    /** Access order (the third argument): [put] evicts from the front, the least recently used. */
    private val map = LinkedHashMap<HighlightKey, List<CodeHighlight>>(64, 0.75f, true)

    /** Characters of source the entries in [map] were computed for. */
    private var chars = 0

    @Synchronized
    fun get(key: HighlightKey): List<CodeHighlight>? = map[key]

    @Synchronized
    fun put(key: HighlightKey, value: List<CodeHighlight>) {
        // The same block is one entry: replacing it is not a second block's worth of characters.
        map.remove(key)?.let { chars -= key.source.length }
        map[key] = value
        chars += key.source.length
        // Access order is least-recently-used first, so dropping from the front keeps the
        // blocks the reader is actually looking at.
        while (map.size > 1 && (map.size > HIGHLIGHT_CACHE_SIZE || chars > HIGHLIGHT_CACHE_MAX_CHARS)) {
            val eldest = map.entries.first()
            map.remove(eldest.key)
            chars -= eldest.key.source.length
        }
    }

    /** Entries and the characters of source they hold. */
    @Synchronized
    fun stats(): Pair<Int, Int> = map.size to chars

    @Synchronized
    fun clear() {
        map.clear()
        chars = 0
    }
}

/** Shared CPU budget: a visible transcript or terminal burst cannot start a worker per card. */
private val codeHighlightPreparation = CodeHighlightPreparation(
    dispatcher = Dispatchers.Default,
    parallelism = 2,
    cached = HighlightCache::get,
    publish = HighlightCache::put,
) { key -> CodeHighlighter.highlight(key.source, key.language, CodeColors(key.dark, key.text)) }

/**
 * Test seam (P6y): the highlight cache's own view of itself — `(entries,
 * characters of source)` — so a unit test can assert the character budget
 * evicts without a composition.
 */
internal fun highlightCacheStats(): Pair<Int, Int> = HighlightCache.stats()

/** Test seam (P6y): caches [spans] for [code] under the key [highlightedCode] would use. */
internal fun highlightCachePut(
    code: String,
    language: String?,
    dark: Boolean,
    textColorArgb: Int,
    spans: List<CodeHighlight> = emptyList(),
) {
    HighlightCache.put(HighlightKey(code, language?.lowercase(), dark, textColorArgb), spans)
}

/** Test seam (P6y): reads [code]'s entry (and so refreshes its place in the LRU order). */
internal fun highlightCacheGet(code: String, language: String?, dark: Boolean, textColorArgb: Int): List<CodeHighlight>? =
    HighlightCache.get(HighlightKey(code, language?.lowercase(), dark, textColorArgb))

/** Test seam (P6y): empties the cache, so a budget test starts from zero whatever ran before it. */
internal fun highlightCacheClear() = HighlightCache.clear()

/** Web useCodeWrap twin: one app-wide persisted toggle; previews/tests keep the inert default. */
class CodeWrapState(val wrap: Boolean, val onToggle: (Boolean) -> Unit)

val LocalCodeWrap = staticCompositionLocalOf { CodeWrapState(wrap = false, onToggle = {}) }

/**
 * A line of Markdown code with its box whole: the web's `text-sm` keeps a
 * 20px line box over and under the first and the last line too, so a block
 * of n lines is 12 + 20n + 12.
 */
private val codeLine = HapiTypography.wholeLines(HapiTypography.code)

/** The web `CodeBlock`'s `text-xs`. */
private val compactCodeLine = HapiTypography.wholeLines(HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp))

/** The header's label, `text-[11px] uppercase tracking-[0.08em]`, its line box whole. */
private val codeLabel = HapiTypography.wholeLines(
    HapiTypography.code.copy(fontSize = 11.sp, lineHeight = 16.5.sp, letterSpacing = 0.88.sp),
)
private val markdownCodeLabel = codeLabel.copy(lineHeight = 28.sp)

private val truncatedLabelStyle = HapiTypography.wholeLines(HapiTypography.caption.copy(fontSize = 10.sp, lineHeight = 15.sp))

/** A 22px button of the code header (`rounded-md p-1`), as wide and tall as it looks. */
@Composable
private fun CodeHeaderButton(onClick: () -> Unit, description: String, content: @Composable () -> Unit) {
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .size(22.dp)
            .clip(RoundedCornerShape(6.dp))
            .clickable(onClickLabel = description, onClick = onClick)
            .semantics { contentDescription = description },
    ) { content() }
}

/**
 * A fenced-code surface: a header with the block's label and (unless
 * [showActions] is off) the wrap and copy buttons, then the code with a
 * gutter of line numbers — in the web's colours ([CodeHighlighter]),
 * computed off the main thread ([produceState] + LRU cache).
 *
 * Highlighting is **budgeted, not all-or-nothing** (P6y): the head of the block
 * that fits [MAX_HIGHLIGHT_LINES] lines and [MAX_HIGHLIGHT_CHARS] characters is
 * coloured and the rest of the same block is drawn plain — the spans simply stop
 * at the cut ([highlightSliceEnd]), which ends on a line boundary except for a
 * block of one enormous line (which is cut inside that line, P6z), so the string
 * stays as long as [code] and a wrapped line's `[start, end)` slice of it stays
 * valid. Highlighting therefore costs a bounded slice whatever the block's
 * size; a 50k-line output is one 64k-character highlight plus text that lays out
 * as it already did. A block stays entirely plain only for an unknown language,
 * blank code or a highlighter failure — a single line longer than the character
 * budget is coloured on that first line instead (P6z, up to
 * [MAX_HIGHLIGHT_SINGLE_LINE_CHARS]). The body wraps at container width when
 * [LocalCodeWrap] is on, else scrolls horizontally (web `Pre` twin).
 *
 * The defaults are the web's `CodeBlock` (tool results, terminal output):
 * `text-xs` (12/16) text whose cell ends 32px before the right edge, and a
 * label of its own — [title] when it is not blank, else the language, else
 * [fallbackLabel]. Markdown's (`SyntaxHighlighter` + `CodeHeader`) is the
 * comfortable size with its code 16px from the right edge, labelled with the
 * language or "text".
 *
 * @param collapseLongContent cut the body at [collapsedHeight] under a
 * "preview truncated" note when the code is longer than the web's
 * thresholds (18 lines, 1800 characters).
 * @param startLine the gutter's first number, for a slice of a file.
 */
@Composable
fun CodeBlock(
    code: String,
    language: String?,
    modifier: Modifier = Modifier,
    title: String? = null,
    showActions: Boolean = true,
    compact: Boolean = true,
    codeEndPadding: Dp = 32.dp,
    collapseLongContent: Boolean = false,
    collapsedHeight: Dp = 260.dp,
    startLine: Int = 1,
    fallbackLabel: String = stringResource(R.string.code_block_fallback),
) {
    val colors = MaterialTheme.hapi
    val tokens = MaterialTheme.hapiTokens
    val codeWrap = LocalCodeWrap.current
    val textColor = LocalContentColor.current
    val bodyStyle = codeLineOr(compact)
    // When collapsed, only highlight and lay out the visible prefix instead of
    // measuring tens of thousands of hidden lines just to clip them at collapsedHeight.
    val previewMaxLines = remember(collapsedHeight, bodyStyle) {
        val lineHeightSp = bodyStyle.lineHeight.value.coerceAtLeast(12f)
        maxOf(COLLAPSE_PREVIEW_MIN_LINES, (collapsedHeight.value / lineHeightSp).toInt() + 6)
    }
    val body = remember(code, collapseLongContent, previewMaxLines) {
        codeBlockBody(code, collapseLongContent, previewMaxLines)
    }
    val collapsed = body.collapsed
    val renderedCode = body.rendered
    val renderedLines = body.lines
    // Nothing left to lay out still takes its line, unlike a heavily clipped preview.
    val oneLine = if (code.isEmpty() || code == "\n") with(LocalDensity.current) { bodyStyle.lineHeight.toDp() } else 0.dp
    // CSS `uppercase`; Compose 1.8 has no text transform, so the label itself is.
    val label = (title?.takeIf { it.isNotBlank() } ?: language?.takeIf { it != "unknown" } ?: fallbackLabel)
        .lowercase().uppercase()

    Box(modifier) {
        Column(
            modifier = Modifier
                .clip(RoundedCornerShape(CodeBlockRadius))
                .background(colors.codeBackground),
        ) {
            // web: the bar above the code — `pl-[22px] pr-[10px] py-2`: an 11px
            // uppercase mono label (`tracking-[0.08em]`), then (`gap-3`) two 22px
            // buttons 4px apart with 14px glyphs. Markdown's label sits on the
            // body's 28px line (44 tall with the buttons); the CodeBlock's on its
            // own 16.5px one (38 with them, 32.5 without).
            Row(
                modifier = Modifier
                    .testTag("code-header")
                    .fillMaxWidth()
                    .background(colors.codeHeaderBackground)
                    .padding(start = 22.dp, end = 10.dp, top = 10.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = label,
                    style = if (compact) codeLabel else markdownCodeLabel,
                    color = colors.codeHeaderForeground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    // Fill the remainder so short labels cannot pull the action
                    // away from the trailing edge (weight(fill = false) did).
                    modifier = Modifier.weight(1f),
                )
                if (showActions) {
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                        CodeHeaderButton(
                            onClick = { codeWrap.onToggle(!codeWrap.wrap) },
                            description = stringResource(if (codeWrap.wrap) R.string.code_wrap_disable else R.string.code_wrap_enable),
                        ) {
                            // web `WrapIcon`, 14px. Active reads as on-surface; idle is
                            // the label's colour.
                            Icon(
                                imageVector = HapiIcons.Wrap,
                                contentDescription = null,
                                modifier = Modifier.size(14.dp),
                                tint = if (codeWrap.wrap) MaterialTheme.colorScheme.onSurface else colors.codeHeaderForeground,
                            )
                        }
                        FullTextAction(code, compact = true, buttonSize = 22.dp, glyphSize = 14.dp)
                    }
                }
            }
            Box(
                modifier = Modifier
                    .testTag("code-body")
                    .fillMaxWidth()
                    .then(if (collapsed) Modifier.heightIn(max = collapsedHeight) else Modifier),
            ) {
                // Measured at its whole height whatever the box is cut to, from
                // the top: a text given a shorter box centres its lines in it.
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .wrapContentHeight(align = Alignment.Top, unbounded = true),
                ) {
                if (codeWrap.wrap) {
                    // Web pre-wrap + break-word: soft wraps at container width,
                    // and the gutter stays. One Row per source line, so the
                    // number sits beside that line's first visual row and the
                    // numbers below keep their places when a long line takes
                    // two or three rows (a two-column layout would not: the
                    // code column grows, the gutter's line does not).
                    val highlighted = highlightedCode(renderedCode, language, textColor)
                    val styleEnd = remember(highlighted) { codeStyleEnd(highlighted) }
                    val wrapped = remember(renderedCode, startLine, renderedLines) {
                        wrappedCodeLines(renderedCode, startLine, renderedLines)
                    }
                    val gutterMin = gutterWidth(bodyStyle, maxOf(digits(startLine + renderedLines - 1), 3))
                    Column(
                        modifier = Modifier
                            .heightIn(min = oneLine)
                            // web: `pl-4 pr-8 pt-3 pb-3` (Markdown: `pr-4`) — the
                            // gutter carries the left padding, the code the right.
                            .padding(top = CodeBodyVertical, bottom = CodeBodyVertical),
                    ) {
                        for (line in wrapped) {
                            val bodyLine = wrappedCodeLineText(renderedCode, highlighted, line, styleEnd)
                            Row(modifier = Modifier.fillMaxWidth()) {
                                Text(
                                    text = line.number.toString(),
                                    style = bodyStyle,
                                    color = tokens.hint.copy(alpha = 0.70f),
                                    textAlign = TextAlign.End,
                                    softWrap = false,
                                    maxLines = 1,
                                    modifier = Modifier
                                        .testTag("code-gutter")
                                        .widthIn(min = gutterMin)
                                        .background(colors.codeHeaderBackground)
                                        .padding(start = 8.dp, end = 12.dp),
                                )
                                Text(
                                    // The block's one highlighted string, cut to
                                    // this line: spans that reach across the
                                    // newline are clipped by the slice, so the
                                    // colour of every line is the colour the
                                    // whole block gives it.
                                    text = bodyLine,
                                    style = bodyStyle,
                                    softWrap = true,
                                    color = textColor,
                                    modifier = Modifier
                                        .weight(1f)
                                        .padding(start = 16.dp, end = codeEndPadding),
                                )
                            }
                        }
                    }
                } else {
                    val lineNumbers = remember(startLine, renderedLines) {
                        buildString(renderedLines * 5) {
                            for (i in 0 until renderedLines) {
                                if (i > 0) append('\n')
                                append(startLine + i)
                            }
                        }
                    }
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                    ) {
                        // web: a gutter of line numbers as wide as the widest of
                        // them (three digits at least) plus its padding, on the
                        // header's fill; then the code at `pl-4 pr-8 pt-3 pb-3`.
                        Row {
                            Text(
                                text = lineNumbers,
                                style = bodyStyle,
                                color = tokens.hint.copy(alpha = 0.70f),
                                textAlign = TextAlign.End,
                                softWrap = false,
                                modifier = Modifier
                                    .testTag("code-gutter")
                                    .widthIn(min = gutterWidth(bodyStyle, maxOf(digits(startLine + renderedLines - 1), 3)))
                                    .background(colors.codeHeaderBackground)
                                    .padding(top = CodeBodyVertical, bottom = CodeBodyVertical, start = 8.dp, end = 12.dp),
                            )
                            Text(
                                text = highlightedCode(renderedCode, language, textColor),
                                style = bodyStyle,
                                softWrap = false,
                                color = textColor,
                                modifier = Modifier
                                    .heightIn(min = oneLine)
                                    .padding(start = 16.dp, end = codeEndPadding, top = CodeBodyVertical, bottom = CodeBodyVertical),
                            )
                        }
                    }
                }
                }
            }
        }
        if (collapsed) {
            // web: a fade from the code's own colour with a note on it
            // (`pt-10 pb-2 px-2` — the note 8px above the cut).
            Box(
                contentAlignment = Alignment.BottomCenter,
                modifier = Modifier.matchParentSize(),
            ) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(
                            Brush.verticalGradient(
                                listOf(
                                    colors.codeBackground.copy(alpha = 0f),
                                    colors.codeBackground.copy(alpha = 0.94f),
                                    colors.codeBackground,
                                ),
                            ),
                        )
                        .padding(start = 8.dp, end = 8.dp, top = 40.dp, bottom = 8.dp),
                ) {
                    Text(
                        text = stringResource(R.string.code_truncated),
                        style = truncatedLabelStyle,
                        color = tokens.hint,
                        modifier = Modifier
                            .testTag("code-truncated")
                            .clip(CircleShape)
                            .background(tokens.chatUserChipBg)
                            .padding(horizontal = 8.dp, vertical = 2.dp),
                    )
                }
            }
        }
    }
}

private fun codeLineOr(compact: Boolean): TextStyle = if (compact) compactCodeLine else codeLine

private fun digits(number: Int): Int = number.toString().length

/** The gutter's least width: its digits' advance in the code's font, plus the padding on either side. */
@Composable
private fun gutterWidth(style: TextStyle, digits: Int): Dp {
    val density = LocalDensity.current
    val fonts = LocalFontFamilyResolver.current
    val measurer = LocalLineBoxes.current ?: rememberTextMeasurer()
    return remember(style, digits, measurer, density, fonts) {
        val ten = measurer.measure(
            AnnotatedString("0".repeat(10)),
            style,
            softWrap = false,
            density = density,
            fontFamilyResolver = fonts,
        ).size.width
        with(density) { (ten / 10f * digits).toDp() } + GUTTER_PADDING
    }
}

/**
 * The block's single highlighted string: its budgeted head in colour, the rest
 * plain (P6y). The result is always as long as [code] — the wrap branch slices
 * it per line (`WrappedCodeLine.start/end`) and the no-wrap branch draws it
 * whole — so the cut only decides where the colour stops.
 *
 * State and cache keep spans for the exact [highlightSliceEnd] prefix. The
 * visible [AnnotatedString] always uses the current body, including any uncolored
 * suffix, even on the first composition of a new revision.
 */
@Composable
private fun highlightedCode(code: String, language: String?, textColor: Color): AnnotatedString {
    val end = remember(code) { highlightSliceEnd(code) }
    val prefix = remember(code, end) { if (end == code.length) code else code.substring(0, end) }
    val text = textColor.toArgb()
    val dark = MaterialTheme.hapi.isDark
    val normalizedLanguage = language?.lowercase()
    val hasCode = remember(prefix) { prefix.isNotBlank() }
    if (normalizedLanguage == null || !hasCode || !CodeHighlighter.knows(normalizedLanguage)) {
        return remember(code) { AnnotatedString(code) }
    }
    val highlightKey = remember(prefix, normalizedLanguage, dark, text) { HighlightKey(prefix, normalizedLanguage, dark, text) }
    val spans = key(highlightKey) {
        val ready = remember(highlightKey) { HighlightCache.get(highlightKey) }
        val resolved by produceState(ready) {
            if (ready == null) {
                value = codeHighlightPreparation.get(highlightKey)
            }
        }
        resolved
    }
    return remember(code, end, spans) {
        if (spans.isNullOrEmpty()) AnnotatedString(code) else applyHighlights(code, end, spans)
    }
}

/** Counts the lines [code] lays out as: newlines plus one, an empty text being one line of nothing. */
private fun countLines(code: String, endExclusive: Int = code.length): Int {
    var lines = 1
    for (index in 0 until endExclusive) if (code[index] == '\n') lines += 1
    return lines
}

internal data class CodeBlockBody(val rendered: String, val lines: Int, val collapsed: Boolean)

/** A collapsed card never counts or copies hidden lines. Copy/export still uses the original code. */
internal fun codeBlockBody(code: String, canCollapse: Boolean, previewLines: Int): CodeBlockBody {
    // One terminal newline closes its line and is not an extra gutter row.
    val sourceEnd = if (code.endsWith('\n')) code.length - 1 else code.length
    val collapsesBySize = canCollapse && code.length > COLLAPSE_CHAR_THRESHOLD
    val lines = if (collapsesBySize) 0 else countLines(code, sourceEnd)
    val collapsed = collapsesBySize || (canCollapse && lines > COLLAPSE_LINE_THRESHOLD)
    val end = if (collapsed) collapsedPreviewEnd(code, sourceEnd, previewLines, COLLAPSE_PREVIEW_MAX_CHARS) else sourceEnd
    val rendered = if (end == code.length) code else code.substring(0, end)
    return CodeBlockBody(rendered, if (collapsed) countLines(rendered) else lines, collapsed)
}

/**
 * Where the coloured segment of [code] ends — the one cut the budget is: the
 * longest prefix that is coloured, ending **at** a newline so whole lines are
 * coloured and none is cut mid-token, holding at most [maxLines] complete lines
 * and at most [maxChars] characters. [code].length when the whole block fits
 * both budgets, and 0 when nothing can be coloured (blank code, an empty block,
 * a non-positive budget).
 *
 * **No newline inside the budget** is not "nothing" (P6z): the first line is
 * then longer than [maxChars], and the block is *split on that first line* — the
 * slice is the whole first line, or [MAX_HIGHLIGHT_SINGLE_LINE_CHARS] characters
 * of it when even that is too long. A single-line block is therefore coloured
 * (up to the 256k hard cap) instead of coming back as a grey wall, and a block of
 * one 100k-character line followed by short ones colours that first line and
 * stops there. Cutting mid-line is the price of colouring at all here, and it is
 * bounded: the slice never exceeds the hard cap, so the colour stops inside one
 * line at worst, never at the end of a 2 MB paste.
 */
internal fun highlightSliceEnd(
    code: String,
    maxLines: Int = MAX_HIGHLIGHT_LINES,
    maxChars: Int = MAX_HIGHLIGHT_CHARS,
): Int {
    if (code.isEmpty() || maxLines < 1 || maxChars < 1) return 0
    // A block that fits both budgets is coloured whole.
    if (code.length <= maxChars && countLines(code) <= maxLines) return code.length
    // Otherwise the cut is the newline that ends the last line that fits: the
    // slice `[0, end)` is those lines and nothing of the next.
    var end = 0
    var lines = 1
    var index = 0
    while (index < code.length && index < maxChars && lines <= maxLines) {
        if (code[index] == '\n') {
            lines += 1
            end = index
        }
        index += 1
    }
    if (end > 0) return end
    // No boundary inside the character budget: the first line is enormous, and
    // the cut falls on it — its whole length when the hard cap allows it, the
    // cap otherwise — so the block is coloured at least at its head.
    val firstNewline = code.indexOf('\n')
    val firstLineEnd = if (firstNewline < 0) code.length else firstNewline
    return minOf(firstLineEnd, MAX_HIGHLIGHT_SINGLE_LINE_CHARS)
}

/**
 * One source line of a wrapped block: the number its gutter cell shows and the
 * half-open `[start, end)` character range it takes from the block's own text.
 *
 * The characters are a slice of the block's single highlighted string
 * (`AnnotatedString.subSequence`), not a re-highlighted line — a multi-line
 * comment, string or block only keeps its colour if it is coloured as the
 * whole block, then cut.
 */
internal data class WrappedCodeLine(val number: Int, val start: Int, val end: Int)

/**
 * Splits [code] at its newlines for the wrap branch, numbering from
 * [startLine]. A block's trailing newline already ended its last line
 * (`CodeBlock`'s `stripTrailingNewline`), so nothing here makes an extra one.
 */
internal fun wrappedCodeLines(code: String, startLine: Int, lineCount: Int = countLines(code)): List<WrappedCodeLine> {
    val lines = ArrayList<WrappedCodeLine>(lineCount)
    var start = 0
    var number = startLine
    for (index in code.indices) {
        if (code[index] != '\n') continue
        lines += WrappedCodeLine(number++, start, index)
        start = index + 1
    }
    lines += WrappedCodeLine(number, start, code.length)
    return lines
}

/** The highlighter emits only span styles. After the last span, don't intersect every span with each line. */
internal fun codeStyleEnd(highlighted: AnnotatedString): Int = highlighted.spanStyles.maxOfOrNull { it.end } ?: 0

@Composable
private fun wrappedCodeLineText(
    code: String,
    highlighted: AnnotatedString,
    line: WrappedCodeLine,
    styleEnd: Int,
): AnnotatedString = if (line.start >= styleEnd) {
    // A delayed highlighting result must not invalidate the plain suffix.
    remember(code, line) { plainCodeLine(code, line) }
} else {
    remember(highlighted, line) { highlighted.subSequence(line.start, line.end) }
}

internal fun plainCodeLine(code: String, line: WrappedCodeLine): AnnotatedString =
    AnnotatedString(code.substring(line.start, line.end))

/**
 * Truncates [code] to at most [maxLines] lines and [maxChars] characters for
 * collapsed preview rendering, so huge outputs never highlight or measure
 * thousands of off-screen lines.
 */
internal fun truncateCollapsedPreview(code: String, maxLines: Int, maxChars: Int): String {
    val end = collapsedPreviewEnd(code, code.length, maxLines, maxChars)
    return if (end == code.length) code else code.substring(0, end)
}

private fun collapsedPreviewEnd(code: String, sourceEnd: Int, maxLines: Int, maxChars: Int): Int {
    val bound = minOf(sourceEnd, maxChars).coerceAtLeast(0)
    var lines = 1
    for (index in 0 until bound) {
        if (code[index] != '\n') continue
        if (lines >= maxLines) return index
        lines++
    }
    return bound
}

/**
 * One coloured slice of a code block's source, as [CodeBlock] paints it: a
 * half-open `[start, end)` range over the code's own characters, the colour it
 * is drawn in, and whether it is drawn bold.
 */
data class CodeSpan(val start: Int, val end: Int, val argb: Int, val bold: Boolean = false)

/**
 * [CodeBlock]'s own highlighter, exposed read-only (P6t): the shared card
 * paints a fence with the very spans the thread shows, from the very same
 * [CodeHighlighter] and under the same budget — the head of the block that fits
 * [MAX_HIGHLIGHT_LINES] lines and [MAX_HIGHLIGHT_CHARS] characters
 * ([highlightSliceEnd]) comes back coloured and the rest of the block comes back
 * with no spans, exactly as it renders in the thread; a language this cannot
 * colour comes back plain. Nothing here draws anything or changes what
 * [CodeBlock] does; it only reads.
 *
 * Adjacent characters of one colour and weight are one span, in text order, and
 * only characters that differ from the plain ink are reported — so an overlay
 * of these spans on [textColorArgb] text is the highlighted block. A failed
 * highlight (a scanner that cannot initialise, a pathological line) is the
 * plain block, never an exception.
 */
object CodeHighlights {

    fun spans(code: String, language: String?, dark: Boolean, textColorArgb: Int): List<CodeSpan> {
        if (code.isEmpty() || language == null) return emptyList()
        // The same cut as the thread (P6y): spans only inside the slice, the
        // remainder plain — the card and the block can never disagree.
        val end = highlightSliceEnd(code)
        if (end <= 0) return emptyList()
        if (!CodeHighlighter.knows(language)) return emptyList()
        val slice = code.substring(0, end)
        val highlights = runCatching { CodeHighlighter.highlight(slice, language, CodeColors(dark, textColorArgb)) }
            .getOrNull()
            ?.takeIf { it.isNotEmpty() }
            ?: return emptyList()
        // The chat block lays colours and bold down as separate span styles that
        // merge on overlap, so they are resolved per character here and re-run
        // into the slices both layers draw.
        val colors = IntArray(end)
        val bold = BooleanArray(end)
        for (highlight in highlights) {
            val start = highlight.location.start.coerceIn(0, end)
            val stop = highlight.location.end.coerceIn(0, end)
            if (stop <= start) continue
            when (highlight) {
                is ColorHighlight -> colors.fill(0xFF000000.toInt() or highlight.rgb, start, stop)
                is BoldHighlight -> bold.fill(true, start, stop)
            }
        }
        val out = ArrayList<CodeSpan>()
        var index = 0
        while (index < end) {
            val color = colors[index]
            val isBold = bold[index]
            val plain = (color == 0 || color == textColorArgb) && !isBold
            if (plain) {
                index++
                continue
            }
            var stop = index + 1
            while (stop < end && colors[stop] == color && bold[stop] == isBold) stop++
            out += CodeSpan(index, stop, if (color == 0) textColorArgb else color, isBold)
            index = stop
        }
        return out
    }
}

/**
 * [code] with its budgeted head coloured and the remainder plain (P6y) — the
 * pure twin of [highlightedCode], which is the same slice through the cache and
 * off the main thread. The result is always as long as [code], so a slice of it
 * (a wrapped or a no-wrap line) is a slice of the block.
 */
internal fun highlightSlice(code: String, language: String?, dark: Boolean, textColorArgb: Int): AnnotatedString {
    val end = highlightSliceEnd(code)
    if (end <= 0 || language == null || !CodeHighlighter.knows(language)) return AnnotatedString(code)
    val spans = runCatching { CodeHighlighter.highlight(code.substring(0, end), language, CodeColors(dark, textColorArgb)) }
        .getOrNull()
        .orEmpty()
    return applyHighlights(code, end, spans)
}

/**
 * [code]'s spans as styles over its first [end] characters; `[end, code.length)`
 * is appended plain, so the string keeps the block's full length (P6y). A
 * highlight's location is relative to the slice it was computed on, so it is
 * clamped into it.
 */
private fun applyHighlights(code: String, end: Int, highlights: List<CodeHighlight>): AnnotatedString {
    if (highlights.isEmpty()) return AnnotatedString(code)
    val stop = end.coerceIn(0, code.length)
    return buildAnnotatedString {
        append(code.substring(0, stop))
        for (highlight in highlights) {
            val start = highlight.location.start.coerceIn(0, stop)
            val highlightEnd = highlight.location.end.coerceIn(0, stop)
            if (highlightEnd <= start) continue
            when (highlight) {
                is ColorHighlight -> addStyle(
                    SpanStyle(color = Color(0xFF000000.toInt() or highlight.rgb)),
                    start,
                    highlightEnd,
                )
                is BoldHighlight -> addStyle(SpanStyle(fontWeight = FontWeight.Bold), start, highlightEnd)
            }
        }
        // The un-highlighted remainder: plain text, exactly where it was.
        if (stop < code.length) append(code.substring(stop))
    }
}
